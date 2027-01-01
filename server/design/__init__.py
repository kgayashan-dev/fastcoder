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

DASHBOARD_EXAMPLE = "\n\n" + (Path(__file__).parent / "dashboard.md").read_text(encoding="utf-8")

SELLS = re.compile(r"\b(shop|store|cart|basket|checkout|buy|orders?|ordering|e-?commerce|sell|sells|selling)\b", re.I)
PHOTOS = re.compile(r"\b(photos?|pictures?|images?|photography)\b|https?://\S+", re.I)

PHOTO_GUIDE = """

This page has real photos:
- Put each one in <div class="photo"><img src="..." alt="what it shows"></div>.
- If the request gives addresses, copy each address in full, exactly where it belongs. For a list, give \
every item its own `image` field with the full address. Never build an address from the item's id.
- If it gives none, use sample photos: https://picsum.photos/seed/WORD/800/600, with a different WORD for each."""


def between(text, start, end, new=""):
    """Replace the part from start up to end. end stays."""
    head, found, rest = text.partition(start)
    middle, closed, tail = rest.partition(end)
    if not found or not closed:
        raise ValueError(f"example.md has changed near {start!r}")
    return head + new + end + tail


def example_for(text):
    """The worked example, with photos and a cart only if the request needs them. A small
    model copies everything in an example, so it must not have parts that nobody asked for."""
    example = EXAMPLE
    if PHOTOS.search(text):
        example = re.sub(r'<div class="photo" style="[^"$]*"></div>',
                         '<div class="photo"><img src="https://picsum.photos/seed/pottery/1200/800" alt="Blue plates on a shelf"></div>', example)
        example = re.sub(r'(name: "([^"]+)".*?), c1: "[^"]+", c2: "[^"]+"',
                         lambda m: f'{m[1]}, image: "https://picsum.photos/seed/{m[2].lower().replace(" ", "-")}/800/600"', example)
        example = re.sub(r'<div class="photo" style="--c1:\$\{[^"]*"></div>', '<div class="photo"><img src="${p.image}" alt="${p.name}"></div>', example)
    if not SELLS.search(text):
        example = re.sub(r'\n[^\n]*(id="open-cart"|data-add="\$\{p\.id\}">Add|const cart = |\$\("open-cart"\)|\$\("close-cart"\)|showCart\(false\); \}\)|if \(add\)|if \(less\))[^\n]*', "", example)
        example = between(example, '  <div class="overlay"', '  <script src=')
        example = between(example, "function drawCart()", 'document.addEventListener("click"')
        example = example.replace("\ndrawCart();", "").replace("const { add, less, type }", "const { type }")
        example = example.replace("Shop tableware", "See the tableware").replace(">Shop<", ">Tableware<").replace("#shop", "#tableware").replace('id="shop"', 'id="tableware"')
    return example


WEB = re.compile(r"\b(html|css|web ?(site|page|app)s?|landing|home ?page|portfolio|online (store|shop)|storefront|dashboards?)\b|attached a picture of a design", re.I)
DASHBOARD = re.compile(r"\b(dashboards?|admin (panel|page|area)|control panel|back[- ]office)\b", re.I)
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

PHOTO_RULE = next(line for line in DESIGN_GUIDE.splitlines() if 'class="photo"' in line) + "\n"
PLAIN_GUIDE = "\n".join(line for line in DESIGN_GUIDE.splitlines() if 'class="photo"' not in line)
DRAWS = re.compile(r"innerHTML|createElement\(|insertAdjacentHTML")


def drawn_photos(files):
    """Where the photos of a list go if a script draws that list: in the HTML they would be lost."""
    for file in files:
        if file["name"].endswith(".js") and DRAWS.search(file["content"]) and 'class="photo"' in file["content"]:
            return (f"\n- {file['name']} draws the list, so its photos go in {file['name']}: give every item in the array an `image` field "
                    'and change the template to <div class="photo"><img src="${p.image}" alt="${p.name}"></div>. '
                    "Don't write the list items in the HTML.")
    return ""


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


DASHBOARD_GUIDE = """

This is a working screen that people use every day, not a shop front:
- Use the colours and style that the user asks for. If they name none, pick a calm background and one accent colour.
- Every item of the menu opens its own view with real content. Every button and field works.
- Work out every total and every number card from the data in app.js, so that they always agree.
- Use real, specific sample data for the business.

base.css is already in the project. Don't write it. Link it before your own stylesheet:
<link rel="stylesheet" href="base.css">
<link rel="stylesheet" href="style.css">
style.css holds one :root block with the colours and fonts, and nothing else. base.css already styles these \
classes, so rules for them make the page worse:
- app > side (logo, nav with buttons; "active" on the open one) + main
- main > view (one for each menu item; hidden when closed) > topbar (h1, and an input on the right), stats, panels, panel
- stats > stat > span (label) + strong (number)
- panels: a wide panel and a narrow one. panel: h2 with bars, rows or a table
- bars > div > span (number) + i style="--h:60%" + span (label); "best" on the highest
- rows > li > span + strong; tag; num (numbers in a table, on both th and td); form > label > span + input with its own id; btn, btn outline, btn small, input
- Colours: --side and --on-side for the menu, --bar for the bars, --accent for what is active"""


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
    if add_base and DASHBOARD.search(text):
        return DASHBOARD_GUIDE + DASHBOARD_EXAMPLE, True
    if PHOTOS.search(text):
        guide = guide.replace(PHOTO_RULE, "") + PHOTO_GUIDE + drawn_photos(files)
    return guide + ("" if has_page(files) else example_for(text)), add_base
