"""Fast decoding: write several tokens per model call, with the same output.

A normal model call produces one token. Code repeats itself, above all when a file
is rewritten with a small change. So we guess: find the last place where the most
recent tokens occurred, and copy what came after them. One model call then checks
the whole guess. Correct tokens are kept and the first wrong one is replaced by the
model's own choice, so the result is the same as plain greedy decoding.

This is prompt lookup, a form of speculative decoding. vLLM calls it "ngram".

    python training/from_scratch/fast_decode.py tiny.pt
"""

import argparse
import time
from pathlib import Path

import torch
from tiny_gpt import load


def guess(tokens, longest=8, shortest=3, count=12):
    """Copy what followed the latest earlier match of the last few tokens."""
    data = bytes(tokens)
    for size in range(min(longest, len(data) - 1), shortest - 1, -1):
        found = data.rfind(data[-size:], 0, len(data) - 1)
        if found >= 0:
            return list(data[found + size:found + size + count])
    return []


@torch.inference_mode()
def generate(model, prompt, new_tokens, speculative):
    """Greedy decoding. Returns the new tokens and the number of model calls."""
    device = next(model.parameters()).device
    tokens = list(prompt)
    end = len(prompt) + new_tokens
    scores, cache = model(torch.tensor([tokens], device=device))
    tokens.append(int(scores[0, -1].argmax()))
    calls = 1
    while len(tokens) < end:
        # The last token isn't in the cache yet. Send it together with the guess.
        draft = guess(tokens)[:end - len(tokens) - 1] if speculative else []
        scores, cache = model(torch.tensor([[tokens[-1], *draft]], device=device), cache)
        calls += 1
        choices = scores[0].argmax(-1).tolist()
        accepted = 0
        while accepted < len(draft) and draft[accepted] == choices[accepted]:
            accepted += 1
        tokens += choices[:accepted + 1]  # the last one is the model's own token
        cached = len(tokens) - 1          # forget the wrong part of the guess
        cache = [(k[:, :, :cached], v[:, :, :cached]) for k, v in cache]
    return tokens[len(prompt):], calls


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("checkpoint")
    parser.add_argument("--prompt", default="def read_config(path):\n    ")
    parser.add_argument("--prompt-file", type=Path)
    parser.add_argument("--tokens", type=int, default=300)
    args = parser.parse_args()
    model = load(args.checkpoint)
    prompt = args.prompt_file.read_bytes() if args.prompt_file else args.prompt.encode()
    prompt = prompt[-(model.config.context - args.tokens):]
    generate(model, prompt, 20, True)  # warm up
    results = {}
    for name, speculative in (("plain", False), ("fast", True)):
        started = time.perf_counter()
        output, calls = generate(model, prompt, args.tokens, speculative)
        seconds = time.perf_counter() - started
        results[name] = output, seconds
        print(f"{name:6} {args.tokens / seconds:7.0f} tokens/s  {calls:4} model calls")
    print(f"same output: {results['plain'][0] == results['fast'][0]}, "
          f"{results['plain'][1] / results['fast'][1]:.1f} times as fast\n")
    print(prompt.decode(errors="replace") + bytes(results["fast"][0]).decode(errors="replace"))


if __name__ == "__main__":
    main()
