"""Split a big request into small steps.

A small model loses track of a long task, but does one small step well. So the plan is
made first, the user checks it, and then each step is its own request.
"""

import re

from .commands import computer

MOST_STEPS = 10

PLAN_PROMPT = """You plan software work for a programmer who does one small step at a time. \
Split the request into {least} to 8 steps. Rules:
- Each step makes or changes one to three files and can be checked before the next one starts.
- Put the steps in the order in which they must be done. The first step makes something that runs.
- Never split one page into structure, style and code. The step that makes a page writes its \
HTML, CSS and JavaScript together.
- If a backend serves the page, the step that makes the page also adds the route that serves it.
- Name the files in each step, and the exact fields, routes or functions that later steps need.
- For code with logic, write its tests in the same step.
- Cover everything that the request asks for, and add nothing else. No steps for research, \
planning, setting up an editor, deployment or documentation, unless the request asks for them.
- {computer} Prefer the fewest packages. Use the tools that the request names.

Write one line for each step and nothing else, like this:
1. Product data: Create products.js with 8 products (id, name, price, type) and getProduct(id).
2. Product page: Create index.html, style.css and app.js that list the products with a filter by type."""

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


async def make_plan(provider, model, request, names, think=False):
    present = f"\n\nThe project already has these files: {', '.join(names)}" if names else ""
    messages = [
        {"role": "system", "content": PLAN_PROMPT.format(least=2, computer=computer())},
        {"role": "user", "content": f"The request:\n{request}{present}"},
    ]
    answer = ""
    async for item in provider.stream(messages, [], model, think=think):
        answer += item.get("text", "")
    return read_steps(answer)
