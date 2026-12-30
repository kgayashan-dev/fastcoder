"""Web server: serves the interface and streams model output to it."""

import asyncio
import io
import json
import os
import time
import zipfile
from contextlib import asynccontextmanager
from pathlib import Path, PurePosixPath

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.middleware.trustedhost import TrustedHostMiddleware
from typing import Literal

from .design import BASE_CSS, BASE_NAME, has_page, plan, repair
from .providers import DemoProvider, ModelError, choose_provider
from .review import find_missing
from .splitter import StreamSplitter

REVIEW_SECONDS = 60
MAX_CONTEXT_CHARS = int(os.getenv("MAX_CONTEXT_CHARS", "60000"))

SYSTEM_PROMPT = """You are a code generator. Reply with one or two sentences of \
explanation and put all code in fenced blocks. Start each block with the language \
and the file name, like this:

```python app.py
print("hello")
```

Write complete, runnable files. When you change an existing file, write the whole \
file again under the same name, and leave the lines that don't need to change \
exactly as they are. Don't repeat files that you don't change. Never write a second \
version of a file under a new name."""


class Message(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class CodeFile(BaseModel):
    name: str
    content: str


class GenerateRequest(BaseModel):
    messages: list[Message] = Field(min_length=1)
    files: list[CodeFile] = []
    model: str | None = None  # None means the default model
    design: bool = True       # add design help to web page requests
    polish: bool = False      # the "Improve design" button: keep to base.css


class WarmRequest(BaseModel):
    model: str


class ReviewRequest(BaseModel):
    request: str
    inventory: list[str]
    model: str | None = None


class ZipRequest(BaseModel):
    files: list[CodeFile] = Field(min_length=1)


def build_messages(request, design=""):
    """System prompt, recent history, then the newest request with the current
    files beside it. The oldest messages are dropped first."""
    *history, latest = [message.model_dump() for message in request.messages]
    content = latest["content"]
    # The design prompt already describes base.css, so don't send it.
    marker = BASE_CSS.partition("\n")[0]
    files = [f for f in request.files if not (design and f.name == BASE_NAME and f.content.startswith(marker))]
    if files:
        blocks = "\n\n".join(f"````text {f.name}\n{f.content}\n````" for f in files)
        names = ", ".join(f.name for f in files)
        content = f"Current files ({names}):\n\n{blocks}\n\nRequest: {content}"
    room = MAX_CONTEXT_CHARS - len(content)
    if room < 0:
        raise ModelError(
            f"The files and request are too long ({len(content):,} characters; the limit is "
            f"{MAX_CONTEXT_CHARS:,}). Close a file you don't need, or raise MAX_CONTEXT_CHARS "
            "if your model has a large context."
        )
    kept = []
    for message in reversed(history):
        room -= len(message["content"])
        if room < 0:
            break
        kept.insert(0, message)
    return [{"role": "system", "content": SYSTEM_PROMPT + design}, *kept, {"role": "user", "content": content}]


async def generate_events(provider, request):
    splitter = StreamSplitter(file.name for file in request.files)
    started = time.perf_counter()
    first = None
    pieces = 0
    written, name = {}, None  # the finished text of each file, for the repairs
    longest = {}              # the longest text that this reply gave each file
    design, add_base, thinking = "", False, False
    end = {"finish": "interrupted", "tokens": None}
    try:
        files = [file.model_dump() for file in request.files]
        if request.design and not isinstance(provider, DemoProvider):
            design, add_base = plan(request.messages[-1].content, files)
        messages = build_messages(request, design)
        if add_base:
            yield {"type": "file_start", "lang": "css", "name": BASE_NAME}
            yield {"type": "code", "text": BASE_CSS}
            yield {"type": "file_end"}
        async for item in provider.stream(messages, files, request.model):
            if "finish" in item:
                end = item
                continue
            first = first or time.perf_counter()
            pieces += 1
            if "thinking" in item:
                if not thinking:
                    yield {"type": "thinking"}
                thinking = True
                continue
            for event in splitter.feed(item["text"]):
                if event["type"] == "file_start":
                    name = event["name"]
                    longest[name] = max(longest.get(name, ""), written.get(name, ""), key=len)
                    written[name] = ""
                elif event["type"] == "code":
                    written[name] += event["text"]
                yield event
    except ModelError as error:
        for event in splitter.finish():
            yield event
        yield {"type": "error", "message": str(error)}
        return
    cut_off = None
    for event in splitter.finish():
        if event["type"] == "code":
            written[name] += event["text"]
        elif event.get("incomplete"):
            cut_off = name
        yield event
    # Models sometimes write a file and then show a few of its lines again as an
    # example. Keep the whole file, not the example.
    for file_name, text in longest.items():
        if len(written[file_name]) < 0.45 * len(text):
            written[file_name] = text
            cut_off = None if cut_off == file_name else cut_off
            yield {"type": "file_fix", "name": file_name, "content": text, "notes": ["kept the whole file, not a later excerpt"]}
    now = time.perf_counter()
    tokens = end["tokens"] or pieces
    if design:
        written.pop(cut_off, None)
        old = {file["name"]: file["content"] for file in files}
        if add_base:
            old[BASE_NAME] = BASE_CSS
        for fixed_name, content, notes in repair(written, old, request.polish or not has_page(files)):
            yield {"type": "file_fix", "name": fixed_name, "content": content, "notes": notes}
    yield {
        "type": "done",
        "finish": end["finish"],
        "tokens": tokens,
        "seconds": round(now - started, 2),
        "first_token_seconds": round((first or now) - started, 3),
        "tokens_per_second": round(tokens / max(now - (first or now), 1e-3), 1) if first else 0,
    }


@asynccontextmanager
async def lifespan(app):
    app.state.provider = await choose_provider()
    print(f"Model: {app.state.provider.model} ({app.state.provider.name})")
    yield


app = FastAPI(lifespan=lifespan)
# Other websites must not be able to reach this server through the browser.
app.add_middleware(
    TrustedHostMiddleware,
    allowed_hosts=os.getenv("ALLOWED_HOSTS", "localhost,127.0.0.1,testserver").split(","),
)


@app.get("/api/status")
async def status(request: Request):
    provider = request.app.state.provider
    return {
        "provider": provider.name,
        "model": provider.model,
        "models": await provider.models(),
    }


@app.post("/api/warm")
async def warm(body: WarmRequest, request: Request):
    try:
        await request.app.state.provider.warm(body.model)
    except ModelError as error:
        raise HTTPException(502, str(error)) from error
    return {"ready": True}


@app.post("/api/review")
async def review(body: ReviewRequest, request: Request):
    provider = request.app.state.provider
    try:
        search = find_missing(provider, body.model, body.request, body.inventory)
        return {"missing": await asyncio.wait_for(search, REVIEW_SECONDS)}
    except asyncio.TimeoutError:
        return {"missing": []}  # the page works, so don't keep the user waiting
    except ModelError as error:
        raise HTTPException(502, str(error)) from error


@app.post("/api/zip")
async def zip_files(body: ZipRequest):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for file in body.files:
            # The model chose these names, so keep them inside the unpacked folder.
            parts = [p for p in PurePosixPath(file.name.replace("\\", "/")).parts if p not in ("/", "..")]
            archive.writestr("/".join(parts) or "file.txt", file.content)
    return Response(buffer.getvalue(), media_type="application/zip")


@app.post("/api/generate")
async def generate(body: GenerateRequest, request: Request):
    async def lines():
        async for event in generate_events(request.app.state.provider, body):
            yield json.dumps(event) + "\n"

    return StreamingResponse(
        lines(), media_type="application/x-ndjson", headers={"X-Accel-Buffering": "no"}
    )


app.mount("/", StaticFiles(directory=Path(__file__).parent.parent / "web", html=True))
