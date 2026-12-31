"""Ask the model whether a page has everything that a request asked for.

A page can run without errors and still miss a feature. The model gets a list of what
is really on the page, collected by the browser, so it can't just trust its own code.
"""

import re

from .providers import ModelError

REVIEW_PROMPT = """You check a web page against a request. You get the request and a list of \
what is on the page right now, taken from the browser.

First list every separate thing that the request asks to have on the page: each section, \
field, button, menu and control. For each one, find the line of the page list that is that \
thing. Match by meaning, not by exact words. Write one line for each thing:
- search box => search input: Search
- newsletter form => MISSING

Write MISSING only if no line of the page list fits. Leave out things that appear only after \
a click, such as dialogs, forms that a button opens, cart contents and messages, because the \
page list doesn't show them. Leave out wording, colours, pictures and layout. Write only \
these lines."""


async def read(provider, messages, model, think):
    answer = ""
    async for item in provider.stream(messages, [], model, think):
        answer += item.get("text", "")
    return answer


async def find_missing(provider, model, request, inventory):
    listing = "\n".join(f"- {item}" for item in inventory)
    messages = [
        {"role": "system", "content": REVIEW_PROMPT},
        {"role": "user", "content": f"Request:\n{request}\n\nOn the page right now:\n{listing}"},
    ]
    try:
        answer = await read(provider, messages, model, think=False)  # thinking takes minutes on a laptop
    except ModelError:
        answer = await read(provider, messages, model, think=True)  # not every server knows the setting
    found = re.findall(r"^[\s\-*\d.]*(.+?)\s*(?:=>|->|→|:)\s*\**MISSING\b", answer, re.M)
    return list(dict.fromkeys(thing.strip("* ") for thing in found))[:5]
