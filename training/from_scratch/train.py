"""Pretrain the tiny model on a folder of source code.

    python training/from_scratch/train.py                      # Python's own library
    python training/from_scratch/train.py --data ~/code --ext .js .ts
"""

import argparse
import dataclasses
import math
import random
import sysconfig
import time
from pathlib import Path

import torch
import torch.nn.functional as F
from tiny_gpt import Config, TinyGPT


def read_files(folder, extensions, limit):
    paths = sorted(p for p in Path(folder).expanduser().rglob("*")
                   if p.suffix in extensions and "site-packages" not in p.parts
                   and "node_modules" not in p.parts and p.is_file())
    random.Random(0).shuffle(paths)
    texts, size = [], 0
    for path in paths:
        texts.append(path.read_bytes())
        size += len(texts[-1])
        if size >= limit:
            break
    if len(texts) < 10:
        raise SystemExit(f"Only {len(texts)} files with {extensions} in {folder}. Use a bigger folder.")
    return texts


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--data", default=sysconfig.get_paths()["stdlib"])
    parser.add_argument("--ext", nargs="+", default=[".py"])
    parser.add_argument("--max-mb", type=int, default=20)
    parser.add_argument("--steps", type=int, default=2000)
    parser.add_argument("--batch", type=int, default=16)
    parser.add_argument("--context", type=int, default=512)
    parser.add_argument("--layers", type=int, default=4)
    parser.add_argument("--width", type=int, default=192)
    parser.add_argument("--lr", type=float, default=1e-3)
    parser.add_argument("--out", default="tiny.pt")
    args = parser.parse_args()

    torch.manual_seed(0)
    device = "cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu"
    texts = read_files(args.data, args.ext, args.max_mb * 1_000_000)
    # Hold out whole files, so the check is on code the model has never seen.
    split = max(1, len(texts) // 20)
    held_out, train = (
        torch.frombuffer(bytearray(b"\n".join(part)), dtype=torch.uint8).long()
        for part in (texts[:split], texts[split:])
    )
    config = Config(context=args.context, layers=args.layers, width=args.width)
    model = TinyGPT(config).to(device)
    size = sum(p.numel() for p in model.parameters())
    print(f"{size / 1e6:.2f}M parameters, {len(train) / 1e6:.1f}M training bytes, on {device}")

    def batch(data, generator=None):
        starts = torch.randint(len(data) - args.context - 1, (args.batch,), generator=generator)
        rows = torch.stack([data[s:s + args.context + 1] for s in starts]).to(device)
        return rows[:, :-1], rows[:, 1:]

    def loss_on(inputs, targets):
        return F.cross_entropy(model(inputs)[0].flatten(0, 1), targets.flatten())

    @torch.no_grad()
    def check():
        generator = torch.Generator().manual_seed(1)
        return sum(loss_on(*batch(held_out, generator)).item() for _ in range(8)) / 8

    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, betas=(0.9, 0.95), weight_decay=0.05)
    warmup = max(1, args.steps // 20)
    started = time.time()
    for step in range(1, args.steps + 1):
        progress = max(0, step - warmup) / max(1, args.steps - warmup)
        rate = args.lr * min(step / warmup, 0.1 + 0.45 * (1 + math.cos(math.pi * progress)))
        for group in optimizer.param_groups:
            group["lr"] = rate
        loss = loss_on(*batch(train))
        optimizer.zero_grad()
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        optimizer.step()
        if step % max(1, args.steps // 10) == 0 or step == 1:
            print(f"step {step:5}  train {loss.item():.3f}  held-out {check():.3f}  {time.time() - started:.0f}s", flush=True)
    torch.save({"config": dataclasses.asdict(config), "model": model.state_dict()}, args.out)
    print(f"Saved {args.out}")


if __name__ == "__main__":
    main()
