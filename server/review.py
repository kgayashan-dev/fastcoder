"""Ask the model whether a page has everything that a request asked for.

A page can run without errors and still miss a feature. The model gets a list of what
is really on the page, collected by the browser, so it can't just trust its own code.
"""

import re

REVIEW_PROMPT = """You check a web page against a request. You get the request and a list of \
what is on the page right now, taken from the browser.

Report only things that the request clearly asks for, that a visitor should see as soon as \
the page loads, and that are not in the list. Match by meaning, not by exact words. Things \
that appear only after a click, such as dialogs, cart contents and messages, are not in the \
list, so never report them. Don't report wording, colours, pictures or layout.

Answer with one line for each missing thing, in this form:
MISSING: a search box above the product grid
If nothing is missing, answer only:
COMPLETE"""


async def find_missing(provider, model, request, inventory):
    listing = "\n".join(f"- {item}" for item in inventory)
    messages = [
        {"role": "system", "content": REVIEW_PROMPT},
        {"role": "user", "content": f"Request:\n{request}\n\nOn the page right now:\n{listing}"},
    ]
    answer = ""
    async for item in provider.stream(messages, [], model):
        answer += item.get("text", "")
    found = re.findall(r"^\W*MISSING:\s*(.+?)\W*$", answer, re.M)
    return list(dict.fromkeys(found))[:5]
