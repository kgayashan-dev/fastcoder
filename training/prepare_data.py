"""Turn a coding dataset into training examples in this app's reply format.

    python training/prepare_data.py --count 20000
    python training/prepare_data.py --input my_examples.jsonl

The default source is nvidia/OpenCodeInstruct (CC BY 4.0). It is streamed, so
only the rows that are read get downloaded. Your own JSONL file needs "input" and
"output" on each line, with the code in ``` fences.
"""

import argparse
import hashlib
import json
import random
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
from server.app import SYSTEM_PROMPT  # train with the exact prompt the app sends
from server.splitter import EXTENSIONS

FENCE = re.compile(r"```([\w+#]*)[^\n]*\n(.*?)\n?```", re.S)


def to_example(row, min_score):
    """One training example, or None if the row isn't good enough."""
    question, answer = row["input"].strip(), row["output"].strip()
    score = row.get("average_test_score")
    if score is not None and float(score) < min_score:
        return None
    blocks = FENCE.findall(answer)
    if len(blocks) != 1 or len(question) + len(answer) > 6000:
        return None
    language, code = blocks[0][0].lower() or "python", blocks[0][1]
    if language in ("python", "py"):
        try:
            compile(code, "main.py", "exec")
        except (SyntaxError, ValueError):
            return None
    prose = FENCE.sub("", answer).strip()
    prose = prose.split("\n\n")[0] if prose else "Here is the code."
    reply = f"{prose}\n\n```{language} main.{EXTENSIONS.get(language, 'txt')}\n{code}\n```"
    return {
        "prompt": [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": question}],
        "completion": [{"role": "assistant", "content": reply}],
    }


def fingerprint(text):
    return hashlib.sha1(re.sub(r"\W+", "", text.lower()).encode()).digest()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input", help="your own JSONL file, in place of the public dataset")
    parser.add_argument("--count", type=int, default=20000)
    parser.add_argument("--min-score", type=float, default=1.0, help="share of unit tests passed")
    parser.add_argument("--out", type=Path, default=Path("data"))
    args = parser.parse_args()

    if args.input:
        with open(args.input, encoding="utf-8") as file:
            rows = [json.loads(line) for line in file if line.strip()]
    else:
        from datasets import load_dataset
        rows = load_dataset("nvidia/OpenCodeInstruct", split="train", streaming=True)
        rows = rows.shuffle(seed=0, buffer_size=20_000)

    seen, examples, read = set(), [], 0
    for row in rows:
        read += 1
        key = fingerprint(row["input"])
        example = None if key in seen else to_example(row, args.min_score)
        if example:
            seen.add(key)
            examples.append(example)
        if len(examples) >= args.count:
            break
    if len(examples) < 2:
        raise SystemExit(f"Only {len(examples)} usable examples in {read} rows.")
    random.Random(0).shuffle(examples)
    split = max(1, min(500, len(examples) // 20))
    args.out.mkdir(parents=True, exist_ok=True)
    for name, part in (("valid", examples[:split]), ("train", examples[split:])):
        with open(args.out / f"{name}.jsonl", "w", encoding="utf-8") as file:
            file.writelines(json.dumps(example, ensure_ascii=False) + "\n" for example in part)
        print(f"{args.out / name}.jsonl: {len(part)} examples")
    print(f"Kept {len(examples)} of {read} rows")


if __name__ == "__main__":
    main()
