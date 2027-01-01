import asyncio
import io
import json
import os
import random
import re
import subprocess
import sys
import time
import zipfile

import httpx
import pytest
from fastapi.testclient import TestClient

from server import providers
from server.app import GenerateRequest, app, build_messages, generate_events
from server.design import BASE_CSS, DASHBOARD_EXAMPLE, EXAMPLE, example_for, plan
from server.design.repair import contrast, repair, theme_of
from server import commands, planner, projects
from server.commands import run_events
from server.edits import apply_edits
from server.guides import DATABASE_GUIDE, FASTAPI_GUIDE, PAGE_GUIDE, guides_for
from server.edits import ReplyFiles
from server.intent import intent_of, quick
from server.planner import read_steps
from server.python_repair import repair_python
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
    for text in (EXAMPLE, DASHBOARD_EXAMPLE):
        example = dict(re.findall(r"```\w+ (\S+)\n(.*?)\n```", text, re.S))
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
        text = "- a search box => MISSING\n2. **a sort menu** -> MISSING\n- a sort menu => MISSING\n- cart => button: Cart\n- search photo => MISSING\nThat is all."
        return httpx.Response(200, text="data: " + json.dumps({"choices": [{"delta": {"content": text}}]}) + "\n\n")

    monkeypatch.setattr(
        providers.httpx, "AsyncClient",
        lambda **kw: REAL_CLIENT(transport=httpx.MockTransport(handler), **kw))
    monkeypatch.setenv("MODEL_BASE_URL", "http://model/v1")
    monkeypatch.setenv("MODEL_NAME", "m")
    with TestClient(app) as client:
        reply = client.post("/api/review", json={"request": "Add search and a menu for sorting", "inventory": ["button: Cart", "photo: A shirt"], "model": "z"})
    assert reply.json() == {"missing": ["a search box", "a sort menu"], "finished": True}
    assert sent[0]["model"] == "z" and "- button: Cart" in sent[0]["messages"][1]["content"]


def pair(find, replace):
    return f"<<<<<<< FIND\n{find}\n=======\n{replace}{chr(10) if replace else ''}>>>>>>> REPLACE\n"


CODE = "function a() {\n    let x = 1;\n    return x;\n}\n\nfunction b() {\n    return 2;\n}\n"


def test_edits_exact_loose_and_several():
    text, done, failed = apply_edits(CODE, pair("    let x = 1;", "    let x = 5;") + pair("return 2;", "return 3;"))
    assert (done, failed) == (2, []) and "let x = 5;" in text and "return 3;" in text
    # Wrong indentation is taken from the file.
    text, done, _ = apply_edits(CODE, pair("  let x = 1; \n  return x;", "  let x = 1;\n  if (x) {\n    x += 1;\n  }\n  return x;"))
    assert done == 1 and "    let x = 1;\n    if (x) {\n      x += 1;\n    }\n    return x;\n}" in text
    text, done, _ = apply_edits(CODE, pair("    let x = 1;", ""))
    assert done == 1 and text.startswith("function a() {\n    return x;")


def test_edits_that_do_not_fit_say_why():
    text, done, failed = apply_edits("a\nb\na\nc\n", pair("a", "z") + pair("nope", "z") + pair("c", "d"))
    assert text == "a\nb\na\nd\n" and done == 1
    assert "2 times" in failed[0] and "`nope`" in failed[1]
    assert apply_edits("a\n", "just text")[1:] == (0, ["the edit block has no complete FIND and REPLACE pair"])


def events_for(reply, files, monkeypatch):
    body = "data: " + json.dumps({"choices": [{"delta": {"content": reply}, "finish_reason": "stop"}]}) + "\n\n"
    monkeypatch.setattr(providers.httpx, "AsyncClient",
                        lambda **kw: REAL_CLIENT(transport=httpx.MockTransport(lambda r: httpx.Response(200, text=body)), **kw))

    async def go():
        provider = OpenAICompatibleProvider("http://model/v1", "m")
        return [e async for e in generate_events(provider, request(files=files))]

    return asyncio.run(go())


def test_edit_blocks_in_a_reply(monkeypatch):
    reply = (f"```edit a.js\n{pair('return 2;', 'return 3;')}```\n```javascript a.js\n{pair('let x = 1;', 'let x = 4;')}```\n"
             f"```edit gone.js\n{pair('q', 'r')}```\n")
    edits = [e for e in events_for(reply, [{"name": "a.js", "content": CODE}], monkeypatch) if e["type"] == "file_edit"]
    assert [e["applied"] for e in edits] == [1, 1, 0]
    assert "return 3;" in edits[1]["content"] and "let x = 4;" in edits[1]["content"]
    assert edits[2]["content"] is None and "no such file" in edits[2]["failed"][0]


def test_part_of_a_file_does_not_replace_it(monkeypatch):
    long = CODE * 12
    edit = [e for e in events_for("```js a.js\nlet x = 2;\n```\n", [{"name": "a.js", "content": long}], monkeypatch) if e["type"] == "file_edit"]
    assert edit[0]["content"] == long and "only a part" in edit[0]["failed"][0]


def test_projects_are_folders(tmp_path, monkeypatch):
    monkeypatch.setenv("DEMO", "1")
    monkeypatch.setattr(projects, "ROOT", tmp_path / "all")
    with TestClient(app) as client:
        assert client.get("/api/projects").json()["projects"] == []
        assert client.post("/api/projects", json={"name": "Nilam Batik"}).json() == {"name": "Nilam Batik"}
        assert client.post("/api/projects", json={"name": "Nilam Batik"}).json() == {"name": "Nilam Batik 2"}
        url = "/api/projects/Nilam Batik"
        files = [{"name": "index.html", "content": "<p>é</p>\r\n"}, {"name": "src/a.js", "content": "1"}]
        assert client.put(url, json={"files": files, "chat": [{"role": "user", "text": "hi"}]}).status_code == 200
        folder = tmp_path / "all" / "Nilam Batik"
        (folder / "logo.png").write_bytes(b"\x89PNG\xff")
        (folder / "node_modules").mkdir()
        (folder / "node_modules" / "x.js").write_text("no")
        data = client.get(url).json()
        assert data["files"] == files and data["left_out"] == ["logo.png"] and data["chat"][0]["text"] == "hi"
        client.put(url, json={"deleted": ["src/a.js"]})
        assert not (folder / "src/a.js").exists()
        for bad in ("../x", "/../../x", ".git/config", "", "a/../../b", ".fastcoder/chat.json"):
            assert client.put(url, json={"files": [{"name": bad, "content": "x"}]}).status_code == 400, bad
        (tmp_path / "outside").mkdir()
        (folder / "link").symlink_to(tmp_path / "outside")
        assert client.put(url, json={"files": [{"name": "link/x", "content": "x"}]}).status_code == 400
        assert client.post("/api/projects", json={"name": "../evil"}).status_code == 400
        assert client.get("/api/projects/..%2Fall").status_code in (400, 404)


def test_default_model_is_local_and_good():
    names = ["qwen2.5-coder:7b", "gemma3:4b", "glm-5.3-flash:cloud", "qwen3.5:9b", "qwen3:8b"]
    assert providers.best_of(names) == "qwen3.5:9b"
    assert providers.best_of(["gemma3:4b"]) == "gemma3:4b"
    assert providers.best_of(["x:cloud"]) == "x:cloud"


def test_unclosed_block_before_the_next_file():
    _, files, _ = run(["```html index.html\n<p>\n```javascript app.js\nlet x;\n```\n"])
    assert files == {"index.html": "<p>\n", "app.js": "let x;\n"}
    _, files, _ = run(["```markdown a.md\ntext\n```python b.py\nx\n```\n"])
    assert "b.py" not in files


def test_rename_and_remove_keep_the_files(tmp_path, monkeypatch):
    monkeypatch.setenv("DEMO", "1")
    monkeypatch.setattr(projects, "ROOT", tmp_path)
    with TestClient(app) as client:
        for name in ("A", "B"):
            client.post("/api/projects", json={"name": name})
        client.put("/api/projects/A", json={"files": [{"name": "x.py", "content": "1"}], "chat": []})
        assert client.patch("/api/projects/A", json={"name": "B"}).status_code == 409
        assert client.patch("/api/projects/A", json={"name": "../C"}).status_code == 400
        assert client.patch("/api/projects/A", json={"name": "C"}).json() == {"name": "C"}
        assert [p["name"] for p in client.get("/api/projects").json()["projects"]].count("C") == 1
        moved = client.delete("/api/projects/C").json()["moved_to"]
        assert [p["name"] for p in client.get("/api/projects").json()["projects"]] == ["B"]
    assert (projects.Path(moved) / "x.py").read_text() == "1"


def test_chat_mode_only_answers(monkeypatch):
    sent = []

    def handler(req):
        sent.append(json.loads(req.content)["messages"])
        chunk = {"choices": [{"delta": {"content": "Use this:\n```js a.js\nlet x;\n```\n"}, "finish_reason": "stop"}]}
        return httpx.Response(200, text="data: " + json.dumps(chunk) + "\n\n")

    monkeypatch.setattr(providers.httpx, "AsyncClient",
                        lambda **kw: REAL_CLIENT(transport=httpx.MockTransport(handler), **kw))

    async def go():
        body = request(mode="chat", files=[{"name": "index.html", "content": "<p>"}])
        return [e async for e in generate_events(OpenAICompatibleProvider("http://model/v1", "m"), body)]

    events = asyncio.run(go())
    assert [e["type"] for e in events] == ["chat", "done"] and "```js" in events[0]["text"]
    assert "Fastcoder" in sent[0][0]["content"] and "FIND" not in str(sent) and "index.html" in sent[0][-1]["content"]


def test_thinking_is_off_unless_asked_and_has_a_fallback(monkeypatch):
    sent = []

    def handler(req):
        body = json.loads(req.content)
        sent.append(body.get("reasoning_effort"))
        if body.get("reasoning_effort"):
            return httpx.Response(400, text="unknown setting")
        return httpx.Response(200, text='data: {"choices": [{"delta": {"content": "Hi"}, "finish_reason": "stop"}]}\n\n')

    monkeypatch.setattr(providers.httpx, "AsyncClient",
                        lambda **kw: REAL_CLIENT(transport=httpx.MockTransport(handler), **kw))

    async def go(think):
        provider = OpenAICompatibleProvider("http://model/v1", "m")
        return [e["type"] async for e in generate_events(provider, request(mode="chat", think=think))]

    assert asyncio.run(go(False)) == ["chat", "done"] and sent == ["none", None]
    assert asyncio.run(go(True)) == ["chat", "done"] and sent[2:] == [None]


def commands_in(text, cut=1):
    chunks = [text[i:i + cut] for i in range(0, len(text), cut)]
    chat, files, events = run(chunks)
    return [e["text"] for e in events if e["type"] == "command"], files, chat


def test_run_blocks_become_commands_and_scripts_stay_files():
    text = "Hi.\n```python app.py\nx = 1\n```\n```run\n# test it\n$ python app.py\n```\nThen\n```bash\nnpm test\n```\n" \
           "```sh\n#!/bin/sh\nls\n```\n```bash deploy.sh\necho hi\n```\n"
    for cut in (1, 7, 500):
        found, files, chat = commands_in(text, cut)
        assert found == ["python app.py", "npm test"] and chat == "Hi.\nThen\n"
        assert files == {"app.py": "x = 1\n", "deploy.sh": "echo hi\n", "main.sh": "#!/bin/sh\nls\n"}
    # forgotten and missing ends
    assert commands_in("```js a.js\n1\n```run\nnode a.js\n```\n")[:2] == (["node a.js"], {"a.js": "1\n"})
    assert commands_in("```run\npip install x\n```python b.py\n2\n```\n")[:2] == (["pip install x"], {"b.py": "2\n"})
    assert commands_in("```run npm test\n```\n")[0] == ["npm test"]
    assert commands_in("```run\nrm -r half")[0] == []  # never offer a command that was cut off


HERE = {"base_url": "http://localhost:8000", "client": ("127.0.0.1", 5000)}
PAGE = {"origin": "http://localhost:8000"}


def run_in(client, command, project="P"):
    with client.stream("POST", f"/api/projects/{project}/run", json={"command": command}, headers=PAGE) as response:
        assert response.status_code == 200
        events = [json.loads(line) for line in response.iter_lines()]
    return "".join(e["text"] for e in events if e["type"] == "output"), events


def test_commands_run_in_the_project(tmp_path, monkeypatch):
    monkeypatch.setattr(projects, "ROOT", tmp_path)
    monkeypatch.setenv("MODEL_API_KEY", "hidden")
    (tmp_path / "P").mkdir()
    with TestClient(app, **HERE) as client:
        output, events = run_in(client, "pwd; echo [$MODEL_API_KEY]; cat; echo oops >&2; exit 3")
        assert str(tmp_path / "P") in output and "[]" in output and "oops" in output
        assert events[-1]["type"] == "exit" and events[-1]["code"] == 3
        assert run_in(client, "false\necho no")[0] == ""  # stops at the first error
        output, events = run_in(client, "sleep 60 & echo $! > pid; echo ok")
        assert output == "ok\n" and events[-1]["seconds"] < 3
        time.sleep(0.3)
        assert not alive(int((tmp_path / "P/pid").read_text()))
        output, _ = run_in(client, "yes | head -c 3000000; echo end")
        assert len(output) < 1_000_000 and output.endswith("end\n")
        output, _ = run_in(client, "python -c 'import sys; print(sys.prefix)'")
        assert str(tmp_path / "P/.venv") in output


def alive(pid):
    try:
        os.kill(pid, 0)
        return "Z" not in open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1][:3] if os.path.exists("/proc") else True
    except ProcessLookupError:
        return False


def test_a_server_is_noticed_and_ends_with_the_page(tmp_path):
    async def go():
        closed, seen = False, []

        async def gone():
            return closed
        async for event in run_events("echo Listening on http://0.0.0.0:8123; echo $$ > pid; exec sleep 60", tmp_path, gone):
            seen.append(event)
            closed = event["type"] == "serving"
        return seen

    seen = asyncio.run(go())
    assert seen[-1] == {"type": "serving", "url": "http://localhost:8123"}
    time.sleep(0.3)
    assert not alive(int((tmp_path / "pid").read_text()))


def test_only_this_page_on_this_computer_can_run_commands(tmp_path, monkeypatch):
    monkeypatch.setattr(projects, "ROOT", tmp_path)
    (tmp_path / "P").mkdir()
    url, body = "/api/projects/P/run", {"command": "touch bad"}
    with TestClient(app, **HERE) as client:
        for origin in ("null", "http://localhost:3000", "https://evil.example"):
            assert client.post(url, json=body, headers={"origin": origin}).status_code == 403
            assert client.post("/api/projects", json={"name": "X"}, headers={"origin": origin}).status_code == 403
        assert client.post(url, json=body).status_code == 403  # no origin at all
        assert client.post("/api/projects/..%2F..%2Fetc/run", json=body, headers=PAGE).status_code in (400, 404, 405)
        monkeypatch.setenv("RUN_COMMANDS", "0")
        assert client.post(url, json=body, headers=PAGE).status_code == 403
        monkeypatch.delenv("RUN_COMMANDS")
    with TestClient(app, base_url="http://localhost:8000", client=("192.168.1.9", 5000)) as client:
        assert client.post(url, json=body, headers=PAGE).status_code == 403
    assert not (tmp_path / "P/bad").exists() and not (tmp_path / "X").exists()


def test_mac_sandbox_limits_writing(tmp_path, monkeypatch):
    monkeypatch.setattr(commands.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(commands, "SANDBOX", "/bin/sh")  # only has to exist
    line = commands.command_line("ls", tmp_path)
    assert f"W0={tmp_path.resolve()}" in line and line[-1] == "ls" and "(deny file-write*)" in line[line.index("-p") + 1]
    assert any(part.startswith("P0=") and part.endswith("/.ssh") for part in line)


def test_plans_are_read_from_the_answers_of_small_models(monkeypatch):
    answer = "Here is the plan:\n\n1. **Data**: Create data.js with 8 products.\n   - id and name\n2) Page: Create index.html: a list.\n" \
             "Step 3: Add tests for every function in the file\n"
    assert read_steps(answer) == [
        {"title": "Data", "detail": "Create data.js with 8 products. id and name"},
        {"title": "Page", "detail": "Create index.html: a list."},
        {"title": "Add tests for every function in", "detail": "Add tests for every function in the file"},
    ]
    seen = []
    assert read_steps("I can't do that.") == [] and len(read_steps("1. a: b\n" * 30)) == 10

    def handler(req):
        if req.method == "POST":
            seen.append(req.content)
        text = "Sorry" if "zzz" in req.content.decode() else answer
        return httpx.Response(200, text=f'data: {json.dumps({"choices": [{"delta": {"content": text}, "finish_reason": "stop"}]})}\n\n')

    monkeypatch.setattr(providers.httpx, "AsyncClient",
                        lambda **kw: REAL_CLIENT(transport=httpx.MockTransport(handler), **kw))
    with TestClient(app) as client:
        app.state.provider = OpenAICompatibleProvider("http://model/v1", "m")
        assert len(client.post("/api/plan", json={"request": "A shop"}).json()["steps"]) == 3
        assert client.post("/api/plan", json={"request": "zzz"}).status_code == 502
        assert all(json.loads(body).get("reasoning_effort") == "none" for body in seen)
        monkeypatch.setattr(planner, "SECONDS", -1)
        assert client.post("/api/plan", json={"request": "A shop"}).status_code == 504


def test_a_page_with_a_server_can_still_run_commands(monkeypatch):
    sent = []

    def handler(req):
        sent.append(json.loads(req.content)["messages"][0]["content"])
        return httpx.Response(200, text='data: {"choices": [{"delta": {"content": "Hi"}, "finish_reason": "stop"}]}\n\n')

    monkeypatch.setattr(providers.httpx, "AsyncClient",
                        lambda **kw: REAL_CLIENT(transport=httpx.MockTransport(handler), **kw))

    async def go(text, about=None):
        body = GenerateRequest(messages=[{"role": "user", "content": text}], about=about)
        return [e async for e in generate_events(OpenAICompatibleProvider("http://model/v1", "m"), body)]

    asyncio.run(go("A website for a cafe"))
    asyncio.run(go("A web app with an Express backend"))
    events = asyncio.run(go("Goal: a website with a Node API. Do step 1", about="Create server.js with the routes"))
    assert ["run block" in text for text in sent] == [False, True, True]
    assert "base.css" in sent[0] and "base.css" not in sent[2] and events[0]["type"] == "chat"


def test_a_long_wait_can_be_explained(monkeypatch):
    def handler(req):
        return httpx.Response(200, json={"models": [{"name": "other:7b"}]} if req.url.path == "/api/ps" else {"data": []})

    monkeypatch.setattr(providers.httpx, "AsyncClient",
                        lambda **kw: REAL_CLIENT(transport=httpx.MockTransport(handler), **kw))
    with TestClient(app) as client:
        app.state.provider = OpenAICompatibleProvider("http://localhost:11434/v1", "m")
        assert client.get("/api/loaded").json() == {"loaded": ["other:7b"]}
        app.state.provider = OpenAICompatibleProvider("https://cloud.example/v1", "m")
        assert client.get("/api/loaded").json() == {"loaded": None}


def test_a_name_on_the_first_line_of_a_block_is_used():
    text = "A.\n```\nrequirements.txt\nfastapi\n```\n```python\n# src/app.py\nx = 1\n```\n```conftest.py\ny = 2\n```\n" \
           "```python\nimport os\nz = 3\n```\n```json\n{}\n```\n```\n```\n"
    for cut in (1, 5, 999):
        _, files, chat = commands_in(text, cut)
        assert chat == "A.\n"
        assert files == {"requirements.txt": "fastapi\n", "src/app.py": "x = 1\n", "conftest.py": "y = 2\n",
                         "main.py": "import os\nz = 3\n", "main.json": "{}\n", "snippet.txt": ""}
    assert run(["```python\nprint(1)"])[1] == {"main.py": "print(1)"}


def test_a_forgotten_name_comes_from_the_text_around_it():
    def names(text, existing=(), request=""):
        splitter = StreamSplitter(existing, request)
        return [e["name"] for e in splitter.feed(text) + splitter.finish() if e["type"] == "file_start"]

    text = "I will create `requirements.txt`, `database.py` and `test_database.py`.\n```text\nfastapi\n```\n```python database.py\nx\n```\n"
    assert names(text) == ["requirements.txt", "database.py"]
    assert names("```\nfastapi\n```\n", request="Create requirements.txt and main.py") == ["requirements.txt"]
    assert names("Now **src/api.py**:\n```python\nx = 1\n```\n", ["main.py"]) == ["src/api.py"]
    assert names("```python\nx = 1\n```\n", ["app.py"], "Add test_app.py") == ["app.py"]  # the only one there is
    # Quoted code is no file, and must never replace one
    quote = "In `a.py` I see:\n```python\nx = 1\n...\n```\nThat is wrong.\n```edit a.py\nz\n```\n"
    assert names(quote, ["a.py", "b.py"]) == ["a.py"]
    splitter = StreamSplitter(["a.py", "b.py"])
    shown = "".join(e["text"] for piece in quote for e in splitter.feed(piece) if e["type"] == "chat")
    assert shown == quote.split("```edit")[0]
    assert names("Better.\n```html\n<p>\n```\n", request="Version 2.5 of the site") == ["index.html"]


def test_guides_are_added_only_where_they_help():
    task = "Build a stock app with Python, FastAPI and SQLite"
    assert guides_for(task, []) == DATABASE_GUIDE + FASTAPI_GUIDE
    assert guides_for("Build a website for a cafe", []) == ""
    assert guides_for("Build an Express API with SQLite", []) == ""
    done = [{"name": "conftest.py", "content": ""}, {"name": "main.py", "content": "from fastapi import FastAPI"}]
    assert guides_for(task, done) == ""


def test_a_page_of_a_backend_has_everything_in_one_file():
    backend = [{"name": "main.py", "content": "from fastapi import FastAPI"}]
    guide, base = plan("Page: Create index.html with the table", backend)
    assert not base and "base.css" not in guide and PAGE_GUIDE in guide and "photo" not in guide
    assert plan("API: Create main.py with the routes", backend) == ("", False)
    assert PAGE_GUIDE not in plan("Make the button blue", [*backend, {"name": "index.html", "content": "<p>"}])[0]
    assert plan("A website for a cafe", [])[1]


def test_the_code_in_the_guides_works(tmp_path):
    pytest.importorskip("sqlalchemy")
    for name, code in re.findall(r"```python (\S+)\n(.*?)```", DATABASE_GUIDE + FASTAPI_GUIDE, re.S):
        (tmp_path / name).write_text(code)
    (tmp_path / "index.html").write_text("<p>Hi")
    for number in (1, 2):  # each test must start with an empty database
        (tmp_path / f"test_{number}.py").write_text(
            "from fastapi.testclient import TestClient\nfrom main import app\nfrom database import Room, SessionLocal\nclient = TestClient(app)\n"
            "def test_it():\n    r = client.post('/api/rooms', json={'name': 'A', 'price': 5})\n"
            "    assert (r.status_code, r.json()) == (201, {'id': 1, 'name': 'A', 'price': 5})\n"
            "    assert SessionLocal().query(Room).count() == 1 and client.get('/api/rooms/1').json()['name'] == 'A'\n"
            "    assert client.get('/api/rooms/2').status_code == 404 and client.get('/').text == '<p>Hi'\n"
            "    assert client.post('/api/rooms', json={'name': '', 'price': 5}).status_code == 422\n")
    done = subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider"], cwd=tmp_path, capture_output=True, text=True)
    assert "2 passed" in done.stdout, done.stdout[-2000:]
    assert not (tmp_path / "app.db").exists()  # the real database is never touched


def test_forgotten_imports_and_test_database_are_added():
    database = "import os\nfrom sqlalchemy.orm import DeclarativeBase\nurl = os.getenv('DATABASE_URL')\nengine = SessionLocal = 1\n\nclass Base(DeclarativeBase):\n    pass\n"
    test = '"""Doc."""\nfrom database import Base\n\n@pytest.fixture\ndef db():\n    return SessionLocal()\n\ndef test_a(db):\n    x = [y for y in range(3)]\n    assert datetime.now() and Base and mystery\n'
    fixed = {name: (text, notes) for name, text, notes in repair_python({"test_db.py": test}, {"database.py": database, "test_db.py": test})}
    text = fixed["test_db.py"][0]
    assert text.startswith('"""Doc."""\nimport pytest\nfrom datetime import datetime\nfrom database import Base\nfrom database import SessionLocal\n')
    assert "mystery" not in str(fixed["test_db.py"][1])  # never guess
    assert "from database import Base, engine" in fixed["conftest.py"][0]
    # Good files, broken files and other people's set-ups stay as they are
    assert not list(repair_python({"a.py": "import os\nprint(os.name)\n"}, {"a.py": "import os\nprint(os.name)\n"}))
    assert not list(repair_python({"a.py": "def broken(:\n"}, {"a.py": "def broken(:\n"}))
    assert not list(repair_python({"test_a.py": "x = 1\n"}, {"test_a.py": "x = 1\n", "database.py": database, "conftest.py": ""}))


def test_json_bodies_are_read_from_the_body():
    code = "from fastapi import Depends, FastAPI\nfrom pydantic import BaseModel\napp = FastAPI()\n\nclass Sell(BaseModel):\n    amount: int\n\n" \
           '@app.post("/sell/{item}")\ndef sell(item: int, request: Sell = Depends(), db: int = Depends(get_db)):\n    pass\n\n' \
           '@app.get("/find")\ndef find(filters: Sell = Depends()):\n    pass\n\ndef get_db():\n    pass\n'
    [(_, fixed, notes)] = repair_python({"main.py": code}, {"main.py": code})
    assert "request: Sell, db: int = Depends(get_db)" in fixed and "filters: Sell = Depends()" in fixed
    assert notes == ["Sell is read from the JSON body"]
    late = "import os\n\ndef f():\n    return os, json\n\nimport re\n"
    [(_, fixed, _)] = repair_python({"a.py": late}, {"a.py": late})
    assert fixed.startswith("import json\nimport os\n")


def test_the_example_has_only_what_the_request_needs():
    shop, cafe = example_for("An online shop"), example_for("A website for a cafe with photos")
    assert shop == EXAMPLE and "open-cart" in shop
    for word in ("cart", "Cart", "drawer", "data-add", "c1", "undefined"):
        assert word not in cafe, word
    assert cafe.count("picsum.photos") == 1 + cafe.count("{ id: ") and "${p.image}" in cafe
    assert "cart" in example_for("A shop with pictures") and "--c1" not in example_for("A shop with pictures")
    guide, _ = plan("A website for a cafe with photos", [])
    assert "Never build an address" in guide and "Never link to image files" not in guide
    assert "Never build an address" not in plan("A website for a cafe", [])[0]


@pytest.mark.parametrize("text, files, kind", [
    ("how are you", True, "talk"), ("Hi!", False, "talk"), ("hello there, how are you?", True, "talk"), ("Thanks a lot!", True, "talk"),
    ("ok", True, "talk"), ("ok thanks", True, "talk"), ("who are you?", False, "talk"), ("Ayubowan", False, "talk"), ("???", True, "talk"),
    ("yes", True, "work"), ("continue", True, "work"), ("fix it", True, "work"),
    ("Make the header green", True, "work"), ("can you add a search box?", True, "work"), ("hi, please add a footer", True, "work"),
    ("run the tests", True, "work"), ("Write a Python program that adds numbers", False, "work"),
    ("how does the cart work?", False, "question"), ("What does app.js do?", True, "question"), ("explain this code", True, "question"),
    ("why is the button not working?", True, None), ("What is the capital of France?", True, None), ("the menu looks odd", True, None),
    ("the cart is empty after i press add", True, None),
    ('create an html css js based web site for clothing brand called "Navoryoo"', True, "new"),
    ("Build a modern, responsive, single-file website (index.html)", True, "new"), ("Create an online store for shoes", True, "new"),
    ("create an html css js based web site for shoes", False, "work"),
    ("Create a menu for the site", True, "work"), ("add a contact page to the website", True, "work"), ("Write a test for the app", True, "work"),
    ("make the site blue", True, "work"), ("Create a footer", True, "work"),
])
def test_clear_messages_are_recognised_by_their_words(text, files, kind):
    assert quick(text, files) == kind


def test_the_model_decides_about_the_rest():
    class Fake:
        def __init__(self, answer):
            self.answer, self.asked = answer, 0

        async def stream(self, messages, files, model, think=None):
            self.asked += 1
            for piece in self.answer:
                yield {"text": piece}

    def decide(answer, text="the menu looks odd"):
        fake = Fake(answer)
        return asyncio.run(intent_of(fake, "m", text, True)), fake.asked

    assert decide("WORK") == ("work", 1) and decide(" talk.") == ("talk", 1)
    assert decide("Hmm" * 100) == ("work", 1) and decide("", "is red nice for it or not?")[0] == "question"
    assert decide("WORK", "how are you") == ("talk", 0)  # no need to ask


def test_an_edit_without_a_name_finds_its_file():
    def send(block, files):
        splitter, reply, events = StreamSplitter(files, "x"), ReplyFiles(files), []
        for event in splitter.feed(f"```edit\n<<<<<<< FIND\n{block}\n>>>>>>> REPLACE\n```\n") + splitter.finish():
            events += reply.watch(event)
        return reply, events

    files = {"a.js": "let x = 1;\n", "index.html": "<p>Hi</p>\n"}
    reply, events = send("let x = 1;\n=======\nlet x = 2;", files)
    assert reply.written == {"a.js": "let x = 2;\n"} and [(e["name"], e["content"]) for e in events][1] == ("a.js", "let x = 2;\n")
    assert events[0]["content"] is None and not events[0]["failed"]
    assert "no such file" in send("nothing\n=======\ny", files)[1][0]["failed"][0]  # two files, so don't guess
    page = "<!doctype html>\n<html>new</html>"
    reply = ReplyFiles({"index.html": "<!DOCTYPE html>\n<html>old</html>\n"})
    for event in ({"type": "file_start", "name": "index.html", "lang": "edit"},
                  {"type": "code", "text": f"<<<<<<< FIND\n<!doctype html>\n...\n=======\n{page}\n>>>>>>> REPLACE\n"}, {"type": "file_end"}):
        reply.watch(event)
    assert reply.written["index.html"] == page + "\n"


def test_the_browser_always_checks_for_new_files():
    with TestClient(app) as client:
        for path in ("/", "/app.js", "/style.css"):
            assert client.get(path).headers["cache-control"] == "no-cache"
        assert client.get("/app.js", headers={"if-none-match": client.get("/app.js").headers["etag"]}).status_code == 304


def test_an_edit_can_change_a_part_of_a_line():
    block = "<<<<<<< FIND\n<h1>Hi</h1>\n=======\n<h1>Hello</h1>\n>>>>>>> REPLACE\n"
    assert apply_edits("<main><h1>Hi</h1></main>\n", block) == ("<main><h1>Hello</h1></main>\n", 1, [])
    assert apply_edits("<h1>Hi</h1><h1>Hi</h1>\n", block)[1] == 0  # twice, so it isn't clear which


def test_review_ignores_things_nobody_asked_for():
    from server.review import asked_for
    request = "Use real photos for the hero and all 6 products. Change the main headline and the Oxford Shirt price."
    assert not asked_for("search box", request) and not asked_for("newsletter form", request)
    assert asked_for("product price", request) and asked_for("hero photo", request)
    assert asked_for("a menu", "Add a menu") and asked_for("contact form", "A page with a form for contacts")


def test_photos_of_a_drawn_list_go_in_the_script():
    page = {"name": "index.html", "content": '<div id="products"></div><script src="app.js"></script>'}
    script = {"name": "app.js", "content": '$("products").innerHTML = items.map((p) => `<div class="photo" style="--c1:${p.c1}"></div>`).join("");'}
    assert "app.js draws the list" in plan("Use real photos", [page, script])[0]
    assert "draws the list" not in plan("Use real photos", [page])[0]
    assert "draws the list" not in plan("Make the text bigger", [page, script])[0]


def test_photos_in_the_list_are_shown_in_the_cards():
    js = """const items = [{ name: "Shirt", c1: "#fff", image: "https://x.org/a?w=8" }];
    list.innerHTML = items.map((p) => `<article><div class="photo" style="--c1:${p.c1};--c2:${p.c2}"></div><h3>${p.name}</h3></article>`);"""
    text, notes = fixed("app.js", js)
    assert '<div class="photo"><img src="${p.image}" alt="${p.name}"></div><h3>' in text and len(notes) == 1
    assert fixed("app.js", text) == (text, [])
    for same in (js.replace("image:", "size:"), js + "card.style.background = item.image;", js + "items.forEach(({ name, image }) => add(image));"):
        assert fixed("app.js", same) == (same, [])


def test_look_describes_a_picture_and_falls_back_to_a_model_that_sees(monkeypatch):
    sent = []

    def handler(req):
        if req.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": []})
        body = json.loads(req.content)
        sent.append(body)
        if body["model"] == "blind":
            return httpx.Response(400, text="this model can't read images")
        return httpx.Response(200, text="data: " + json.dumps({"choices": [{"delta": {"content": "Kind: dashboard"}}]}) + "\n\n")

    monkeypatch.setattr(
        providers.httpx, "AsyncClient",
        lambda **kw: REAL_CLIENT(transport=httpx.MockTransport(handler), **kw))
    monkeypatch.setenv("MODEL_BASE_URL", "http://model/v1")
    monkeypatch.setenv("MODEL_NAME", "sees")
    picture = "data:image/jpeg;base64,/9j/4AAQ"
    with TestClient(app) as client:
        ask = lambda **more: client.post("/api/look", json={"request": "Like this", "pictures": [picture], **more})  # noqa: E731
        assert ask(model="blind", colours="#fff").json() == {"text": "Kind: dashboard", "model": "sees"}
        assert ask(pictures=["https://x.org/a.png"]).status_code == 400
        assert ask(pictures=["data:image/svg+xml;base64,AAAA"]).status_code == 400
        assert ask(pictures=[picture] * 3).status_code == 422
    parts = sent[-1]["messages"][1]["content"]
    assert parts[1] == {"type": "image_url", "image_url": {"url": picture}} and "#fff" in parts[0]["text"]


def test_a_dashboard_gets_its_own_guide():
    guide, base = plan("Build a stock dashboard for a batik shop", [])
    assert base and "Canal Bikes" in guide and "Harbour Clay" not in guide
    guide, _ = plan("Build a page for my shop\n\nThe user attached a picture of a design. Kind: website", [])
    assert "Harbour Clay" in guide
    assert plan("Build a dashboard in React", []) == ("", False)


def test_a_missing_dollar_function_is_added():
    text, notes = fixed("app.js", '$("total").textContent = 5;')
    assert text.startswith("const $ = (name) => document.getElementById(name);") and notes == ["added the missing $ function"]
    assert "querySelector(name)" in fixed("app.js", '$("#total").textContent = 5;')[0]
    assert fixed("app.js", text) == (text, [])
