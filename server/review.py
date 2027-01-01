"""Ask the model whether a page has everything that a request asked for.

A page can run without errors and still miss a feature. The model gets a list of what
is really on the page, collected by the browser, so it can't just trust its own code.
"""

import re

REVIEW_PROMPT = """You check a web page against a request. You get the request and a list of \
what is on the page right now, taken from the browser.

First list every separate thing that the request asks to have on the page: each section, \
field, button, menu and control. For each one, find the line of the page list that is that \
thing. Match by meaning, not by exact words. Write one line for each thing:
- name of the thing => the line of the page list
- name of the thing => MISSING

Use only things that the request itself names. Never add things that such pages often have.
Write MISSING only if no line of the page list fits. Leave out things that appear only after \
a click, such as dialogs, forms that a button opens, cart contents and messages, because the \
page list doesn't show them. Leave out wording, colours, pictures and layout. Write only \
these lines."""

# Words that say nothing about what a thing is for, so they don't show that it was asked for.
GENERAL = set("a an the of for with and in on to at by page site website box form field button link list menu section area "
              "control input text bar item items part each all".split())


def asked_for(thing, request):
    """Whether the request really names this thing. Small models add what such pages often have."""
    words = re.findall(r"\w+", thing.lower())
    wanted = [word for word in words if word not in GENERAL] or words
    text = [word for word in re.findall(r"\w+", request.lower()) if len(word) > 2]
    return any(other.startswith(word[:5]) or word.startswith(other[:5]) for word in wanted for other in text)


async def find_missing(provider, model, request, inventory):
    listing = "\n".join(f"- {item}" for item in inventory)
    messages = [
        {"role": "system", "content": REVIEW_PROMPT},
        {"role": "user", "content": f"Request:\n{request}\n\nOn the page right now:\n{listing}"},
    ]
    answer = ""
    async for item in provider.stream(messages, [], model, think=False):  # thinking takes minutes on a laptop
        answer += item.get("text", "")
    found = re.findall(r"^[\s\-*\d.]*(.+?)\s*(?:=>|->|→|:)\s*\**MISSING\b", answer, re.M)
    things = dict.fromkeys(thing.strip("* ") for thing in found)
    # The browser test checks the photos exactly, so the model's opinion on them is not needed.
    has_photos = any(item.startswith("photo:") for item in inventory)
    return [thing for thing in things if asked_for(thing, request)
            and not (has_photos and re.search(r"\b(photo|picture|image)s?\b", thing, re.I))][:5]
