"""Split a model's token stream into chat text and code files, as it arrives.

The model writes ordinary Markdown:

    Here is the page.
    ```html index.html
    <!doctype html>
    ```

Prose goes to the chat panel and fenced blocks go to the code panel. Tokens can
be cut anywhere, even in the middle of a fence, so the start of a line is held
back only while it could still turn out to be a fence. All other text is passed
on at once.

A run block, or a shell block without a file name, is a command to approve. It is sent
on as one event when it is complete.
"""

import re

FENCE_START = re.compile(r"^ {0,3}(`{0,2}$|`{3,}[^`]*$)")
FENCE_OPEN = re.compile(r"^ {0,3}(`{3,})([^`]*)$")

EXTENSIONS = {
    "python": "py", "py": "py", "javascript": "js", "js": "js", "jsx": "jsx",
    "typescript": "ts", "ts": "ts", "tsx": "tsx", "html": "html", "css": "css",
    "json": "json", "java": "java", "c": "c", "cpp": "cpp", "c++": "cpp",
    "csharp": "cs", "go": "go", "rust": "rs", "php": "php", "ruby": "rb",
    "kotlin": "kt", "swift": "swift", "dart": "dart", "sql": "sql",
    "bash": "sh", "sh": "sh", "shell": "sh", "yaml": "yml", "markdown": "md",
}


SHELLS = {"bash", "sh", "shell", "zsh", "console", "terminal", "cmd", "powershell"}


def is_command(info):
    """True for "run" and for "bash", but not for "bash deploy.sh", which is a file."""
    language, _, rest = info.strip().partition(" ")
    return language.lower() == "run" or (language.lower() in SHELLS and not rest.strip())


def tidy_command(text):
    """Leave out comments, blank lines and the "$ " that some models copy from terminals."""
    lines = [re.sub(r"^\s*\$ ", "", line).rstrip() for line in text.splitlines()]
    return "\n".join(line for line in lines if line.strip() and not line.lstrip().startswith("#"))


def default_name(lang, existing):
    """A name for a block without one: the project's only file of that kind, if any."""
    if lang == "edit":  # the only file, or a name that shows what is wrong
        return existing[0] if len(existing) == 1 else "an unnamed file"
    extension = EXTENSIONS.get(lang, "txt")
    same_kind = [name for name in existing if name.endswith(f".{extension}") and name != "base.css"]
    if len(same_kind) == 1:
        return same_kind[0]
    return "index.html" if lang == "html" else f"main.{extension}"


def parse_info(info, existing=()):
    """'python path=src/app.py' or 'python src/app.py' -> (language, filename)."""
    parts = info.strip().split(None, 1)
    if not parts:
        return "text", "snippet.txt"
    lang, rest = parts[0].lower(), parts[1].strip() if len(parts) > 1 else ""
    if ":" in lang and not rest:  # python:app.py
        lang, rest = lang.split(":", 1)
    name = re.sub(r"^(path|file|filename|title|name)\s*=\s*", "", rest).strip("\"' ")
    if not name:
        name = default_name(lang, existing)
    return lang, name


class StreamSplitter:
    def __init__(self, existing=()):
        self.existing = list(existing)  # file names in the project
        self.line = ""        # held-back start of the current line
        self.at_start = True  # nothing from the current line has been sent yet
        self.fence = 0        # backticks in the open fence; 0 means prose
        self.file = ""        # name of the file in the open fence
        self.command = None   # text of the open run block

    def feed(self, text):
        events = []
        for piece in re.findall(r"[^\n]*\n|[^\n]+", text):
            self._piece(piece, events)
        return events

    def _piece(self, piece, events):
        if not self.at_start:
            self._emit(piece, events)
            self.at_start = piece.endswith("\n")
            return
        self.line += piece
        if self.line.endswith("\n"):
            self._full_line(events)
        elif not FENCE_START.match(self.line):
            self._emit(self.line, events)
            self.line, self.at_start = "", False

    def _full_line(self, events):
        line, self.line = self.line, ""
        match = FENCE_OPEN.match(line.rstrip("\r\n"))
        if match and self.fence and len(match[1]) >= self.fence and self._is_next_file(match[2]):
            # The model forgot to close the block before it started the next file.
            self._close(events)
        if match and not self.fence and is_command(match[2]):
            self.fence = len(match[1])
            self.file = ""
            self.command = match[2].strip().partition(" ")[2] + "\n"
        elif match and not self.fence:
            self.fence = len(match[1])
            lang, name = parse_info(match[2], self.existing)
            if name not in self.existing:
                self.existing.append(name)
            self.file = name
            events.append({"type": "file_start", "lang": lang, "name": name})
        elif match and len(match[1]) >= self.fence and not match[2].strip():
            self._close(events)
        else:
            self._emit(line, events)

    def _close(self, events, incomplete=False):
        self.fence = 0
        text, self.command = self.command, None
        if text is None:
            events.append({"type": "file_end", **({"incomplete": True} if incomplete else {})})
        elif text.lstrip().startswith("#!"):  # a script, not a command
            name = default_name("bash", self.existing)
            events += [{"type": "file_start", "lang": "bash", "name": name},
                       {"type": "code", "text": text.lstrip()}, {"type": "file_end"}]
        elif tidy_command(text) and not incomplete:
            events.append({"type": "command", "text": tidy_command(text)})

    def _is_next_file(self, info):
        """True for "javascript app.js". In a Markdown file it can be real content."""
        language, _, name = info.strip().partition(" ")
        known = language.lower() in EXTENSIONS or language == "edit"
        return (known and "." in name or language.lower() == "run") and not self.file.endswith(".md")

    def _emit(self, text, events):
        if self.command is not None:
            self.command += text
            return
        kind = "code" if self.fence else "chat"
        if events and events[-1]["type"] == kind:
            events[-1]["text"] += text
        elif text:
            events.append({"type": kind, "text": text})

    def finish(self):
        """Call at the end of the stream; a last line may have no newline."""
        events = []
        if self.line:
            self._full_line(events)
        if self.fence:  # cut off in the middle of a file
            self._close(events, incomplete=True)
        return events
