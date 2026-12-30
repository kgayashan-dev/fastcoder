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


def default_name(lang, existing):
    """A name for a block without one: the project's only file of that kind, if any."""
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
        if match and not self.fence:
            self.fence = len(match[1])
            lang, name = parse_info(match[2], self.existing)
            if name not in self.existing:
                self.existing.append(name)
            events.append({"type": "file_start", "lang": lang, "name": name})
        elif match and len(match[1]) >= self.fence and not match[2].strip():
            self.fence = 0
            events.append({"type": "file_end"})
        else:
            self._emit(line, events)

    def _emit(self, text, events):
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
            self.fence = 0
            events.append({"type": "file_end", "incomplete": True})
        return events
