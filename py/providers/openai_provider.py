"""
OpenAI-compatible Python provider.
Can be used as a subprocess backend or imported directly.
"""

import json
from typing import Generator
from .base import Provider, StreamEvent, run_provider_cli

try:
    from openai import OpenAI
except ImportError:
    OpenAI = None


class OpenAIProvider(Provider):
    def __init__(self, api_key: str = "", base_url: str = "", **kwargs):
        if OpenAI is None:
            raise ImportError("pip install openai")
        self.client = OpenAI(
            api_key=api_key,
            base_url=base_url or None,
        )

    def stream_completion(
        self,
        messages: list[dict],
        tools: list[dict],
        model: str,
    ) -> Generator[StreamEvent, None, None]:

        kwargs: dict = {
            "model": model,
            "messages": messages,
            "stream": True,
        }

        if tools:
            kwargs["tools"] = [
                {
                    "type": "function",
                    "function": {
                        "name": t["name"],
                        "description": t.get("description", ""),
                        "parameters": t.get("parameters", {}),
                    },
                }
                for t in tools
            ]

        try:
            stream = self.client.chat.completions.create(**kwargs)

            # OpenAI streams the tool_call id only in the first chunk; later
            # chunks carry just an index. Track index -> id and stamp every
            # delta so the assembler never misattributes fragments between
            # parallel calls.
            active_tool_ids = {}
            for chunk in stream:
                choice = chunk.choices[0] if chunk.choices else None
                if not choice:
                    continue

                delta = choice.delta

                # Text content
                if delta and delta.content:
                    yield StreamEvent(type="text", content=delta.content)

                # Tool calls
                if delta and delta.tool_calls:
                    for tc in delta.tool_calls:
                        if tc.id:
                            active_tool_ids[tc.index] = tc.id
                            if tc.function and tc.function.name:
                                yield StreamEvent(
                                    type="tool_call_start",
                                    tool_call_id=tc.id,
                                    tool_name=tc.function.name,
                                )
                        call_id = active_tool_ids.get(tc.index, "")
                        if tc.function and tc.function.arguments:
                            yield StreamEvent(
                                type="tool_call_delta",
                                tool_call_id=call_id,
                                arguments_fragment=tc.function.arguments,
                            )

                # Finish
                if choice.finish_reason:
                    for call_id in active_tool_ids.values():
                        yield StreamEvent(type="tool_call_end", tool_call_id=call_id)
                    yield StreamEvent(type="done", finish_reason=choice.finish_reason)

                # Usage
                if hasattr(chunk, "usage") and chunk.usage:
                    yield StreamEvent(
                        type="usage",
                        usage={
                            "input_tokens": chunk.usage.prompt_tokens or 0,
                            "output_tokens": chunk.usage.completion_tokens or 0,
                        },
                    )

        except Exception as e:
            yield StreamEvent(type="error", error=str(e))

        yield StreamEvent(type="done")


if __name__ == "__main__":
    run_provider_cli(OpenAIProvider)
