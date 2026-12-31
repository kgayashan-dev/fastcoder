"""Where tokens come from. Each provider is an async generator that yields
{"text": ...} pieces (or {"thinking": True} while the model reasons) and then one {"finish": reason, "tokens": count or None}.
"""

import asyncio
import json
import os
import re
from urllib.parse import urlparse

import httpx

from .demo_replies import demo_reply

OLLAMA_URL = "http://localhost:11434/v1"


class ModelError(Exception):
    """A problem the user can act on. The message is shown in the chat panel."""


class DemoProvider:
    name = "demo"
    local = True
    model = "scripted replies"

    async def models(self):
        return [self.model]

    async def warm(self, model):
        pass

    async def loaded(self):
        return None

    async def stream(self, messages, files, model=None, think=True):
        reply = demo_reply(messages[-1]["content"], files)
        pieces = re.findall(r"\s*\S{1,6}", reply) + ["\n"]
        for piece in pieces:
            await asyncio.sleep(0.012)
            yield {"text": piece}
        yield {"finish": "stop", "tokens": len(pieces)}


class OpenAICompatibleProvider:
    """Ollama, vLLM, llama.cpp, LM Studio and most hosted APIs use this format."""

    name = "openai-compatible"

    def __init__(self, base_url, model, api_key=""):
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.local = urlparse(self.base_url).hostname in ("localhost", "127.0.0.1", "::1")
        self.headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}

    async def models(self):
        """The models on the server now, with the default first."""
        try:
            async with httpx.AsyncClient(timeout=3) as client:
                response = await client.get(f"{self.base_url}/models", headers=self.headers)
            names = [entry["id"] for entry in response.json()["data"]]
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            names = []
        others = sorted(n for n in names if n != self.model and "embed" not in n)
        return [self.model, *others]

    async def loaded(self):
        """The models that Ollama has in memory now, or None if this isn't a local Ollama."""
        if not self.local:
            return None
        try:
            async with httpx.AsyncClient(timeout=3) as client:
                response = await client.get(f"{self.base_url.removesuffix('/v1')}/api/ps")
            return [entry["name"] for entry in response.json()["models"]]
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            return None

    async def warm(self, model):
        """Load a model into memory with a one-token request, so that a speed
        measurement doesn't include the loading time."""
        body = {"model": model or self.model, "max_tokens": 1,
                "messages": [{"role": "user", "content": "Hi"}]}
        try:
            async with httpx.AsyncClient(timeout=300) as client:
                response = await client.post(
                    f"{self.base_url}/chat/completions", json=body, headers=self.headers)
        except httpx.HTTPError as error:
            raise ModelError(
                f"Can't reach the model at {self.base_url} ({type(error).__name__})."
            ) from error
        if response.status_code != 200:
            raise ModelError(f"The model server answered {response.status_code}: {response.text[:300]}")

    async def stream(self, messages, files, model=None, think=True):
        body = {
            "model": model or self.model,
            "messages": messages,
            "stream": True,
            "stream_options": {"include_usage": True},
            "temperature": float(os.getenv("TEMPERATURE", "0.2")),
            "max_tokens": int(os.getenv("MAX_TOKENS", "16384")),
        }
        if not think:
            body["reasoning_effort"] = "none"
        finish, tokens = None, None
        timeout = httpx.Timeout(300, connect=10)  # the first load can be slow
        try:
            async with httpx.AsyncClient(timeout=timeout) as client, client.stream(
                "POST", f"{self.base_url}/chat/completions", json=body, headers=self.headers
            ) as response:
                if response.status_code == 400 and not think:
                    # Not every server knows the setting that turns thinking off.
                    async for item in self.stream(messages, files, model):
                        yield item
                    return
                if response.status_code != 200:
                    detail = (await response.aread()).decode(errors="replace")[:300]
                    raise ModelError(f"The model server answered {response.status_code}: {detail}")
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    chunk = json.loads(data)
                    if chunk.get("error"):
                        raise ModelError(f"The model server reported: {chunk['error']}")
                    tokens = (chunk.get("usage") or {}).get("completion_tokens", tokens)
                    for choice in chunk.get("choices") or []:
                        delta = choice.get("delta") or {}
                        if delta.get("reasoning") or delta.get("reasoning_content"):
                            yield {"thinking": True}
                        text = delta.get("content")
                        if text:
                            yield {"text": text}
                        finish = choice.get("finish_reason") or finish
        except httpx.HTTPError as error:
            raise ModelError(
                f"Can't reach the model at {self.base_url} ({type(error).__name__}). "
                "Check that the model server is running."
            ) from error
        yield {"finish": finish or "interrupted", "tokens": tokens}


# Best first, from tests of this app on real shops.
PREFERRED = ("qwen3-coder", "qwen3.5", "devstral", "qwen3", "gpt-oss", "qwen2.5-coder")


def best_of(names):
    """The default model. Cloud models can cost money, so they are never the default."""
    local = [name for name in names if not name.endswith("cloud")] or names
    for start in PREFERRED:
        for name in local:
            if name.startswith(start):
                return name
    return local[0]


async def choose_provider():
    """MODEL_BASE_URL and MODEL_NAME win, then a local Ollama, then the demo."""
    base_url, model = os.getenv("MODEL_BASE_URL"), os.getenv("MODEL_NAME")
    if os.getenv("DEMO") == "1":
        return DemoProvider()
    if base_url:
        if not model:
            raise SystemExit("Set MODEL_NAME as well as MODEL_BASE_URL.")
        return OpenAICompatibleProvider(base_url, model, os.getenv("MODEL_API_KEY", ""))
    try:
        async with httpx.AsyncClient(timeout=2) as client:
            data = (await client.get(f"{OLLAMA_URL}/models")).json()
        names = [entry["id"] for entry in data.get("data") or []]
    except (httpx.HTTPError, ValueError):
        names = []
    if model and model not in names:
        raise SystemExit(f"MODEL_NAME={model} is not in Ollama. Run: ollama pull {model}")
    if names:
        return OpenAICompatibleProvider(OLLAMA_URL, model or best_of(names))
    return DemoProvider()
