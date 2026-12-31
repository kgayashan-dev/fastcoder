"""Design help for web pages.

Small models write working pages but plain ones. So for a new page the server adds
base.css, a tested stylesheet, and tells the model which classes it has. The model
then spends its effort on content and on one distinct look.
"""

import re
from pathlib import Path

from ..guides import PAGE_GUIDE
from .repair import BASE_CSS, repair  # noqa: F401 (used by server/app.py)

BASE_NAME = "base.css"
EXAMPLE = "\n\n" + (Path(__file__).parent / "example.md").read_text(encoding="utf-8")

WEB = re.compile(r"\b(html|css|web ?(site|page|app)s?|landing|home ?page|portfolio|online (store|shop)|storefront)\b", re.I)
OTHER_STACK = re.compile(r"\b(python|java|c#|php|ruby|django|flask|react|next\.?js|vue|angular|svelte|tailwind|bootstrap)\b", re.I)

DESIGN_GUIDE = """

This is a web design task. Work like a senior designer:
- Use the colours and style that the user asks for. If they name none, pick one accent \
colour and a calm background that fit the subject.
- Write the headline in sentence case, about what the visitor gets.
- Write real, specific copy for the business. No lorem ipsum, no "Welcome to our \
website", no emoji as icons.
- Avoid: everything centred, purple gradients, heavy shadows, a border on every box, \
more than two fonts.
- Never link to image files that don't exist. Use <div class="photo" style="--c1:#..;--c2:#..">.
- Every button and link must work. Style hover and keyboard focus."""

PLAIN_GUIDE = "\n".join(line for line in DESIGN_GUIDE.splitlines() if 'class="photo"' not in line)
BACKEND_FILE = re.compile(r"\.(py|cs|php|rb|go|java)$|(^|/)(package\.json|server\.[cm]?js)$", re.I)
LOOKS = re.compile(r"\b(page|html|front-?end|design|colou?rs?|style|layout|button|table|form|phone|mobile)\b", re.I)

BASE_GUIDE = """

base.css is already in the project. Don't write it. Link it before your own stylesheet:
<link rel="stylesheet" href="base.css">
<link rel="stylesheet" href="style.css">
style.css holds one :root block with the colours and fonts, and nothing else. base.css \
already styles everything below, so rules for these classes make the page worse. Classes:
- Hero: hero > container split > stack (h1, lead, btn) + photo
- Layout: container, section, section-head (title left, controls right), grid (cards), \
split (two columns), stack (text column), row, dark (accent-coloured section)
- Text: lead, muted, price
- Header: site-header > container > logo + nav + buttons; menu-button (shows on phones; \
toggle "open" on nav); site-footer
- Controls: btn, btn outline, btn small, chip (filter; aria-pressed="true" when active), input
- Cards: card > photo + card-info (name left, price right) + btn small
- Cart or menu panel: drawer and overlay (add "open" to both to show them); hide
- Questions: plain <details><summary>, no class needed"""


BACKEND = re.compile(r"\b(back-?end|api|server|database|sqlite|node(\.?js)?|express|fastapi|flask|django|asp\.?net|python|php|laravel)\b|\.net\b", re.I)


def needs_backend(text):
    return bool(BACKEND.search(text))


def has_page(files):
    return any(file["name"].lower().endswith((".html", ".htm")) for file in files)


def is_static_site(files):
    """True if there is nothing here that a command could run."""
    static = (".html", ".htm", ".css", ".js", ".svg", ".md", ".txt")
    return all(file["name"].lower().endswith(static) for file in files)


def is_web_request(text, files):
    if has_page(files):
        return True
    return bool(WEB.search(text)) and not OTHER_STACK.search(text)


def plan(text, files):
    """Return (extra system prompt, whether to add base.css to the project)."""
    if files and not is_static_site(files) and any(BACKEND_FILE.search(file["name"]) for file in files):
        # base.css is a second file, which the project's own server may not serve.
        if has_page(files):
            return (PLAIN_GUIDE, False) if LOOKS.search(text) else ("", False)
        return (PLAIN_GUIDE + PAGE_GUIDE, False) if WEB.search(text) or LOOKS.search(text) else ("", False)
    if not is_web_request(text, files):
        return "", False
    has_base = any(file["name"] == BASE_NAME for file in files)
    # A page that already has its own styles would clash with base.css.
    add_base = not has_base and not has_page(files)
    guide = DESIGN_GUIDE + (BASE_GUIDE if has_base or add_base else "")
    # A worked example helps a small model more than rules do. Later requests have
    # the page itself to follow.
    return guide + ("" if has_page(files) else EXAMPLE), add_base
