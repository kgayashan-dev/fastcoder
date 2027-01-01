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
UNNAMED = "an unnamed file"  # what the splitter calls an edit block without a name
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
    at = text.find(find)
    starts_line = at == 0 or text[at - 1:at] == "\n"
    if count == 1 and (starts_line or text.count(find.strip()) == 1):
        return text.replace(find, replace), None
    lines, wanted = text.split("\n"), find.rstrip("\n").split("\n")
    places = find_loosely(lines, wanted)
    quote = next(line.strip() for line in wanted if line.strip())[:120]
    if len(places) > 1:
        return text, f"the FIND lines starting with `{quote}` are in the file {len(places)} times. Add more lines around them"
    if not places and text.count(find.strip()) == 1:  # a part of a longer line
        return text.replace(find.strip(), replace.strip()), None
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
                home = self._home_of(block) if name == UNNAMED else None
                if home:  # the model forgot the name, but the lines fit only one file
                    new, done, failed = apply_edits(self.now[home], block)
                    if done:
                        self.now[home] = self.written[home] = new
                    forgotten = self._edited(None, 0, [])
                    self.name = home
                    return [forgotten, self._edited(new, done, failed)]
                return [self._edited(None, 0, ["there is no such file. Write it as a whole"])]
            whole = self._whole_page(name, block)
            if whole:
                self.now[name] = self.written[name] = whole
                return [self._edited(whole, 1, [])]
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

    def _whole_page(self, name, block):
        """Some models put a complete new page in the REPLACE part. Then there is nothing to find."""
        pairs = PAIR.findall(block)
        if len(pairs) != 1 or not name.endswith((".html", ".htm")):
            return None
        page = pairs[0][1].strip()
        return f"{page}\n" if re.match(r"<!doctype html", page, re.I) and page.lower().endswith("</html>") else None

    def _home_of(self, block):
        """The only file that this edit can be for, or None."""
        fits = {name: apply_edits(text, block)[1] for name, text in self.now.items()}
        best = max(fits.values(), default=0)
        homes = [name for name, done in fits.items() if done == best]
        if not best:  # no line fits. With one file, the reason is still worth telling
            homes = [name for name in homes if name != "base.css"]
        return homes[0] if len(homes) == 1 else None

    def _edited(self, content, done, failed):
        return {"type": "file_edit", "name": self.name, "content": content, "applied": done,
                "failed": [f"The change to {self.name} was not made: {reason}" for reason in failed]}
