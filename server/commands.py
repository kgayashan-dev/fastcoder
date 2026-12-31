"""Run a command that the user approved, in the project folder, and stream its output.

The approval itself is a click in the interface. This file limits what can go wrong after it:
- Only this app's own page, on this computer, can start a command (see check_caller).
- On macOS the command runs in a sandbox. It can write only to the project, temporary
  folders and package caches, and it can't read SSH or cloud keys. That stops accidents.
  It is not a wall against hostile code, so the user still reads each command first.
- Keys and tokens from Fastcoder's own environment are not passed on.
- When the page closes or the user stops it, the command and everything it started ends.
"""

import asyncio
import codecs
import json
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlparse

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .projects import folder_of

WINDOWS = os.name == "nt"
SANDBOX = "/usr/bin/sandbox-exec"
TICK = 0.15           # seconds between looks at the output
MOST_WAITING = 40_000  # characters kept between two looks; a flood is cut
SETTLE = 2            # a program that still runs this long after it named its address is a server
TOOLS = ("node", "npm", "dotnet", "git", "docker", "php", "java", "go", "cargo", "ruby")
PYTHON = re.compile(r"\b(python3?|pip3?|pytest|uvicorn|gunicorn|flask|django-admin)\b")
SECRET = re.compile(r"KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL", re.I)
ADDRESS = re.compile(r"(https?)://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})")
PORT = re.compile(r"\bport:?\s+(\d{4,5})\b", re.I)

# Package tools keep these in the home folder.
CACHES = (".npm", ".cache", ".yarn", ".pnpm-store", ".bun", ".nuget", ".dotnet", ".aspnet", ".templateengine",
          ".local/share", ".cargo", ".rustup", ".gradle", ".m2", "go", "Library/Caches", "Library/pnpm")
PRIVATE = (".ssh", ".aws", ".gnupg", ".azure", ".kube", ".config/gh", ".config/gcloud", ".netrc", ".git-credentials")

router = APIRouter(prefix="/api/projects")


class Command(BaseModel):
    command: str = Field(min_length=1, max_length=4000)


def computer():
    """One line about this computer, for the model."""
    system = {"Darwin": "macOS", "Windows": "Windows"}.get(platform.system(), "Linux")
    tools = ", ".join(["python", *(tool for tool in TOOLS if shutil.which(tool))])
    return f"The computer runs {system} and has: {tools}."


def run_prompt():
    """What the model needs to know to suggest commands."""
    shell = "cmd" if WINDOWS else "bash"
    return f"""

You can run commands. Write each step in its own run block:

```run
python -m pytest
```

The user approves the command, it runs in the project folder (with {shell}), and you get \
the output. Rules for run blocks:
- Your files are saved before a command runs. Never create or change files with a command such as echo.
- After you write or change a program, run it or its tests, to prove that it works. Install \
missing packages in a block before that.
- Commands get no keyboard input, so pass values as arguments.
- A server must print its address. Don't use port 5000 or 8000, because they are taken.
- {computer()} Never use sudo.
- Never say what a command printed before you get its output."""


def check_caller(request):
    """Only this app's page may start commands, and only on the computer that runs it."""
    if os.getenv("RUN_COMMANDS") == "0":
        raise HTTPException(403, "Commands are turned off with RUN_COMMANDS=0.")
    if request.client is None or request.client.host not in ("127.0.0.1", "::1"):
        raise HTTPException(403, "Commands can be run only on the computer that Fastcoder runs on.")
    if urlparse(request.headers.get("origin", "")).netloc != request.headers.get("host"):
        raise HTTPException(403, "Only the Fastcoder page can run commands.")


def sandbox(folder):
    """The start of a macOS command line that limits what the rest can do, or nothing."""
    if platform.system() != "Darwin" or not os.path.exists(SANDBOX):
        return []
    home = Path.home().resolve()
    writable = [folder.resolve(), "/private/tmp", "/private/var/folders", "/dev", *(home / name for name in CACHES)]
    private = [home / name for name in PRIVATE]
    values = {**{f"W{i}": path for i, path in enumerate(writable)}, **{f"P{i}": path for i, path in enumerate(private)}}

    def rules(letter):
        return " ".join(f'(subpath (param "{name}"))' for name in values if name[0] == letter)

    profile = (f"(version 1)(allow default)(deny file-write*)(allow file-write* {rules('W')})"
               f"(deny file-read* file-write* {rules('P')})")
    settings = [part for name, path in values.items() for part in ("-D", f"{name}={path}")]
    return [SANDBOX, *settings, "-p", profile]


def environment(folder):
    """The user's own environment, without secrets and without Fastcoder's Python."""
    env = {name: value for name, value in os.environ.items() if not SECRET.search(name)}
    env.pop("VIRTUAL_ENV", None)
    paths = env.get("PATH", "").split(os.pathsep)
    if sys.prefix != sys.base_prefix:
        paths = [path for path in paths if not Path(path).is_relative_to(sys.prefix)]
    own = next((folder / name for name in (".venv", "venv") if (folder / name).is_dir()), folder / ".venv")
    paths.insert(0, str(own / ("Scripts" if WINDOWS else "bin")))
    env.update(PATH=os.pathsep.join(paths), CI="1", NO_COLOR="1", PYTHONUNBUFFERED="1", PYTHONUTF8="1",
               npm_config_yes="true", npm_config_fund="false", npm_config_update_notifier="false",
               DOTNET_NOLOGO="1", DOTNET_CLI_TELEMETRY_OPTOUT="1")
    return env


def command_line(command, folder):
    """Python gets its own environment in the project, so packages don't mix and "python" exists."""
    lines = command.strip().splitlines()
    if PYTHON.search(command) and not any((folder / name).is_dir() for name in (".venv", "venv")):
        lines[:0] = ["echo Making a Python environment in .venv", f'"{sys.executable}" -m venv .venv']
    if WINDOWS:
        return ["cmd", "/d", "/s", "/c", " && ".join(lines)]
    return [*sandbox(folder), shutil.which("bash") or "/bin/sh", "-e", "-c", "\n".join(lines)]


def end(process):
    """End the command and everything that it started."""
    if WINDOWS:
        if process.returncode is None:
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(process.pid)], capture_output=True)
        return
    for number in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(process.pid, number)
        except (ProcessLookupError, PermissionError):
            return
        if number == signal.SIGTERM:
            time.sleep(0.2)


def address_in(text):
    match = ADDRESS.search(text)
    if match:
        return f"{match[1]}://localhost:{match[2]}"
    match = PORT.search(text)
    return f"http://localhost:{match[1]}" if match else None


async def run_events(command, folder, gone):
    """Yield output, then "serving" if it turns out to be a server, then "exit".
    gone() tells whether the page that asked for this has closed."""
    started = time.monotonic()
    try:
        process = await asyncio.create_subprocess_exec(
            *command_line(command, folder), cwd=folder, env=environment(folder), stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=not WINDOWS)
    except (OSError, NotImplementedError) as error:
        yield {"type": "output", "text": f"The command could not start: {error}"}
        yield {"type": "exit", "code": 127, "seconds": 0}
        return
    waiting = ""
    decoder = codecs.getincrementaldecoder("utf-8")("replace")

    async def collect():
        nonlocal waiting
        while chunk := await process.stdout.read(8192):
            waiting += decoder.decode(chunk)
            if len(waiting) > MOST_WAITING:
                waiting = "[some output left out]\n" + waiting[-MOST_WAITING // 2:]

    reader = asyncio.create_task(collect())
    seen, address, named, ended, serving = "", None, 0, None, False
    try:
        while True:
            await asyncio.sleep(TICK)
            now = time.monotonic()
            if process.returncode is not None:
                ended = ended or now
            # A program it left behind can hold the output open, so don't wait for it.
            last = ended and (reader.done() or now - ended > 1)
            text, waiting = waiting, ""
            if text:
                yield {"type": "output", "text": text}
                if not address:
                    seen = (seen + text)[-2000:]
                    address, named = address_in(seen), now
            if last:
                break
            if address and not serving and not ended and now - named > SETTLE:
                serving = True
                yield {"type": "serving", "url": address}
            if await gone():
                return
        yield {"type": "exit", "code": process.returncode, "seconds": round(time.monotonic() - started, 1)}
    finally:
        reader.cancel()
        end(process)


@router.post("/{project}/run")
async def run_command(project: str, body: Command, request: Request):
    check_caller(request)
    folder = folder_of(project)

    async def lines():
        async for event in run_events(body.command, folder, request.is_disconnected):
            yield json.dumps(event) + "\n"

    return StreamingResponse(lines(), media_type="application/x-ndjson", headers={"X-Accel-Buffering": "no"})
