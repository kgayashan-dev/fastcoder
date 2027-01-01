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
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.middleware.trustedhost import TrustedHostMiddleware
from typing import Literal
from urllib.parse import urlparse

from .commands import router as commands_router
from .commands import run_prompt
from .design import BASE_CSS, BASE_NAME, has_page, is_static_site, needs_backend, plan, repair
from .edits import ReplyFiles
from .guides import guides_for
from .intent import SECONDS as INTENT_SECONDS
from .intent import guess, intent_of, quick
from .planner import make_plan
from .projects import router as projects_router
from .providers import DemoProvider, ModelError, choose_provider
from .look import MAX_PICTURES, describe, is_picture
from .python_repair import repair_python
from .review import find_missing
from .splitter import StreamSplitter

REVIEW_SECONDS = 60
LOOK_SECONDS = 280  # the model may have to load first
MAX_CONTEXT_CHARS = int(os.getenv("MAX_CONTEXT_CHARS", "60000"))

SYSTEM_PROMPT = """You are a code generator. Reply with one or two sentences of \
explanation and put all code in fenced blocks. Start each block with the language \
and the file name, like this:

```python app.py
print("hello")
```

Write complete, runnable files. Comments say what the code does, never what you are thinking \
or what is missing. Don't repeat files that you don't change. Never write a \
second version of a file under a new name."""

EDIT_PROMPT = """

The project already has files. To change one, don't write it again. Send an edit block with \
only the lines that change:

```edit app.py
<<<<<<< FIND
print("hello")
=======
print("hello, world")
>>>>>>> REPLACE
```

Rules for edit blocks:
- Copy the FIND lines exactly from the current file, with enough lines to find one place only.
- REPLACE holds the new lines. To add lines, repeat the FIND line there and add the new ones.
- Put several FIND and REPLACE pairs in one block to change several places.
- Change every file that the request needs. A new button in the HTML also needs its code.
Write a file as a whole only if it is new, or if most of it changes."""

CHAT_PROMPT = """You are Fastcoder, a helpful assistant and software engineer. Answer the \
question directly, in the language that the user writes in. Use short paragraphs, and Markdown \
where it helps. Put code in fenced blocks with the language. If you are not sure, say so."""

# Small models follow what they read last.
EDIT_REMINDER = """Don't write these files again. Answer with one ```edit block for each file that \
changes, with <<<<<<< FIND, =======, and >>>>>>> REPLACE. Close each block with ``` before the next. \
Write a new file as a whole."""
RUN_REMINDER = " If the request needs only a command, answer with only a ```run block."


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
    mode: Literal["agent", "chat"] = "agent"  # chat only answers, and writes no files
    think: bool = False       # let the model reason first: slower, better for hard problems
    polish: bool = False      # the "Improve design" button: keep to base.css
    about: str | None = None  # the part of the last message that says what to make now
    remind: bool = True       # end with a reminder to answer with edit blocks


class WarmRequest(BaseModel):
    model: str


class ReviewRequest(BaseModel):
    request: str
    inventory: list[str]
    model: str | None = None


class LookRequest(BaseModel):
    request: str
    pictures: list[str] = Field(min_length=1, max_length=MAX_PICTURES)
    colours: str = Field("", max_length=1000)
    model: str | None = None


class IntentRequest(BaseModel):
    text: str
    has_files: bool = False
    model: str | None = None


class PlanRequest(BaseModel):
    request: str = Field(min_length=1)
    names: list[str] = []
    model: str | None = None


class ZipRequest(BaseModel):
    files: list[CodeFile] = Field(min_length=1)


def build_messages(request, design="", commands=""):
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
        if request.mode == "agent" and request.remind:
            content += f"\n\n{EDIT_REMINDER}{RUN_REMINDER if commands else ''}"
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
    system = CHAT_PROMPT if request.mode == "chat" else SYSTEM_PROMPT + (EDIT_PROMPT if files else "") + commands + design
    return [{"role": "system", "content": system}, *kept, {"role": "user", "content": content}]


async def generate_events(provider, request):
    splitter = StreamSplitter((file.name for file in request.files), request.about or request.messages[-1].content)
    started = time.perf_counter()
    first = None
    pieces = 0
    reply = ReplyFiles({file.name: file.content for file in request.files})
    design, add_base, thinking = "", False, False
    end = {"finish": "interrupted", "tokens": None}
    try:
        files = [file.model_dump() for file in request.files]
        if request.mode == "agent" and request.design and not isinstance(provider, DemoProvider):
            design, add_base = plan(request.about or request.messages[-1].content, files)
        # A page of only HTML, CSS and JavaScript is tested in the browser instead.
        commands = "" if design and is_static_site(files) and not needs_backend(request.messages[-1].content) else run_prompt()
        if commands and request.mode == "agent":
            commands += guides_for(request.messages[-1].content, files)
        messages = build_messages(request, design, commands)
        if add_base:
            yield {"type": "file_start", "lang": "css", "name": BASE_NAME}
            yield {"type": "code", "text": BASE_CSS}
            yield {"type": "file_end"}
        async for item in provider.stream(messages, files, request.model, request.think):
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
            if request.mode == "chat":
                yield {"type": "chat", "text": item["text"]}
                continue
            for event in splitter.feed(item["text"]):
                yield event
                for extra in reply.watch(event):
                    yield extra
    except ModelError as error:
        for event in splitter.finish():
            yield event
            for extra in reply.watch(event):
                yield extra
        yield {"type": "error", "message": str(error)}
        return
    for event in splitter.finish():
        yield event
        for extra in reply.watch(event):
            yield extra
    now = time.perf_counter()
    tokens = end["tokens"] or pieces
    if design:
        old = {file["name"]: file["content"] for file in files}
        if add_base:
            old[BASE_NAME] = BASE_CSS
        for fixed_name, content, notes in repair(reply.written, old, request.polish or not has_page(files)):
            yield {"type": "file_fix", "name": fixed_name, "content": content, "notes": notes}
    if request.mode == "agent":
        for fixed_name, content, notes in repair_python(dict(reply.written), dict(reply.now)):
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


class SamePageOnly:
    """Refuse changes that another website, or a generated page, tries to make through the browser."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope["method"] not in ("GET", "HEAD", "OPTIONS"):
            headers = dict(scope["headers"])
            origin = headers.get(b"origin", b"").decode()
            if origin and urlparse(origin).netloc != headers.get(b"host", b"").decode():
                await JSONResponse({"detail": "Requests from other pages are not allowed."}, 403)(scope, receive, send)
                return
        await self.app(scope, receive, send)


app = FastAPI(lifespan=lifespan)
app.add_middleware(SamePageOnly)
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
        "local": provider.local,
        "models": await provider.models(),
    }


@app.get("/api/loaded")
async def loaded(request: Request):
    """Lets the page explain a long wait."""
    return {"loaded": await request.app.state.provider.loaded()}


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
        return {"missing": await asyncio.wait_for(search, REVIEW_SECONDS), "finished": True}
    except asyncio.TimeoutError:
        return {"missing": [], "finished": False}
    except ModelError as error:
        raise HTTPException(502, str(error)) from error


@app.post("/api/look")
async def look(body: LookRequest, request: Request):
    """Describe the design in the attached pictures."""
    provider = request.app.state.provider
    if isinstance(provider, DemoProvider):
        raise HTTPException(400, "Connect a model first. The demo can't look at pictures.")
    if not all(is_picture(picture) for picture in body.pictures):
        raise HTTPException(400, "Use PNG, JPEG or WebP pictures of up to 3 MB.")
    # A coding model often can't see. The default model may.
    problem = None
    for model in dict.fromkeys([body.model or provider.model, provider.model]):
        try:
            work = describe(provider, model, body.request, body.pictures, body.colours)
            text = await asyncio.wait_for(work, LOOK_SECONDS)
            if text:
                return {"text": text, "model": model}
        except asyncio.TimeoutError as error:
            raise HTTPException(504, "Looking at the picture took too long. Close other programs that use the model, then try again.") from error
        except ModelError as error:
            problem = error
    detail = f" {problem}" if problem else ""
    raise HTTPException(502, f"The model couldn't look at the picture. Choose a model that can see, such as qwen3.5:9b or gemma3:4b.{detail}")


@app.post("/api/intent")
async def intent(body: IntentRequest, request: Request):
    """What a message wants: talk, question, new or work."""
    provider = request.app.state.provider
    if isinstance(provider, DemoProvider):
        return {"kind": quick(body.text, body.has_files) or guess(body.text)}
    try:
        return {"kind": await asyncio.wait_for(intent_of(provider, body.model, body.text, body.has_files), INTENT_SECONDS)}
    except (asyncio.TimeoutError, ModelError):
        return {"kind": guess(body.text)}


@app.post("/api/plan")
async def plan_steps(body: PlanRequest, request: Request):
    provider = request.app.state.provider
    if isinstance(provider, DemoProvider):
        raise HTTPException(400, "Plans need a real model. Connect Ollama first.")
    try:
        steps = await make_plan(provider, body.model, body.request, body.names)
    except TimeoutError as error:
        raise HTTPException(504, "The model took too long to write a plan. Try again with a shorter request.") from error
    except ModelError as error:
        raise HTTPException(502, str(error)) from error
    if not steps:
        raise HTTPException(502, "The model didn't answer with a list of steps. Try again, or describe the goal in more detail.")
    return {"steps": steps}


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


app.include_router(projects_router)
app.include_router(commands_router)


class FreshFiles(StaticFiles):
    """The browser asks each time if a file has changed, so an update never mixes old and new files."""

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/", FreshFiles(directory=Path(__file__).parent.parent / "web", html=True))
