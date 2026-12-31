"""Projects are ordinary folders, so any editor and any browser sees the same work.

Each project is a folder in ~/FastcoderProjects (or PROJECTS_DIR). Its chat is kept in
.fastcoder/chat.json inside it. File names come from a model, so every path is checked
to stay inside the project.
"""

import json
import os
import re
import time
from pathlib import Path

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

ROOT = Path(os.getenv("PROJECTS_DIR", "~/FastcoderProjects")).expanduser()
SKIP = {"node_modules", "__pycache__", "venv", "bin", "obj", "dist", "build", "target", "coverage", "TestResults"}
LOCKS = {"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "uv.lock", "Cargo.lock", "composer.lock"}
MAX_FILE = 200_000
MAX_FILES = 80
CHAT = ".fastcoder/chat.json"

router = APIRouter(prefix="/api/projects")


class ProjectFile(BaseModel):
    name: str
    content: str


class NewProject(BaseModel):
    name: str


class Changes(BaseModel):
    files: list[ProjectFile] = []
    deleted: list[str] = []
    chat: list[dict] | None = None


def folder_of(project, must_exist=True):
    if not re.fullmatch(r"\w[\w .()-]{0,79}", project) or project.endswith((".", " ")):
        raise HTTPException(400, "Use letters, digits, spaces, dots and dashes in a project name.")
    folder = ROOT / project
    if must_exist and not folder.is_dir():
        raise HTTPException(404, f"There is no project folder called {project}.")
    return folder


def path_in(folder, name):
    parts = [part for part in name.replace("\\", "/").split("/") if part not in ("", ".")]
    path = folder.joinpath(*parts) if parts else folder
    hidden = any(part.startswith(".") and part not in (".gitignore", ".env.example") for part in parts)
    if not parts or ".." in parts or hidden or not path.resolve().is_relative_to(folder.resolve()):
        raise HTTPException(400, f"{name} is not a file name that can be used in a project.")
    return path


def write(path, text):
    """Replace the file in one step, so a crash can't leave half of it."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.saving")
    temporary.write_bytes(text.encode("utf-8"))
    temporary.replace(path)


def read_files(folder):
    """Return (text files, names of files that were left out)."""
    files, left_out = [], []
    for base, folders, names in os.walk(folder):
        folders[:] = sorted(f for f in folders if not f.startswith(".") and f not in SKIP)
        for file_name in sorted(names):
            path = Path(base) / file_name
            if file_name.startswith(".") or file_name in LOCKS or path.is_symlink():
                continue
            name = path.relative_to(folder).as_posix()
            if len(files) >= MAX_FILES or path.stat().st_size > MAX_FILE:
                left_out.append(name)
                continue
            try:
                files.append({"name": name, "content": path.read_bytes().decode("utf-8")})
            except (UnicodeDecodeError, OSError):
                left_out.append(name)
    return files, left_out


def last_used(folder):
    """Seconds since 1970. The chat is saved after every message."""
    chat = folder / CHAT
    return (chat if chat.exists() else folder).stat().st_mtime


@router.get("")
def list_projects():
    folders = [f for f in ROOT.iterdir() if f.is_dir() and not f.name.startswith(".")] if ROOT.is_dir() else []
    projects = [{"name": f.name, "modified": last_used(f)} for f in folders]
    projects.sort(key=lambda project: project["modified"], reverse=True)
    return {"root": str(ROOT), "projects": projects}


@router.post("")
def create_project(body: NewProject):
    """Make a folder. If the name is taken, add a number."""
    name = body.name.strip()
    folder_of(name, must_exist=False)
    ROOT.mkdir(parents=True, exist_ok=True)
    for number in range(1, 1000):
        candidate = name if number == 1 else f"{name} {number}"
        try:
            (ROOT / candidate).mkdir()
        except FileExistsError:
            continue
        return {"name": candidate}
    raise HTTPException(409, "Too many projects have this name.")


@router.get("/{project}")
def read_project(project: str):
    folder = folder_of(project)
    files, left_out = read_files(folder)
    try:
        chat = json.loads((folder / CHAT).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        chat = []
    return {"name": project, "path": str(folder), "files": files, "left_out": left_out, "chat": chat}


@router.put("/{project}")
def save_project(project: str, changes: Changes):
    folder = folder_of(project)
    paths = [(path_in(folder, file.name), file.content) for file in changes.files]
    gone = [path_in(folder, name) for name in changes.deleted]
    for path, content in paths:
        write(path, content)
    for path in gone:
        path.unlink(missing_ok=True)
    if changes.chat is not None:
        write(folder / CHAT, json.dumps(changes.chat, ensure_ascii=False))
    return {"saved": len(paths)}


@router.patch("/{project}")
def rename_project(project: str, body: NewProject):
    folder = folder_of(project)
    name = body.name.strip()
    target = folder_of(name, must_exist=False)
    if target.exists() and not target.samefile(folder):
        raise HTTPException(409, f"There is already a project called {name}.")
    folder.rename(target)
    return {"name": name}


@router.delete("/{project}")
def remove_project(project: str):
    """Move the folder aside. Nothing is erased, so a mistake can be undone by hand."""
    folder = folder_of(project)
    target = ROOT / ".removed" / f"{project} {time.strftime('%Y-%m-%d %H.%M.%S')}"
    target.parent.mkdir(exist_ok=True)
    folder.rename(target)
    return {"moved_to": str(target)}
