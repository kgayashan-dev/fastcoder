"""Short, tested examples for things that small models often get wrong.

A guide is added to the prompt only when the task or the files need it. The tests run the
code in these guides, so an example here is known to work.
"""

import re

FASTAPI = re.compile(r"\bfastapi\b", re.I)
SQLALCHEMY = re.compile(r"\bsqlalchemy\b|\bsqlite\b", re.I)

FASTAPI_GUIDE = '''

Follow this pattern for FastAPI. Change the names to fit the task:

```python main.py
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from database import Room, get_db

app = FastAPI()


class NewRoom(BaseModel):
    name: str = Field(min_length=1)
    price: float = Field(gt=0)


@app.post("/api/rooms", status_code=201)
def add_room(body: NewRoom, db: Session = Depends(get_db)):
    room = Room(name=body.name, price=body.price)
    db.add(room)
    db.commit()
    return room.as_dict()


@app.get("/api/rooms/{room_id}")
def get_room(room_id: int, db: Session = Depends(get_db)):
    room = db.get(Room, room_id)
    if room is None:
        raise HTTPException(404, "This room doesn't exist.")
    return room.as_dict()


@app.get("/")
def home():
    return FileResponse(Path(__file__).parent / "index.html")
```

- `get_db` must be in database.py. If it isn't there, add it. Use what database.py has, and don't write it again.
- Input comes as a JSON body in a pydantic class (`body: NewRoom`, without Depends), never as separate parameters.
- Tests use `client = TestClient(app)` from fastapi.testclient, and `client.post(url, json={...})`.
- Write the route for / only in the step that makes index.html.'''

DATABASE_GUIDE = '''

Follow this pattern for the database and its tests. Change the names to fit the task:

```python database.py
import os

from sqlalchemy import Float, Integer, String, create_engine
from sqlalchemy.orm import DeclarativeBase, mapped_column, sessionmaker

engine = create_engine(os.getenv("DATABASE_URL", "sqlite:///app.db"), connect_args={"check_same_thread": False})
SessionLocal = sessionmaker(bind=engine)


class Base(DeclarativeBase):
    def as_dict(self):
        return {column.name: getattr(self, column.name) for column in self.__table__.columns}


class Room(Base):
    __tablename__ = "rooms"
    id = mapped_column(Integer, primary_key=True)
    name = mapped_column(String, nullable=False)
    price = mapped_column(Float, nullable=False)


Base.metadata.create_all(engine)


def get_db():
    with SessionLocal() as db:
        yield db
```

```python conftest.py
import os
import tempfile

os.environ["DATABASE_URL"] = f"sqlite:///{tempfile.mkdtemp()}/test.db"

import pytest

from database import Base, engine


@pytest.fixture(autouse=True)
def empty_database():
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
```

- Always write conftest.py with the first tests. It gives every test an empty temporary database by \
itself, so tests have no `db` parameter and test files make no engine and no fixture of their own.
- requirements.txt has one package on each line.
- In tests, write an expected total as its calculation: `assert total == 1000 * 10 + 2000 * 3`. Never add it up yourself.
- database.py raises ValueError. Only main.py knows HTTPException, and turns the ValueError into one.
- Turn rows into plain data with as_dict(), never with __dict__ or dict().
- If a name for the date is needed, store it as text: `datetime.now().isoformat()`.'''


PAGE_GUIDE = '''

The page is served by the project's own backend. Put all CSS and JavaScript inside index.html, \
because the backend serves no other files. Follow this pattern, with the routes and the field names \
that the backend really has:

```html index.html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Rooms</title>
  <style>
    :root { --accent: #1f5c4d; --ground: #f4f7f5; --text: #1d2925; --soft: #5b6b65; --line: #d5deda; --warn: #fdf0cd; --bad: #a92d2d; }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--ground); color: var(--text); font: 16px/1.5 system-ui, sans-serif; }
    header { background: var(--accent); color: white; }
    .wrap { max-width: 960px; margin: 0 auto; padding: 24px 20px; }
    .numbers { display: flex; flex-wrap: wrap; gap: 16px 48px; }
    .numbers strong { display: block; font-size: 26px; }
    form, .tools { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; margin-bottom: 24px; }
    label { flex: 1 1 150px; font-size: 14px; color: var(--soft); }
    input, select { display: block; width: 100%; min-height: 42px; padding: 8px 10px; border: 1px solid #a9b5b0; border-radius: 6px; font: inherit; background: white; }
    button { min-height: 42px; padding: 8px 16px; border: 0; border-radius: 6px; background: var(--accent); color: white; font: inherit; cursor: pointer; }
    button.quiet { background: none; color: var(--bad); }
    table { width: 100%; border-collapse: collapse; }
    th, td { padding: 10px; text-align: left; border-bottom: 1px solid var(--line); }
    tr.few { background: var(--warn); }
    td.actions { display: flex; gap: 8px; }
    td.actions input { width: 70px; }
    #message:empty { display: none; }
    #message { padding: 10px 14px; border-radius: 6px; background: #e0efe4; }
    #message.bad { background: #fbe3e1; color: var(--bad); }
    @media (max-width: 640px) {
      thead { display: none; }
      tr { display: block; padding: 10px 0; border-bottom: 1px solid var(--line); }
      td { display: block; border: 0; padding: 3px 10px; }
    }
  </style>
</head>
<body>
  <header><div class="wrap">
    <h1>Rooms</h1>
    <div class="numbers"><div>Income<strong id="income"></strong></div><div>Few beds left<strong id="few"></strong></div></div>
  </div></header>
  <main class="wrap">
    <p id="message" role="status"></p>
    <form id="add">
      <label>Name<input name="name" required></label>
      <label>Price<input name="price" type="number" min="1" required></label>
      <label>Beds<input name="beds" type="number" min="0" required></label>
      <button>Add room</button>
    </form>
    <div class="tools"><label>Search<input type="search" id="search"></label></div>
    <table>
      <thead><tr><th>Name</th><th>Price</th><th>Beds</th><th></th></tr></thead>
      <tbody id="rows"></tbody>
    </table>
  </main>
  <script>
    const $ = (id) => document.getElementById(id);
    const safe = (text) => String(text).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    let rooms = [];

    async function call(path, method = "GET", body) {
      const response = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
      const data = await response.json();
      if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Check the values and try again.");
      return data;
    }

    function draw() {
      const search = $("search").value.toLowerCase();
      const shown = rooms.filter((room) => room.name.toLowerCase().includes(search));
      $("rows").innerHTML = shown.map((room) => `
        <tr class="${room.beds < 3 ? "few" : ""}">
          <td>${safe(room.name)}</td><td>${room.price.toLocaleString()}</td><td>${room.beds}</td>
          <td class="actions">
            <input type="number" min="1" value="1" aria-label="Beds to book">
            <button data-action="book" data-id="${room.id}">Book</button>
            <button class="quiet" data-action="delete" data-id="${room.id}">Delete</button>
          </td>
        </tr>`).join("") || "<tr><td>No rooms found.</td></tr>";
    }

    async function load() {
      const [list, summary] = await Promise.all([call("/api/rooms"), call("/api/summary")]);
      rooms = list;
      $("income").textContent = summary.income.toLocaleString();
      $("few").textContent = rooms.filter((room) => room.beds < 3).length;
      draw();
    }

    async function change(work, done) {
      try {
        await work();
        await load();
        $("message").className = "";
        $("message").textContent = done;
      } catch (error) {
        $("message").className = "bad";
        $("message").textContent = error.message;
      }
    }

    $("rows").addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      const { action, id } = button.dataset;
      const amount = Number(button.closest("tr").querySelector("input").value);
      if (action === "book") change(() => call(`/api/rooms/${id}/book`, "POST", { beds: amount }), "Booked.");
      if (action === "delete") change(() => call(`/api/rooms/${id}`, "DELETE"), "Deleted.");
    });

    $("add").addEventListener("submit", (event) => {
      event.preventDefault();
      const { name, price, beds } = Object.fromEntries(new FormData(event.target));
      change(() => call("/api/rooms", "POST", { name, price: Number(price), beds: Number(beds) }), `Added ${name}.`);
    });
    $("search").addEventListener("input", draw);
    load();
  </script>
</body>
</html>
```

- Rows are drawn again after each change, so one click listener on the table body handles all row buttons.
- One table works for all screen sizes. Never make a second copy of the rows for phones.
- Several filters work together inside draw(). After each change, load() gets the new state.
- Show the error text that the backend sends.
- Use the colours that the user asks for. The colours above are only an example.'''


def guides_for(text, files):
    """text: the request. files: what the project has now."""
    names = {file["name"].rsplit("/", 1)[-1] for file in files}
    code = "\n".join(file["content"] for file in files if file["name"].endswith((".py", "requirements.txt")))
    everything = f"{text}\n{code}"
    guide = ""
    if re.search(r"\bpython\b|\bfastapi\b|\bsqlalchemy\b", everything, re.I) and SQLALCHEMY.search(everything) and "conftest.py" not in names:
        guide += DATABASE_GUIDE
    if FASTAPI.search(everything) and not FASTAPI.search("\n".join(f["content"] for f in files if f["name"].endswith(".py"))):
        guide += FASTAPI_GUIDE
    return guide
