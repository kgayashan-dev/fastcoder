import asyncio
import io
import json
import random
import zipfile

import httpx
import pytest
from fastapi.testclient import TestClient

from server import providers
from server.app import GenerateRequest, app, build_messages, generate_events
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
