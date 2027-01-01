"""Describe a picture of a design in words, so that any model can build from it.

The description stays in the chat. So later changes and automatic fixes know the design
too, without sending the picture again, and a coding model that can't see can use it.
"""

import re

MAX_PICTURES = 2
MAX_CHARS = 4_000_000  # of one picture as text, about 3 MB
PICTURE = re.compile(r"data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+")

LOOK_PROMPT = """You look at a picture of a user interface. Describe its design for a developer who \
can't see it and must build a page with the same design. Use these lines:

Kind: website, phone app or dashboard; light or dark
Layout: every part from top to bottom and from left to right, with what is in it, its place, the \
number of columns and the number of items
Navigation: where it is and what kind of items it has
Cards and lists: what one item shows, in order
Shapes: corners, borders, shadows, empty space
Text: serif or sans-serif, how large the headings are, upper or lower case
Colours: which of the measured colours is the background, the text, the cards and the accent
Pictures: where photos or icons are and what they show

Describe only what is in the picture. If it is not a user interface, describe its colours, shapes \
and mood. Leave out brand names and long texts. Write no code. Use at most 220 words."""


def is_picture(text):
    return len(text) <= MAX_CHARS and bool(PICTURE.fullmatch(text))


async def describe(provider, model, request, pictures, colours):
    parts = [{"type": "text", "text": f"Colours measured in the picture: {colours or 'not known'}\n\nThe user wants: {request[:1500]}\n\nDescribe the picture."}]
    parts += [{"type": "image_url", "image_url": {"url": picture}} for picture in pictures]
    messages = [{"role": "system", "content": LOOK_PROMPT}, {"role": "user", "content": parts}]
    answer = ""
    async for item in provider.stream(messages, [], model, think=False):
        answer += item.get("text", "")
        if len(answer) > 4000:  # a small model can start to repeat itself
            break
    return answer.strip()
