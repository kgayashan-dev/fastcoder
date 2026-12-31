"""Repair Python mistakes that need no model: forgotten imports and test set-up.

A small model often uses a name and forgets its import, or writes tests that would
touch the real database. Both can be found by reading the code, without running it.
"""

import ast
import builtins
import re

MODULES = {"os", "sys", "re", "json", "math", "random", "time", "csv", "tempfile", "shutil", "sqlite3", "pytest", "uuid",
           "logging", "itertools", "functools", "collections"}
FROM = {
    "Path": "pathlib", "datetime": "datetime", "timedelta": "datetime", "date": "datetime", "Decimal": "decimal",
    "Optional": "typing", "List": "typing", "Dict": "typing", "Any": "typing", "Literal": "typing",
    "TestClient": "fastapi.testclient", "FastAPI": "fastapi", "Depends": "fastapi", "HTTPException": "fastapi",
    "FileResponse": "fastapi.responses", "BaseModel": "pydantic", "Field": "pydantic", "Session": "sqlalchemy.orm",
    "sessionmaker": "sqlalchemy.orm", "relationship": "sqlalchemy.orm", "mapped_column": "sqlalchemy.orm",
    "DeclarativeBase": "sqlalchemy.orm", "create_engine": "sqlalchemy", "Integer": "sqlalchemy", "String": "sqlalchemy",
    "Float": "sqlalchemy", "ForeignKey": "sqlalchemy", "DateTime": "sqlalchemy", "func": "sqlalchemy",
}

CONFTEST = '''"""Every test gets its own empty, temporary database."""

import os
import tempfile

os.environ["DATABASE_URL"] = f"sqlite:///{tempfile.mkdtemp()}/test.db"

import pytest

from MODULE import Base, engine


@pytest.fixture(autouse=True)
def empty_database():
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
'''


def parse(text):
    try:
        return ast.parse(text)
    except (SyntaxError, ValueError):
        return None


def exports(tree):
    """Names that another file can import from this one."""
    names = set()
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            names.update(part.id for target in targets for part in ast.walk(target) if isinstance(part, ast.Name))
    return names


def unknown_names(tree):
    """Names that are used, but that nothing in the file defines. Scopes are ignored, so
    a doubtful name counts as known."""
    used, known = [], set(dir(builtins)) | {"__file__", "__name__", "__doc__"}
    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            if isinstance(node.ctx, ast.Load):
                used.append(node.id)
            else:
                known.add(node.id)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            known.add(node.name)
        elif isinstance(node, ast.arg):
            known.add(node.arg)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            if any(alias.name == "*" for alias in node.names):
                return []
            known.update((alias.asname or alias.name).split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ExceptHandler) and node.name:
            known.add(node.name)
        elif isinstance(node, (ast.MatchAs, ast.MatchStar)) and node.name:
            known.add(node.name)
    return [name for name in dict.fromkeys(used) if name not in known]


def module_of(name):
    return name.removesuffix(".py").replace("/", ".")


def place_for_import(text, tree):
    """The line number below the docstring and the first imports from __future__."""
    line = 0
    for node in tree.body:
        is_docstring = isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)
        if is_docstring or (isinstance(node, ast.ImportFrom) and node.module == "__future__"):
            line = node.end_lineno
        else:
            break
    return line


def add_imports(name, text, others):
    """others: file name -> names that it exports. Returns (text, imports that were added)."""
    tree = parse(text)
    if tree is None:
        return text, []
    folder = name.rpartition("/")[0]
    plain, local = [], []
    for missing in unknown_names(tree):
        homes = [other for other, names in others.items() if missing in names and other != name and other.rpartition("/")[0] in ("", folder)]
        if len(homes) == 1:
            local.append(f"from {module_of(homes[0])} import {missing}")
        elif missing in MODULES:
            plain.append(f"import {missing}")
        elif not homes and missing in FROM:
            plain.append(f"from {FROM[missing]} import {missing}")
    if not plain and not local:
        return text, []
    lines = text.split("\n")
    first = place_for_import(text, tree)
    imports = []
    for node in tree.body:  # only those at the top, above the first function or class
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            break
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            imports.append(node)
    # Imports from the project go last, because a test may set up its environment before them.
    last = max([node.end_lineno for node in imports], default=first)
    lines[last:last] = local
    lines[first:first] = plain
    return "\n".join(lines), plain + local


def fix_json_bodies(text):
    """"body: NewRoom = Depends()" makes FastAPI read the fields from the address, not from the JSON body."""
    tree = parse(text)
    if tree is None or "Depends()" not in text:
        return text, []
    models = {node.name for node in tree.body if isinstance(node, ast.ClassDef)
              and any(isinstance(base, ast.Name) and base.id == "BaseModel" for base in node.bases)}
    notes = []
    for model in sorted(models):
        # A route that only reads may really want its filters from the address.
        pattern = re.compile(rf"(@\w+\.(?:post|put|patch)\((?:(?!\n@|\ndef |\nasync def ).)*\n(?:async )?def \w+\([^)]*?\b\w+: {model}) = Depends\(\)", re.S)
        text, count = pattern.subn(r"\1", text)
        if count:
            notes.append(f"{model} is read from the JSON body")
    return text, notes


def repair_python(written, files):
    """written: complete files that this reply made. files: every file as it is now.
    Yields (name, content, notes), like repair() for web pages."""
    trees = {name: parse(text) for name, text in files.items() if name.endswith(".py")}
    others = {name: exports(tree) for name, tree in trees.items() if tree}
    is_test = re.compile(r"(^|/)(test_[^/]*|[^/]*_test)\.py$")
    if any(is_test.search(name) for name in written) and not any(name.endswith("conftest.py") for name in files):
        database = [name for name, names in others.items()
                    if {"Base", "engine"} <= names and "/" not in name and not is_test.search(name) and "DATABASE_URL" in files[name]]
        if len(database) == 1:
            yield "conftest.py", CONFTEST.replace("MODULE", module_of(database[0])), ["added a temporary database for the tests"]
    for name, text in written.items():
        if name.endswith(".py"):
            fixed, added = add_imports(name, text, {other: names for other, names in others.items() if not is_test.search(other)})
            fixed, bodies = fix_json_bodies(fixed)
            if added or bodies:
                yield name, fixed, [*([f"added {', '.join(added)}"] if added else []), *bodies]
