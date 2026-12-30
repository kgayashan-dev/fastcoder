"""Web server: serves the interface and streams model output to it."""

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

from .providers import ModelError, choose_provider
from .splitter import StreamSplitter

MAX_CONTEXT_CHARS = int(os.getenv("MAX_CONTEXT_CHARS", "60000"))

SYSTEM_PROMPT = """You are a code generator. Reply with one or two sentences of \
explanation and put all code in fenced blocks. Start each block with the language \
and the file name, like this:

```python app.py
print("hello")
```

Write complete, runnable files. When you change an existing file, write the whole \
file again under the same name, and leave the lines that don't need to change \
exactly as they are. Don't repeat files that you don't change."""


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


class WarmRequest(BaseModel):
    model: str


class ZipRequest(BaseModel):
    files: list[CodeFile] = Field(min_length=1)


def build_messages(request):
    """System prompt, recent history, then the newest request with the current
    files beside it. The oldest messages are dropped first."""
    *history, latest = [message.model_dump() for message in request.messages]
    content = latest["content"]
    if request.files:
        blocks = "\n\n".join(f"````text {f.name}\n{f.content}\n````" for f in request.files)
        content = f"Current files:\n\n{blocks}\n\nRequest: {content}"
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
    return [{"role": "system", "content": SYSTEM_PROMPT}, *kept, {"role": "user", "content": content}]


async def generate_events(provider, request):
    splitter = StreamSplitter()
    started = time.perf_counter()
    first = None
    pieces = 0
    end = {"finish": "interrupted", "tokens": None}
    try:
        messages = build_messages(request)
        files = [file.model_dump() for file in request.files]
        async for item in provider.stream(messages, files, request.model):
            if "finish" in item:
                end = item
                continue
            first = first or time.perf_counter()
            pieces += 1
            for event in splitter.feed(item["text"]):
                yield event
    except ModelError as error:
        for event in splitter.finish():
            yield event
        yield {"type": "error", "message": str(error)}
        return
    for event in splitter.finish():
        yield event
    now = time.perf_counter()
    tokens = end["tokens"] or pieces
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
