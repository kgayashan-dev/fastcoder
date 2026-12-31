"""Change only the lines that need changing.

For an existing file the model sends an edit block instead of the whole file:

    ```edit app.js
    <<<<<<< FIND
    const price = 10;
    =======
    const price = 12;
    >>>>>>> REPLACE
    ```

That is much faster for small changes, and it can't damage the rest of the file. Small
models copy lines almost right, so spaces at the start and end of lines may differ. An
edit that doesn't fit is reported in words that can go straight back to the model.
"""

import re

PAIR = re.compile(r"^<{5,}[^\n]*\n(.*?)^={5,}[ \t]*\n(.*?)^>{5,}[^\n]*$", re.M | re.S)
WHOLE_FILE_KINDS = (".js", ".ts", ".html", ".htm", ".py")


def is_edit(lang, text):
    return lang == "edit" or bool(PAIR.search(text))


def indent_of(line):
    return line[:len(line) - len(line.lstrip())]


def find_loosely(lines, wanted):
    """Start positions where the lines match apart from their outer spaces."""
    target = [line.strip() for line in wanted]
    return [i for i in range(len(lines) - len(target) + 1)
            if [line.strip() for line in lines[i:i + len(target)]] == target]


def shift(lines, wanted, found):
    """Give the new lines the indentation that the file really has."""
    first = next((i for i, line in enumerate(wanted) if line.strip()), None)
    if first is None:
        return lines
    given, real = indent_of(wanted[first]), indent_of(found[first])
    return [real + line[len(given):] if line.strip() and line.startswith(given) else line for line in lines]


def apply_one(text, find, replace):
    """Return (new text, None) or (text, reason)."""
    if not find.strip():
        return text, "the FIND part is empty"
    count = text.count(find)
    if count == 1:
        return text.replace(find, replace), None
    lines, wanted = text.split("\n"), find.rstrip("\n").split("\n")
    places = find_loosely(lines, wanted)
    quote = next(line.strip() for line in wanted if line.strip())[:120]
    if len(places) > 1:
        return text, f"the FIND lines starting with `{quote}` are in the file {len(places)} times. Add more lines around them"
    if not places:
        return text, f"the FIND lines starting with `{quote}` are not in the file. Copy them exactly from the current file"
    at = places[0]
    new = replace.rstrip("\n").split("\n") if replace.strip() else []
    lines[at:at + len(wanted)] = shift(new, wanted, lines[at:at + len(wanted)])
    return "\n".join(lines), None


def apply_edits(text, block):
    """Return (new text, number of changes made, reasons for the others)."""
    pairs = PAIR.findall(block)
    if not pairs:
        return text, 0, ["the edit block has no complete FIND and REPLACE pair"]
    done, failed = 0, []
    for find, replace in pairs:
        text, reason = apply_one(text, find, replace)
        if reason:
            failed.append(reason)
        else:
            done += 1
    return text, done, failed


class ReplyFiles:
    """Follow the files of one reply, and work out what each block really means."""

    def __init__(self, files):
        self.now = dict(files)  # every file as it stands
        self.written = {}       # complete files that this reply made or changed
        self.name = self.lang = None
        self.block = ""

    def watch(self, event):
        """Take in one splitter event. Returns extra events to send after it."""
        if event["type"] == "file_start":
            self.name, self.lang, self.block = event["name"], event["lang"], ""
        elif event["type"] == "code":
            self.block += event["text"]
        elif event["type"] == "file_end":
            return self._finish(event.get("incomplete", False))
        return []

    def _finish(self, incomplete):
        name, block, old = self.name, self.block, self.now.get(self.name)
        if is_edit(self.lang, block):
            if old is None:
                return [self._edited(None, 0, ["there is no such file. Write it as a whole"])]
            new, done, failed = apply_edits(old, block)
            if done:
                self.now[name] = self.written[name] = new
            return [self._edited(new, done, failed)]
        if incomplete:
            self.now[name] = block
            self.written.pop(name, None)
            return []
        is_part = old and len(block) < 0.45 * len(old) and name.endswith(WHOLE_FILE_KINDS)
        if is_part and name in self.written:
            # The file is done, and this only shows some of its lines again.
            return [{"type": "file_fix", "name": name, "content": old, "notes": ["kept the whole file, not a later excerpt"]}]
        if is_part and len(old) > 600:
            return [self._edited(old, 0, ["the block had only a part of the file. Use an edit block with FIND and REPLACE for a part"])]
        self.now[name] = self.written[name] = block
        return []

    def _edited(self, content, done, failed):
        return {"type": "file_edit", "name": self.name, "content": content, "applied": done,
                "failed": [f"The change to {self.name} was not made: {reason}" for reason in failed]}
