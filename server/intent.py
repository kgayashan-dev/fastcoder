"""Work out what a message wants, before anything is written.

In Agent mode every message used to be a coding task, so "how are you" rewrote a page.
Clear messages are recognised by their words, at once. The model decides about the rest,
with a one-word answer.

Kinds:
- talk      greetings and small talk. The project files are not sent.
- question  an explanation is wanted. The files are sent, but not changed.
- new       a different project, while this one already has files.
- work      files to write or change, or a command to run.
"""

import re

KINDS = ("talk", "question", "new", "work")
SECONDS = 20

SMALL_TALK = re.compile(
    r"(hi+|hello|hey+|yo|ayubowan|vanakkam|kohomada|hola|good (morning|afternoon|evening|night|day)|"
    r"how (are|r) (you|u)( doing)?( today)?|how('?s| is) it going|what'?s up|sup|nice to meet you|"
    r"thanks?( you)?( so much| a lot| very much)?|ty|thx|ok(ay)?|cool|nice|great|good( job| work)?|well done|awesome|perfect|wow|lol|"
    r"bye|goodbye|see you( later)?|happy new year|"
    r"who (are|r) (you|u)|what (are|r) (you|u)|what('?s| is) your name|what can (you|u) do|are you there|"
    r"(there|friend|bro|buddy|man|sir|fastcoder|agent|everyone))")
GO_ON = re.compile(r"(yes|yeah|yep|sure|go on|go ahead|continue|do it|try again|retry|again|fix (it|this|that)|yes please)")
POLITE = r"(?:(?:please|kindly|now|then|also|so|ok(?:ay)?|hey|hi|hello|can you|could you|will you|would you|i (?:want|need|would like)(?: you)? to|let'?s|just)[\s,]+)*"
WORK = re.compile(POLITE + r"(?:build|create|make|write|add|change|fix|remove|delete|update|replace|move|put|rename|refactor|improve|"
                  r"implement|generate|design|redesign|convert|run|start|install|set up|set|use|edit|insert|translate|correct|test|finish|complete)\b")
TROUBLE = re.compile(r"not work|n'?t work|broken|error|fail|crash|bug|wrong|missing|n'?t (show|open|load|change|display|appear)")
QUESTION = re.compile(POLITE + r"(?:what|why|how|when|where|who|which|explain|describe|tell me|is|are|does|do|did|should|summari[sz]e)\b")
NEW = re.compile(POLITE + r"(?:build|create|make|develop|design|generate|write)(?: me)? (?:an?|another|(?:a )?new)\s+"
                 r"(?:(?!(?:for|in|on|to|of|from|that|with|where)\b)[\w.+#/'’-]+,?\s+){0,7}?"
                 r"(?:web ?sites?|sites?|web ?apps?|apps?|applications?|landing pages?|shops?|stores?|portfolios?|games?|systems?|programs?|managers?|trackers?)\b")

PROMPT = """You sort messages that a user sends to a coding assistant. Answer with one word:

TALK: a greeting, small talk, or a general question that has nothing to do with the user's code
QUESTION: the user wants an explanation, an opinion or advice, and no file changed
WORK: the user wants files written or changed, a problem in the code solved, or a command run

Examples:
i am tired today => TALK
what is the capital of France => TALK
which colours suit a tea shop => QUESTION
what does the filter function do => QUESTION
the cart button does nothing => WORK
i don't like the header, it is too dark => WORK
a login page would be good => WORK"""


def quick(text, has_files):
    """The kind if the words make it clear, or None."""
    said = re.sub(r"\s+", " ", text.lower().replace("’", "'")).strip()
    words = re.sub(r"[^\w\s']", " ", said)
    words = re.sub(r"\s+", " ", words).strip()
    if not words or re.fullmatch(rf"(?:{SMALL_TALK.pattern}\s*)+", words):
        return "talk"
    if GO_ON.fullmatch(words):
        return "work"
    if has_files and NEW.match(said):
        return "new"
    if WORK.match(said):
        return "work"
    if QUESTION.match(said) and not TROUBLE.search(said) and len(said) < 300:
        # "What is the weather" and "what does app.js do" need different help, and only one needs the files.
        return None if has_files and not re.search(r"\b(code|file|function|page|app|project|css|html|js|python|button|this|it)\b|\.\w{2,4}\b", said) else "question"
    return None


async def intent_of(provider, model, text, has_files):
    kind = quick(text, has_files)
    if kind:
        return kind
    messages = [{"role": "system", "content": PROMPT},
                {"role": "user", "content": f"{text[:600]} =>"}]
    answer = ""
    async for item in provider.stream(messages, [], model, think=False):
        answer += item.get("text", "")
        found = re.search(r"\b(talk|question|work)\b", answer, re.I)
        if found:
            return found[1].lower()
        if len(answer) > 200:
            break
    return guess(text)


def guess(text):
    """If the model gives no clear answer. A question mark usually means that no change is wanted."""
    return "question" if text.rstrip().endswith("?") else "work"
