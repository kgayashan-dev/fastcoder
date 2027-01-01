"""Fix the mistakes that small models make in web pages, without calling the model.

Each fix answers a failure seen in real output: styles that overwrite base.css with
worse ones, links to pictures that don't exist, a lost colour theme, unreadable
colours, a missing stylesheet link, and a cart panel that can't be closed.
"""

import re
from html import escape
from pathlib import Path

BASE_CSS = (Path(__file__).parent / "base.css").read_text(encoding="utf-8")
BASE_CLASSES = set(re.findall(r"\.([a-z][\w-]*)", re.sub(r"/\*.*?\*/", "", BASE_CSS, flags=re.S)))
IMAGE = r"[^\"'()\s]+\.(?:jpe?g|png|webp|gif|avif|svg)"
CLOSE_BUTTON = (
    '<button type="button" class="btn small outline" onclick="document.querySelectorAll('
    "'.drawer.open, .overlay.open').forEach((part) => part.classList.remove('open'))\">Close</button>"
)


# ---------- CSS ----------

def parse_css(css):
    """Split CSS into [(prelude, body)]. The body is None for statements like @import."""
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    rules, start, index = [], 0, 0
    while index < len(css):
        if css[index] == ";":
            rules.append((css[start:index].strip(), None))
            start = index + 1
        elif css[index] == "{":
            depth, end = 1, index + 1
            while end < len(css) and depth:
                depth += {"{": 1, "}": -1}.get(css[end], 0)
                end += 1
            body = css[index + 1:end - 1 if not depth else end]
            rules.append((css[start:index].strip(), body))
            index, start = end - 1, end
        index += 1
    return [rule for rule in rules if rule[0]]


def write_css(rules):
    parts = []
    for prelude, body in rules:
        if body is None:
            parts.append(f"{prelude};")
        elif "{" in body:
            inner = write_css(parse_css(body)).strip().replace("\n", "\n  ")
            parts.append(f"{prelude} {{\n  {inner}\n}}")
        else:
            lines = "".join(f"  {part.strip()};\n" for part in split_declarations(body))
            parts.append(f"{prelude} {{\n{lines}}}")
    return "\n\n".join(parts) + "\n"


def split_declarations(body):
    # Semicolons inside brackets belong to a value, as in url(data:...;base64,...).
    return [part for part in re.split(r";(?![^(]*\))", body) if part.strip()]


def overrides_base(selector):
    """True for selectors that restyle base.css: its classes, or plain elements."""
    names = re.findall(r"[.#]([\w-]+)", selector)
    return not names or any(name in BASE_CLASSES for name in names)


def drop_overrides(rules):
    kept, dropped = [], 0
    for prelude, body in rules:
        if body is None or prelude == ":root" or re.match(r"@(font-face|(-\w+-)?keyframes)", prelude):
            kept.append((prelude, body))
        elif prelude.startswith("@"):
            inner, count = drop_overrides(parse_css(body))
            dropped += count
            if inner:
                kept.append((prelude, write_css(inner)))
        else:
            selectors = [s.strip() for s in prelude.split(",")]
            good = [s for s in selectors if not overrides_base(s)]
            dropped += len(good) < len(selectors)
            if good:
                kept.append((", ".join(good), body))
    return kept, dropped


def theme_of(css):
    """The custom properties of :root, as a dict."""
    theme = {}
    for prelude, body in parse_css(css):
        if prelude == ":root" and body:
            for declaration in split_declarations(body):
                name, _, value = declaration.partition(":")
                if name.strip().startswith("--"):
                    theme[name.strip()] = value.strip()
    return theme


def luminance(colour):
    match = re.fullmatch(r"#([0-9a-f]{3}|[0-9a-f]{6})", colour.strip(), re.I)
    if not match:
        return None
    digits = match[1] if len(match[1]) == 6 else "".join(c * 2 for c in match[1])
    channels = [int(digits[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    linear = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]


def contrast(a, b):
    first, second = luminance(a), luminance(b)
    if first is None or second is None:
        return 21  # can't tell, so leave it alone
    return (max(first, second) + 0.05) / (min(first, second) + 0.05)


BASE_THEME = theme_of(BASE_CSS)


def fix_theme(theme):
    """Return the theme with readable colours, and whether anything changed."""
    fixed = dict(theme)
    look = lambda name: fixed[name] if name in fixed else BASE_THEME[name]  # noqa: E731
    for name in ("--text", "--muted"):
        need = 4.5
        if min(contrast(look(name), look("--bg")), contrast(look(name), look("--surface"))) < need:
            dark_page = (luminance(look("--bg")) or 1) < 0.2
            fixed[name] = {"--text": ("#1b1d1a", "#f6f6f2"), "--muted": ("#565a53", "#c3c7bf")}[name][dark_page]
    for name, back in (("--on-accent", "--accent"), ("--on-side", "--side")):
        if back == "--side" and back not in fixed:
            continue
        front = fixed.get(name, look("--on-accent" if back == "--accent" else "--text"))
        if contrast(front, look(back)) < 4.5:
            fixed[name] = max(("#ffffff", "#14150f"), key=lambda c: contrast(c, look(back)))
    return fixed, fixed != theme


def repair_css(css, old_css, files, strict):
    notes, rules = [], parse_css(css)
    if strict:
        rules, dropped = drop_overrides(rules)
        if dropped:
            notes.append("removed styles that fought with base.css")

    def drop_missing_images(rules):
        result = []
        for prelude, body in rules:
            if body and "{" in body:
                body = write_css(drop_missing_images(parse_css(body)))
            elif body:
                good = [d for d in split_declarations(body)
                        if not (m := re.search(rf"url\(\s*[\"']?({IMAGE})", d, re.I)) or exists(m[1], files)]
                if len(good) < len(split_declarations(body)):
                    notes.append("removed a background picture that doesn't exist")
                body = ";".join(good)
            result.append((prelude, body))
        return result

    rules = [r for r in drop_missing_images(rules) if r[1] is None or r[1].strip()]
    theme, old_theme = theme_of(css), theme_of(old_css)
    if old_theme and not theme:
        theme = old_theme
        notes.append("kept the colours and fonts from before")
    theme, changed = fix_theme(theme)
    if changed:
        notes.append("made text colours readable")
    rules = [rule for rule in rules if rule[0] != ":root"]
    if theme:
        rules.insert(0, (":root", ";".join(f"{name}: {value}" for name, value in theme.items())))
    return (write_css(rules), notes) if notes else (css, [])


# ---------- HTML ----------

def exists(path, files):
    return path.startswith(("http://", "https://", "//", "data:")) or re.sub(r"^\.?/", "", path) in files


def repair_html(html, files):
    notes = []

    def change(pattern, replacement, note, count=0):
        nonlocal html
        new = re.sub(pattern, replacement, html, count=count, flags=re.I | re.S)
        if new != html:
            html = new
            if note not in notes:
                notes.append(note)

    if "base.css" not in html:
        change(r"[ \t]*(<link[^>]*stylesheet|<style|</head>)",
               r'  <link rel="stylesheet" href="base.css">\n  \1', "linked base.css", count=1)
    change(r"<nav>", '<nav class="nav">', "styled the menu")

    def picture(match):
        source = re.search(rf"\ssrc=[\"']({IMAGE})[\"']", match[0], re.I)
        if not source or exists(source[1], files):
            return match[0]
        alt = re.search(r"\salt=[\"']([^\"']*)[\"']", match[0])
        label = f' role="img" aria-label="{escape(alt[1])}"' if alt and alt[1] else ""
        return f'<div class="photo"{label}></div>'

    change(r"<img\b[^>]*>", picture, "replaced pictures that don't exist with colour areas")

    def cart_label(match):
        text = re.sub(r"<[^>]*>", "", match[2])
        return match[0] if re.search(r"[a-z]|<svg", text + match[2] * ("<svg" in match[2]), re.I) else f"{match[1]}Cart {match[2].strip()}{match[3]}"

    change(r"(<button\b[^>]*\bcart\b[^>]*>)(.*?)(</button>)", cart_label, "labelled the cart button")

    drawer = re.search(r"<(\w+)[^>]*class=[\"'][^\"']*\bdrawer\b[^\"']*[\"'][^>]*>", html)
    if drawer and not re.search(r">\s*(close|×|✕|&times;)|<button[^>]*close", html[drawer.end():], re.I):
        html = f"{html[:drawer.end()]}\n    {CLOSE_BUTTON}{html[drawer.end():]}"
        notes.append("added a close button to the cart")
    return html, notes


def show_photos(js):
    """Small models give every item a photo address and then forget to show it in the card."""
    field = re.search(r"[{,]\s*[\"']?(image|photo|img|picture)[\"']?\s*:\s*[\"'`]https?://", js)
    if not field or re.search(rf"\.{field[1]}\b|\[[\"']{field[1]}|\{{[^{{}}:]*\b{field[1]}\b[^{{}}:]*\}}\s*(\)\s*=>|=)", js):
        return js  # no photos, or the script already uses them
    label = next((name for name in ("name", "title") if re.search(rf"[{{,]\s*[\"']?{name}[\"']?\s*:", js)), None)

    def area(match):
        item = re.search(r"\$\{(\w+)\.\w+", match[0] + js[match.end():match.end() + 300])
        alt = f"${{{item[1]}.{label}}}" if item and label else ""
        return f'<div class="photo"><img src="${{{item[1]}.{field[1]}}}" alt="{alt}"></div>' if item else match[0]

    return re.sub(r'<div class="photo"(?: style="[^"]*")?>\s*</div>', area, js)


def repair_js(js, files):
    """Replace <img> tags in templates that point to a made-up local picture."""
    def picture(match):
        source = re.search(r"\ssrc=([\"'])(.*?)\1(?=[\s/>])", match[0], re.S)
        path = source[2] if source else ""
        made_up = re.search(r"\.(jpe?g|png|webp|gif|avif|svg)$", path, re.I) and not path.startswith("${")
        return '<div class="photo"></div>' if made_up and not exists(path, files) else match[0]

    fixed = re.sub(r"<img\b(?:\$\{[^}]*\}|[^>$]|\$(?!\{))*>", picture, js)
    notes = ["replaced pictures that don't exist with colour areas"] if fixed != js else []
    everything = "\n".join(content for name, content in files.items() if name.endswith((".js", ".html", ".htm")))
    if re.search(r"(?<![\w$.])\$\(", js) and not re.search(r"(const|let|var)\s+\$\s*=|function\s+\$\s*\(|jquery", everything, re.I):
        by_id = not re.search(r"(?<![\w$.])\$\(\s*[\"'`][.#\[]", js)
        fixed = f"const $ = (name) => document.{'getElementById' if by_id else 'querySelector'}(name);\n{fixed}"
        notes.append("added the missing $ function")
    shown = show_photos(fixed)
    return shown, notes + (["showed each item's photo in its card"] if shown != fixed else [])


def repair(written, old, strict):
    """Yield (name, new content, notes) for each written file that needed a fix.

    strict: also remove rules that restyle base.css. That is right for a new page,
    but not when the user asks for, say, rounder cards.
    """
    files = {**old, **written}
    if "base.css" not in files:
        return
    for name, content in written.items():
        if name.endswith(".css") and name != "base.css":
            fixed, notes = repair_css(content, old.get(name, ""), files, strict)
        elif name.endswith((".html", ".htm")):
            fixed, notes = repair_html(content, files)
        elif name.endswith(".js"):
            fixed, notes = repair_js(content, files)
        else:
            continue
        if notes:
            yield name, fixed, list(dict.fromkeys(notes))
