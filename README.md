# Fastcoder

A private AI engineer: chats on the left, the conversation in the middle,
and a live code panel that opens on the right when there are files.
It works with any open model, and includes the scripts to train your own.

## Start it

You need Python 3.10 or newer. From this folder:

```bash
python3 -m venv .venv            # Windows: python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python -m uvicorn server.app:app --port 8000
```

Open http://localhost:8000. Without a model you get a demo with scripted replies.

### Connect a real model

Install [Ollama](https://ollama.com), then run `ollama pull qwen3.5:9b` (a 6.6 GB
download that suits a computer with 16 GB of memory). Restart Fastcoder and
it finds the model. Ollama's default context can be too short for whole files, so set
the environment variable `OLLAMA_CONTEXT_LENGTH=16384` before you start Ollama.

Pull a second model to choose between them at the top of the chat panel. Cloud models are
listed too, but they are never the default, because they can cost money.

### The controls

- **Agent / Plan / Chat** below the message box: Agent does one task. Plan splits a big task
  into steps. Chat only answers. If its answer has a lot of code, **Build this** sends
  the same request to Agent or Plan.
- **Think** lets the model reason before it answers. That is much slower, so it is off at
  first. The agent turns it on by itself when a quick repair didn't work.
- **Auto model** uses the default model. The badge at the top right says whether the chosen
  model runs on this computer (Local) or over the internet (Cloud).
- **The paper clip** adds text and code files to the project. You can also drop them in.
- **The dots** beside a chat rename or remove it. Removed folders move to `.removed` in the
  projects folder.
- **Settings** has the page tests, the model comparison and the projects folder.

### Projects are folders

Each project is a folder in `~/FastcoderProjects`. Set `PROJECTS_DIR` to use another place.
Files are saved there as they change, so every browser shows the same work, and you can
open the folder in VS Code at the same time. Fastcoder takes in outside changes when its
window gets the focus, and before each request. The chat is in `.fastcoder/chat.json`.

### Small changes stay small

For an existing file the model sends only the lines to find and their replacement
(`server/edits.py`). That is faster than writing the file again, and can't break the rest
of it. If a change doesn't fit, the model is told why and tries again.

### Better-looking pages

For a new web page, Fastcoder adds `base.css`, a tested stylesheet with layout, buttons,
cards and a drawer, and gives the model a short design guide. The model then sets the
colours and fonts in `style.css`. After each reply, `server/design/repair.py` fixes
common mistakes without asking the model again: styles that fight with `base.css`,
pictures that don't exist, a lost theme and unreadable colours. The chat lists what it
fixed. "Improve design" asks for a second pass on the look.
Edit `server/design/` to change the guide or the base styles to your own taste.

A larger model has a better eye. If your computer has the memory, try
`qwen2.5-coder:14b` (9 GB) or `qwen3-coder:30b` (19 GB, needs about 32 GB of memory).

Dashboards and admin pages get their own guide and classes: a side menu, number cards, a bar
chart, lists and tables (`server/design/dashboard.md`).

### Design from a picture

Attach a screenshot or a sketch with the paper clip, by dropping it on the chat, or by pasting it,
and say what to build. The model describes the layout in words (`server/look.py`), and the browser
measures the colours (`web/picture.js`). Both go to the model with your request and stay in the
chat, under "What I saw in the picture". The model must be able to see pictures, such as
`qwen3.5:9b` or `gemma3:4b`. If the chosen one can't, the default model looks instead. Expect the
same kind of layout and colours, not an exact copy.

### The agent tests its own work

After it writes a web page, Fastcoder opens it in a hidden sandbox at phone width, uses it
like a visitor: it searches, sorts, adds products to the cart and presses the buttons. It
collects errors, controls that do nothing, and wrong items in the cart.
It sends the errors back to the model for up to three repairs. It undoes a repair that
makes no progress or empties the page. When the
page runs, it also asks the model to compare your request with a list of what is really
on the page (`server/review.py`), to catch features that were left out. The code is in `web/check.js`.
A page that gets its data from its own backend is not tested this way, because the sandbox
has no server. Start the server from its card and try the page yourself.

### What a message wants

In Agent and Plan mode, `server/intent.py` first works out what you mean. Greetings and questions
get an answer, and no file changes. Clear messages are recognised by their words, at once. For
the rest, the model answers with one word, which takes about a second. If you ask for a new
website or app while the project already has files, Fastcoder asks whether to start a new project.

### What changed

After each reply, every changed file has a card with the number of added and removed lines. Click
it to see them in green and red. **Undo** brings back the version before that change, and **Put
back** returns to it. Undo works until you reload the page or open another chat; the coloured
lines stay in the chat. The code is in `web/diff.js`.

### Plans for big tasks

Choose **Plan** below the message box and describe the whole goal. The model answers with a
list of small steps. Change, add or remove steps, then press **Start**. Fastcoder does one
step at a time: it writes the files, tests them, repairs what fails, and waits for you when
a command needs approval. If a step can't be finished, the plan pauses, and you choose
whether to try again or go on. You can close the page and continue later.

Each step starts with a fresh history: the model gets the plan, the current files and only
this step. That is what lets a small model finish a long task. The code is in
`server/planner.py` and `web/plan.js`. Plans and their
steps ignore **Think**, because it would add minutes to each step. Only a second repair uses it.

In Agent mode, a long request with a backend gets a plan by itself. "Do it in one go" on the
plan skips the steps.

Python tasks with FastAPI or a database also get a short, tested example of the parts that small
models often get wrong, such as a separate database for the tests (`server/guides.py`). Add
examples for your own tools there.

After each reply, `server/python_repair.py` adds forgotten imports, and a temporary database for the
tests, without asking the model. It never guesses: a name that it doesn't know stays as it is.

### Commands, with your approval

The agent can suggest a command, such as `python -m pytest` or `dotnet build`. It appears as
a card in the chat, and nothing runs until you press **Run**. If the command fails, the
output goes back to the model, which fixes the files and offers the command again. If it
works, the model checks whether a part of your request is still missing.

- Commands run in the project folder and get no keyboard input.
- If the model writes tests and forgets to run them, Fastcoder offers the test command itself:
  pytest, `npm test`, `dotnet test` or `dotnet build`.
- A web server keeps running in the background, with **Open** and **Stop** on its card. It
  ends when you stop it, open another chat or close the page.
- Python projects get their own environment in `.venv`, so packages don't mix.
- On macOS a sandbox lets commands write only to the project, temporary folders and package
  caches, and hides SSH and cloud keys. On Linux and Windows there is no sandbox. It
  prevents accidents, but it is not a wall against hostile code, so read each command
  before you run it.
- Only the Fastcoder page on the same computer can start commands. `RUN_COMMANDS=0` turns
  the feature off. The code is in `server/commands.py`.

### Compare two models

"Compare models" sends one request to two models and shows the speed and the code of
each. The models run one after the other, and each one is loaded before its clock
starts, so they don't slow each other down. "Use this code" puts a result in the editor.

For a pass rate, run `python training/evaluate.py --model NAME` once for each model.

For any other server that speaks the OpenAI format, set these before you start:

| Variable | Meaning |
|---|---|
| `MODEL_BASE_URL` | For example `http://localhost:8001/v1` |
| `MODEL_NAME` | The model's name on that server. Also picks one of several Ollama models |
| `MODEL_API_KEY` | Only if the server needs a key. It stays on the server side |
| `PROJECTS_DIR` | Where projects are kept, `~/FastcoderProjects` by default |
| `MAX_TOKENS` | Longest reply, 16384 by default |
| `MAX_CONTEXT_CHARS` | Most text sent to the model, 60000 characters by default |
| `ALLOWED_HOSTS` | Host names the app answers to, `localhost,127.0.0.1` by default |
| `RUN_COMMANDS=0` | Turns commands off |
| `DEMO=1` | Forces the demo |

There are no user accounts. Add a login and rate limits before you put it online.

## How it works

```
browser            server/app.py          server/providers.py
chat + files  -->  builds the prompt -->  model server
                   server/splitter.py <-- tokens
chat panel    <--  prose
code panel    <--  fenced code blocks
```

The splitter is what makes the two panels work. The model writes ordinary Markdown,
and the splitter sends prose to the chat and code to the editor while tokens arrive.
Files in the editor, with your edits, go along with each request.

## Train your own model

### 1. See how it works, from zero

```bash
pip install -r requirements-train.txt
python training/from_scratch/train.py
python training/from_scratch/fast_decode.py tiny.pt
```

This trains a GPT with about 1.8 million parameters on Python's own library. It learns
the look of code but can't follow requests. `fast_decode.py` shows the speed technique.

### 2. Fine-tune a model that already knows code

```bash
python training/prepare_data.py --count 20000
python training/finetune_lora.py --qlora
```

`--qlora` needs an NVIDIA GPU (on Windows, use WSL). A free cloud notebook GPU is
enough for a first trial of the 1.5B model with `--count 2000 --max-steps 200`.
To teach it your own style, pass your examples with `--input`.

### 3. Serve it, with fast decoding

```bash
pip install vllm      # Linux with an NVIDIA GPU
vllm serve model/merged --served-model-name mycoder --port 8001 \
  --speculative-config '{"method": "ngram", "num_speculative_tokens": 4, "prompt_lookup_min": 2, "prompt_lookup_max": 5}'

MODEL_BASE_URL=http://localhost:8001/v1 MODEL_NAME=mycoder python -m uvicorn server.app:app --port 8000
```

To use Ollama instead, convert `model/merged` to GGUF with llama.cpp's
`convert_hf_to_gguf.py`, then `ollama create`.

### 4. Measure it

With the app running:

```bash
python training/evaluate.py
python training/evaluate.py --humaneval 164
```

Run it on the base model first and on yours second. Keep the change only if the pass
rate holds. The script runs model-written code without a sandbox, so use a container.

## Datasets

| Dataset | Use | Notes |
|---|---|---|
| `HuggingFaceCode/stack-v3-train` | Pretraining | About 16 TB of GitHub code. Each file keeps its original licence |
| `bigcode/the-stack-v2-dedup` | Pretraining | File IDs only; the code is downloaded separately |
| `nvidia/OpenCodeInstruct` | Fine-tuning | 5 million question and answer pairs with test scores, CC BY 4.0 |
| `openai/openai_humaneval` | Testing only | Never train on it, or the score means nothing |

Check the model's licence too. Most Qwen2.5-Coder sizes are Apache 2.0, but the 3B
size has a research licence.

## Tests

```bash
pip install pytest
python -m pytest
```
