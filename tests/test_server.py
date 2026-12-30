import asyncio
import io
import json
import random
import re
import zipfile

import httpx
import pytest
from fastapi.testclient import TestClient

from server import providers
from server.app import GenerateRequest, app, build_messages, generate_events
from server.design import BASE_CSS, EXAMPLE, plan
from server.design.repair import contrast, repair, theme_of
from server.providers import ModelError, OpenAICompatibleProvider
from server.splitter import StreamSplitter, parse_info

REAL_CLIENT = httpx.AsyncClient

REPLY = """Use `x` and:

```python src/app.py
s = "``"
print(s)
```
Then:
````markdown README.md
# Hi
```bash
ls
```
````
Done ``now``"""


def run(chunks):
    splitter, events = StreamSplitter(), []
    for chunk in chunks:
        events += splitter.feed(chunk)
    events += splitter.finish()
    chat, files = "", {}
    for event in events:
        if event["type"] == "chat":
            chat += event["text"]
        elif event["type"] == "file_start":
            name = event["name"]
            files[name] = ""
        elif event["type"] == "code":
            files[name] += event["text"]
    return chat, files, events


def test_split_is_the_same_wherever_tokens_are_cut():
    expected = run([REPLY])[:2]
    assert expected[0] == "Use `x` and:\n\nThen:\nDone ``now``"
    assert expected[1] == {
        "src/app.py": 's = "``"\nprint(s)\n',
        "README.md": "# Hi\n```bash\nls\n```\n",
    }
    assert run(REPLY)[:2] == expected
    rng = random.Random(0)
    for _ in range(300):
        cuts = sorted(rng.sample(range(1, len(REPLY)), 12))
        assert run(REPLY[a:b] for a, b in zip([0, *cuts], [*cuts, None]))[:2] == expected


def test_text_is_not_held_back():
    splitter = StreamSplitter()
    assert splitter.feed("Hel") == [{"type": "chat", "text": "Hel"}]


def test_unnamed_block_goes_to_the_only_file_of_that_kind():
    assert parse_info("js", ["app.js", "index.html"]) == ("js", "app.js")
    assert parse_info("css", ["base.css", "style.css"]) == ("css", "style.css")
    assert parse_info("js", ["a.js", "b.js"]) == ("js", "main.js")


def test_later_excerpt_does_not_replace_the_file(monkeypatch):
    whole = "\n".join(f"let v{i} = {i};" for i in range(40))
    reply = f"```js app.js\n{whole}\n```\nThe fix:\n```js\nlet v1 = 1;\n```\n"
    body = "data: " + json.dumps({"choices": [{"delta": {"content": reply}, "finish_reason": "stop"}]}) + "\n\n"
    events = collect(lambda r: httpx.Response(200, text=body), monkeypatch)
    assert {e["name"] for e in events if "name" in e} == {"app.js"}
    assert [e["content"] for e in events if e["type"] == "file_fix"] == [whole + "\n"]


def test_cut_off_file_is_marked():
    assert run(["```python a.py\nx = 1"])[2][-1] == {"type": "file_end", "incomplete": True}


@pytest.mark.parametrize("info,expected", [
    ("python app.py", ("python", "app.py")),
    ('js title="src/a b.js"', ("js", "src/a b.js")),
    ("python:app.py", ("python", "app.py")),
    ("go", ("go", "main.go")),
    ("html", ("html", "index.html")),
    ("", ("text", "snippet.txt")),
])
def test_parse_info(info, expected):
    assert parse_info(info) == expected


def request(**extra):
    return GenerateRequest(messages=[{"role": "user", "content": "hi"}], **extra)


def test_too_long_request_is_refused():
    with pytest.raises(ModelError):
        build_messages(request(files=[{"name": "a", "content": "x" * 70_000}]))


def test_demo_over_http(monkeypatch):
    monkeypatch.setenv("DEMO", "1")
    with TestClient(app) as client:
        assert client.get("/api/status").json()["provider"] == "demo"
        body = {"messages": [{"role": "user", "content": "make a timer"}]}
        events = [json.loads(line) for line in client.post("/api/generate", json=body).text.splitlines()]
        assert client.get("/api/status", headers={"host": "evil.example"}).status_code == 400
    assert any(event.get("name") == "index.html" for event in events)
    assert events[-1]["type"] == "done" and events[-1]["finish"] == "stop"


def collect(handler, monkeypatch):
    monkeypatch.setattr(
        providers.httpx, "AsyncClient",
        lambda **kw: REAL_CLIENT(transport=httpx.MockTransport(handler), **kw),
    )

    async def go():
        provider = OpenAICompatibleProvider("http://model/v1", "m")
        return [event async for event in generate_events(provider, request())]

    return asyncio.run(go())


def test_model_server_stream(monkeypatch):
    def chunk(text=None, finish=None):
        return "data: " + json.dumps(
            {"choices": [{"delta": {"content": text}, "finish_reason": finish}]}) + "\n\n"
    body = chunk("```py a.py\n") + chunk("x=1\n") + chunk(None, "length")
    body += 'data: {"choices": [], "usage": {"completion_tokens": 42}}\n\ndata: [DONE]\n\n'
    events = collect(lambda r: httpx.Response(200, text=body), monkeypatch)
    assert [e["type"] for e in events] == ["file_start", "code", "file_end", "done"]
    assert events[2]["incomplete"] and events[3]["finish"] == "length" and events[3]["tokens"] == 42


def test_model_server_down(monkeypatch):
    def down(_):
        raise httpx.ConnectError("refused")
    assert "Check that the model server is running" in collect(down, monkeypatch)[-1]["message"]
    assert "404" in collect(lambda r: httpx.Response(404, text="no model"), monkeypatch)[-1]["message"]


def test_model_choice_and_list(monkeypatch):
    asked = []

    def handler(req):
        if req.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": [{"id": "z"}, {"id": "m"}, {"id": "nomic-embed"}]})
        asked.append(json.loads(req.content))
        return httpx.Response(200, text="data: [DONE]\n\n")

    monkeypatch.setattr(
        providers.httpx, "AsyncClient",
        lambda **kw: REAL_CLIENT(transport=httpx.MockTransport(handler), **kw))

    async def go():
        provider = OpenAICompatibleProvider("http://model/v1", "m")
        assert await provider.models() == ["m", "z"]
        for model in (None, "z"):
            async for _ in generate_events(provider, request(model=model)):
                pass
        await provider.warm("z")

    asyncio.run(go())
    assert [body["model"] for body in asked] == ["m", "z", "z"]
    assert asked[-1]["max_tokens"] == 1


def test_zip_keeps_names_inside_the_folder(monkeypatch):
    monkeypatch.setenv("DEMO", "1")
    files = [{"name": "src/a.py", "content": "é"}, {"name": "../../etc/x", "content": "1"},
             {"name": "/b.txt", "content": "2"}]
    with TestClient(app) as client:
        data = client.post("/api/zip", json={"files": files}).content
    archive = zipfile.ZipFile(io.BytesIO(data))
    assert archive.namelist() == ["src/a.py", "etc/x", "b.txt"]
    assert archive.read("src/a.py").decode() == "é"


@pytest.mark.parametrize("text,names,guided,adds_base", [
    ("Build a modern clothing store home page in HTML", [], True, True),
    ("Make a website. Plain JavaScript, no frameworks", [], True, True),
    ("Write a Python script that parses HTML", [], False, False),
    ("Write a React landing page", [], False, False),
    ("Sort a list", [], False, False),
    ("Make a website", ["base.css"], True, False),
    ("Add a cart", ["index.html", "base.css"], True, False),
    ("Add a cart", ["index.html", "style.css"], True, False),
])
def test_design_plan(text, names, guided, adds_base):
    guide, add = plan(text, [{"name": name, "content": ""} for name in names])
    assert (bool(guide), add) == (guided, adds_base)
    assert ("Harbour Clay" in guide) == (guided and "index.html" not in names)
    assert ("base.css is already" in guide) == (adds_base or "base.css" in names)


def test_base_css_is_added_once_and_not_sent_to_the_model(monkeypatch):
    sent = []

    def handler(req):
        sent.append(json.loads(req.content)["messages"])
        return httpx.Response(200, text="data: [DONE]\n\n")

    monkeypatch.setattr(
        providers.httpx, "AsyncClient",
        lambda **kw: REAL_CLIENT(transport=httpx.MockTransport(handler), **kw))

    async def go(files):
        body = GenerateRequest(messages=[{"role": "user", "content": "a website"}], files=files)
        return [e async for e in generate_events(OpenAICompatibleProvider("http://model/v1", "m"), body)]

    first = asyncio.run(go([]))
    assert first[0] == {"type": "file_start", "lang": "css", "name": "base.css"}
    second = asyncio.run(go([{"name": "base.css", "content": BASE_CSS}, {"name": "index.html", "content": "<p>"}]))
    assert second[0]["type"] == "done"
    assert "index.html" in sent[1][-1]["content"] and "--radius: 4px" not in sent[1][-1]["content"]


THEME = ":root { --bg: #fff; --text: #333; --accent: #8b4513; }\n"
BASE = {"base.css": BASE_CSS}


def fixed(name, new, old=None, strict=True, others=None):
    result = {n: (text, notes) for n, text, notes in repair({name: new, **(others or {})}, {**BASE, **(old or {})}, strict)}
    return result.get(name, (new, []))


def test_new_page_keeps_the_theme_and_loses_overrides():
    css = THEME + """.card, .cart-line { color: red } body { margin: 9px }
    .hero h1 { font-size: 3em } @media (max-width: 9px) { .grid { gap: 0 } .mine { gap: 1px } }
    @keyframes spin { from { opacity: 0 } to { opacity: 1 } }"""
    text, _ = fixed("style.css", css)
    assert theme_of(text)["--accent"] == "#8b4513"
    assert ".cart-line {" in text and ".mine" in text and "@keyframes spin" in text and "opacity: 1" in text
    assert not re.search(r"\.card\b|body|\.hero|\.grid", text)


def test_requested_style_changes_are_kept():
    css = THEME + ".card { border-radius: 20px }"
    assert fixed("style.css", css, strict=False) == (css, [])


def test_lost_theme_and_missing_picture():
    css = ".promo { background: url('hero-image.jpg') center/cover; color: #fff } .b { background: url(a.png) }"
    text, _ = fixed("style.css", css, old={"style.css": THEME, "a.png": ""}, strict=False)
    assert "hero-image" not in text and "url(a.png)" in text and theme_of(text) == theme_of(THEME)


def test_unreadable_colours_are_fixed():
    text, _ = fixed("style.css", ":root { --bg: #111111; --surface: #1a1a1a; --text: #222; --accent: #ffd34d; --on-accent: #fff; }")
    theme = theme_of(text)
    assert contrast(theme["--text"], "#1a1a1a") > 4.5 and contrast(theme["--on-accent"], "#ffd34d") > 4.5


def test_html_fixes():
    html = """<head><title>x</title></head><nav><a>1</a></nav>
    <button class="btn" aria-label="Cart"><span>0</span></button>
    <img src="bean.jpg" alt="Dark beans"><img src="https://x.org/a.jpg">
    <div class="drawer"><h2>Cart</h2></div>"""
    text, notes = fixed("index.html", html)
    assert text.count('href="base.css"') == 1 and 'class="nav"' in text and "Cart <span>" in text
    assert 'aria-label="Dark beans"></div>' in text and "bean.jpg" not in text and "https://x.org/a.jpg" in text
    assert ">Close</button>" in text and len(notes) == 5
    assert fixed("index.html", text) == (text, [])  # a second run changes nothing


def test_example_needs_no_fixes_and_other_projects_are_left_alone():
    example = dict(re.findall(r"```\w+ (\S+)\n(.*?)\n```", EXAMPLE, re.S))
    assert set(example) == {"index.html", "style.css", "app.js"}
    assert not list(repair(example, BASE, True))
    assert not list(repair({"index.html": "<img src='a.jpg'>"}, {}, True))


def test_made_up_pictures_in_scripts():
    js = """card.innerHTML = `<img src="images/${p.name.replace(/\\s+/g, '-')}.jpg" alt="${p.name}"><h3>x</h3>
    <img src="${p.photo}"><img src="https://x.org/a.png">`;"""
    text, notes = fixed("app.js", js)
    assert notes and text.count('<div class="photo"></div><h3>') == 1
    assert '<img src="${p.photo}"><img src="https://x.org/a.png">' in text


def test_thinking_is_reported_once_and_not_shown_as_text(monkeypatch):
    def chunk(**delta):
        return "data: " + json.dumps({"choices": [{"delta": delta, "finish_reason": None}]}) + "\n\n"
    body = chunk(reasoning="hm") + chunk(reasoning="ok") + chunk(content="Hi") + "data: [DONE]\n\n"
    events = collect(lambda r: httpx.Response(200, text=body), monkeypatch)
    assert [e["type"] for e in events] == ["thinking", "chat", "done"]


def test_review_lists_what_is_missing(monkeypatch):
    sent = []

    def handler(req):
        if req.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": []})
        sent.append(json.loads(req.content))
        text = "- MISSING: a search box.\nMISSING: a sort menu\nMISSING: a sort menu\nThat is all."
        return httpx.Response(200, text="data: " + json.dumps({"choices": [{"delta": {"content": text}}]}) + "\n\n")

    monkeypatch.setattr(
        providers.httpx, "AsyncClient",
        lambda **kw: REAL_CLIENT(transport=httpx.MockTransport(handler), **kw))
    monkeypatch.setenv("MODEL_BASE_URL", "http://model/v1")
    monkeypatch.setenv("MODEL_NAME", "m")
    with TestClient(app) as client:
        reply = client.post("/api/review", json={"request": "Add search", "inventory": ["button: Cart"], "model": "z"})
    assert reply.json() == {"missing": ["a search box", "a sort menu"]}
    assert sent[0]["model"] == "z" and "- button: Cart" in sent[0]["messages"][1]["content"]
