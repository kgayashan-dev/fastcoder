"""Score the model behind the running app: does its code pass tests, and how fast?

    python training/evaluate.py                       # 8 small built-in problems
    python training/evaluate.py --model qwen2.5-coder:1.5b
    python training/evaluate.py --humaneval 164       # the HumanEval benchmark

This runs code that a model wrote. There is a time limit but no sandbox, so use a
container or a spare machine for models you don't trust.
"""

import argparse
import json
import subprocess
import sys
import tempfile
from statistics import median

import httpx

PROBLEMS = [
    ("Write is_palindrome(text) that ignores case and everything except letters and digits.",
     "assert is_palindrome('A man, a plan, a canal: Panama'); assert not is_palindrome('ab'); assert is_palindrome('')"),
    ("Write merge_intervals(intervals) that merges overlapping or touching [start, end] lists and returns them sorted.",
     "assert [list(i) for i in merge_intervals([[5,8],[1,3],[2,4],[4,5]])] == [[1,8]]; assert merge_intervals([]) == []"),
    ("Write to_roman(number) for 1 to 3999.",
     "assert to_roman(1994) == 'MCMXCIV'; assert to_roman(4) == 'IV'; assert to_roman(3999) == 'MMMCMXCIX'"),
    ("Write flatten(items) that flattens lists nested to any depth into one list.",
     "assert flatten([1,[2,[3,[]],4]]) == [1,2,3,4]; assert flatten([]) == []"),
    ("Write top_words(text, n) that returns the n most common lowercase words as (word, count) tuples, with ties in alphabetical order.",
     "assert [tuple(x) for x in top_words('b a B c a', 2)] == [('a',2),('b',2)]"),
    ("Write is_balanced(text) that checks whether (), [] and {} are balanced, and ignores other characters.",
     "assert is_balanced('a[b]{(c)}'); assert not is_balanced('(]'); assert not is_balanced('(('); assert not is_balanced(')')"),
    ("Write an LRUCache class with LRUCache(capacity), get(key) that returns None if the key is missing, and put(key, value).",
     "c=LRUCache(2); c.put(1,1); c.put(2,2); assert c.get(1)==1; c.put(3,3); assert c.get(2) is None; assert c.get(3)==3"),
    ("Write shortest_path(graph, start, end) for a dict that maps each node to a dict of neighbour: weight. Return the total weight, or None if there is no path.",
     "g={'a':{'b':1,'c':5},'b':{'c':1},'c':{},'d':{}}; assert shortest_path(g,'a','c')==2; assert shortest_path(g,'a','d') is None"),
]


def ask(url, prompt, model):
    """Return the Python code of the reply and its statistics."""
    code, name, done = "", "", None
    body = {"messages": [{"role": "user", "content": prompt}], "model": model}
    with httpx.stream("POST", f"{url}/api/generate", json=body, timeout=600) as response:
        response.raise_for_status()
        for line in response.iter_lines():
            event = json.loads(line)
            if event["type"] == "error":
                raise SystemExit(event["message"])
            if event["type"] == "file_start":
                name = event["name"]
            elif event["type"] == "code" and name.endswith(".py"):
                code += event["text"]
            elif event["type"] == "done":
                done = event
    return code, done


def passes(code, test):
    with tempfile.TemporaryDirectory() as folder:
        try:
            result = subprocess.run([sys.executable, "-I", "-c", f"{code}\n\n{test}\n"], cwd=folder,
                                    timeout=10, capture_output=True, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            return False
    return result.returncode == 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--url", default="http://127.0.0.1:8000")
    parser.add_argument("--model", help="a model from the app's list, in place of the default")
    parser.add_argument("--humaneval", type=int, metavar="COUNT")
    args = parser.parse_args()
    status = httpx.get(f"{args.url}/api/status").json()
    if status["provider"] == "demo":
        raise SystemExit("The app is in demo mode. Connect a model first.")
    model = args.model or status["model"]
    if model not in status["models"]:
        raise SystemExit(f"{model} isn't available. Choose from: {', '.join(status['models'])}")
    # Load the model first, so that the first problem isn't slower than the rest.
    httpx.post(f"{args.url}/api/warm", json={"model": model}, timeout=300)
    problems = [(f"{text} Python only, with no example calls.", test) for text, test in PROBLEMS]
    if args.humaneval:
        from datasets import load_dataset
        rows = load_dataset("openai/openai_humaneval", split="test").select(range(args.humaneval))
        problems = [(f"Complete this Python function. Write the whole file.\n\n{row['prompt']}",
                     f"{row['test']}\ncheck({row['entry_point']})") for row in rows]
    passed, speeds, waits = 0, [], []
    for number, (prompt, test) in enumerate(problems, 1):
        code, done = ask(args.url, prompt, model)
        ok = bool(code) and passes(code, test)
        passed += ok
        speeds.append(done["tokens_per_second"])
        waits.append(done["first_token_seconds"])
        print(f"{number:3} {'pass' if ok else 'FAIL'}  {speeds[-1]:7.1f} tokens/s  {prompt[:60]!r}")
    print(f"\n{model}: {passed} of {len(problems)} passed, median {median(speeds):.1f} tokens/s, "
          f"first token after {median(waits):.2f} s")


if __name__ == "__main__":
    main()
