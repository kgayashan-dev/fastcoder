"""Split a big request into small steps.

A small model loses track of a long task, but does one small step well. So the plan is
made first, the user checks it, and then each step is its own request.
"""

import re
import time

from .commands import computer

MOST_STEPS = 10
SECONDS = 120  # for writing the plan, counted from the first word

PLAN_PROMPT = """You plan software work for a programmer who does one small step at a time. \
Split the request into {least} to 8 steps. Rules:
- Each step makes or changes one to three files and can be checked before the next one starts.
- Put the steps in the order in which they must be done. The first step makes something that runs.
- Never split one page into structure, style and code. The step that makes a page writes its \
HTML, CSS and JavaScript together.
- If a backend serves the page, the step that makes the page also adds the route that serves it.
- Name the files in each step, and the exact fields, routes or functions that later steps need.
- Decide first what must be stored. Every total, history or report that the request asks for \
needs its own saved data, such as a sales table for total sales. Name all tables with all their \
fields in the step that creates them.
- For code with logic, write its tests in the same step, never in a later one. Tests use a \
temporary database, so read the address of the real one from an environment variable.
- A list of packages is not a step. It belongs in the first step that has code.
- Cover everything that the request asks for, and add nothing else. No steps for research, \
planning, setting up an editor, deployment or documentation, unless the request asks for them.
- {computer} Prefer the fewest packages. Use the tools that the request names.

Write one line for each step and nothing else, like this:
1. Bookings data: Create requirements.txt, database.py with tables Room (id, name, price) and \
Booking (id, room_id, guest, nights, amount), add_room, book_room(room_id, guest, nights) that \
saves a Booking, and get_income, and test_database.py for all of them.
2. API: Create main.py with GET and POST /api/rooms, POST /api/rooms/{{id}}/book and GET /api/income, \
all with JSON bodies, and test_main.py for each route and its errors.
3. Page: Create index.html with its style and code that shows the rooms and the income and books \
a room, and serve it at / from main.py."""

STEP = re.compile(r"^\s*(?:step\s*)?\d+\s*[.):]\s*(.+)$", re.I)


def read_steps(answer):
    """The numbered lines as [{"title", "detail"}]. Lines below a step belong to it."""
    steps = []
    for line in answer.replace("**", "").splitlines():
        match = STEP.match(line)
        if match:
            title, colon, detail = match[1].strip().partition(":")
            if not colon or len(title) > 80:
                title, detail = " ".join(match[1].split()[:6]), match[1]
            steps.append({"title": title.strip(), "detail": detail.strip()})
        elif steps and re.match(r"^\s+\S|^\s*[-*] ", line):
            steps[-1]["detail"] = f"{steps[-1]['detail']} {line.strip(' -*')}".strip()
    return steps[:MOST_STEPS]


async def make_plan(provider, model, request, names):
    """The model doesn't think first: on a laptop that takes minutes, and short plans don't need it.
    Waiting for the model to load, or for another program to finish with it, doesn't count as time."""
    present = f"\n\nThe project already has these files: {', '.join(names)}" if names else ""
    messages = [
        {"role": "system", "content": PLAN_PROMPT.format(least=2, computer=computer())},
        {"role": "user", "content": f"The request:\n{request}{present}"},
    ]
    answer, started = "", None
    async for item in provider.stream(messages, [], model, think=False):
        started = started or time.monotonic()
        answer += item.get("text", "")
        if time.monotonic() - started > SECONDS:
            raise TimeoutError
    return read_steps(answer)
