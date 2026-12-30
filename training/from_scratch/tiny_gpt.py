"""A small GPT that reads bytes. It shows how a code model works, end to end."""

from dataclasses import dataclass

import torch
import torch.nn as nn
import torch.nn.functional as F


@dataclass
class Config:
    vocab: int = 256      # one token per byte, so no tokenizer is needed
    context: int = 512
    layers: int = 4
    heads: int = 4
    width: int = 192


def rotate(x, cos, sin):
    """Rotary position embedding: turn pairs of values by an angle per position."""
    a, b = x[..., ::2], x[..., 1::2]
    return torch.stack((a * cos - b * sin, a * sin + b * cos), dim=-1).flatten(-2)


class Block(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.heads = c.heads
        self.norm1, self.norm2 = nn.RMSNorm(c.width), nn.RMSNorm(c.width)
        self.qkv = nn.Linear(c.width, 3 * c.width, bias=False)
        self.out = nn.Linear(c.width, c.width, bias=False)
        self.mlp = nn.Sequential(
            nn.Linear(c.width, 4 * c.width, bias=False), nn.GELU(),
            nn.Linear(4 * c.width, c.width, bias=False),
        )

    def forward(self, x, cos, sin, mask, cache):
        batch, length, width = x.shape
        q, k, v = (
            part.view(batch, length, self.heads, -1).transpose(1, 2)
            for part in self.qkv(self.norm1(x)).chunk(3, dim=-1)
        )
        q, k = rotate(q, cos, sin), rotate(k, cos, sin)
        if cache is not None:
            k, v = torch.cat((cache[0], k), 2), torch.cat((cache[1], v), 2)
        y = F.scaled_dot_product_attention(q, k, v, attn_mask=mask, is_causal=mask is None)
        x = x + self.out(y.transpose(1, 2).reshape(batch, length, width))
        return x + self.mlp(self.norm2(x)), (k, v)


class TinyGPT(nn.Module):
    def __init__(self, config):
        super().__init__()
        self.config = c = config
        self.embed = nn.Embedding(c.vocab, c.width)
        self.blocks = nn.ModuleList(Block(c) for _ in range(c.layers))
        self.norm = nn.RMSNorm(c.width)
        self.head = nn.Linear(c.width, c.vocab, bias=False)
        self.apply(self._init)
        self.head.weight = self.embed.weight
        dim = c.width // c.heads
        angle = torch.outer(torch.arange(c.context), 10000 ** (-torch.arange(0, dim, 2) / dim))
        self.register_buffer("cos", angle.cos(), persistent=False)
        self.register_buffer("sin", angle.sin(), persistent=False)

    @staticmethod
    def _init(module):
        if isinstance(module, (nn.Linear, nn.Embedding)):
            nn.init.normal_(module.weight, std=0.02)

    def forward(self, tokens, cache=None):
        """Return the scores for every next token, and the cache for the next call."""
        past = cache[0][0].size(2) if cache else 0
        length = tokens.size(1)
        if past + length > self.config.context:
            raise ValueError(f"{past + length} tokens is over the context of {self.config.context}")
        mask = None
        if past:  # new tokens see the whole cache, and each other only backwards
            mask = torch.ones(length, past + length, dtype=torch.bool, device=tokens.device).tril(past)
        cos, sin = self.cos[past:past + length], self.sin[past:past + length]
        x, new_cache = self.embed(tokens), []
        for index, block in enumerate(self.blocks):
            x, pair = block(x, cos, sin, mask, cache[index] if cache else None)
            new_cache.append(pair)
        return self.head(self.norm(x)), new_cache


def load(path, device="cpu"):
    saved = torch.load(path, map_location=device, weights_only=True)
    model = TinyGPT(Config(**saved["config"])).to(device).eval()
    model.load_state_dict(saved["model"])
    return model
