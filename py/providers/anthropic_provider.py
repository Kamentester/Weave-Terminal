"""
Anthropic (Claude) Python provider.
"""

import json
from typing import Generator
from .base import Provider, StreamEvent, run_provider_cli

try:
    import anthropic
except ImportError:
    anthropic = None


class AnthropicProvider(Provider):
    def __init__(self, api_key: str = "", base_url: str = "", **kwargs):
        if anthropic is None:
            raise ImportError("pip install anthropic")
        self.client = anthropic.Anthropic(
            api_key=api_key,
            base_url=base_url or None,
        )

    def stream_completion(
        self,
        messages: list[dict],
        tools: list[dict],
        model: str,
    ) -> Generator[StreamEvent, None, None]:

        # Extract system message (Anthropic requires it as a separate field)
        system_text = ""
        converted = []
        for msg in messages:
            if msg["role"] == "system":
                system_text = msg["content"]
            elif msg["role"] == "tool":
                converted.append({
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": msg.get("tool_call_id", ""),
                            "content": msg["content"],
                        }
                    ],
                })
            elif msg["role"] == "assistant" and msg.get("tool_calls"):
                content = []
                if msg.get("content"):
                    content.append({"type": "text", "text": msg["content"]})
                for tc in msg["tool_calls"]:
                    content.append({
                        "type": "tool_use",
                        "id": tc["id"],
                        "name": tc["name"],
                        "input": json.loads(tc.get("arguments", "{}")),
                    })
                converted.append({"role": "assistant", "content": content})
            else:
                converted.append({"role": msg["role"], "content": msg["content"]})

        kwargs: dict = {
            "model": model,
            "max_tokens": 16384,
            "messages": converted,
        }

        if system_text:
            kwargs["system"] = system_text

        if tools:
            kwargs["tools"] = [
                {
                    "name": t["name"],
                    "description": t.get("description", ""),
                    "input_schema": t.get("parameters", {}),
                }
                for t in tools
            ]

        try:
            # content_block_start carries the tool_use id; deltas reference the
            # block only by index. Track it so every argument delta carries its
            # call id instead of being attributed to the last started call.
            active_tool_id = ""
            with self.client.messages.stream(**kwargs) as stream:
                for event in stream:
                    if event.type == "content_block_start":
                        block = event.content_block
                        if block.type == "tool_use":
                            active_tool_id = block.id
                            yield StreamEvent(
                                type="tool_call_start",
                                tool_call_id=block.id,
                                tool_name=block.name,
                            )
                    elif event.type == "content_block_delta":
                        delta = event.delta
                        if delta.type == "text_delta":
                            yield StreamEvent(type="text", content=delta.text)
                        elif delta.type == "input_json_delta":
                            yield StreamEvent(
                                type="tool_call_delta",
                                tool_call_id=active_tool_id,
                                arguments_fragment=delta.partial_json,
                            )
                    elif event.type == "content_block_stop":
                        yield StreamEvent(type="tool_call_end", tool_call_id=active_tool_id)
                        active_tool_id = ""

            # Final message
            final = stream.get_final_message()
            if final.stop_reason:
                yield StreamEvent(type="done", finish_reason=final.stop_reason)
            if hasattr(final, "usage"):
                yield StreamEvent(
                    type="usage",
                    usage={
                        "input_tokens": final.usage.input_tokens,
                        "output_tokens": final.usage.output_tokens,
                    },
                )

        except Exception as e:
            yield StreamEvent(type="error", error=str(e))

        yield StreamEvent(type="done")


if __name__ == "__main__":
    run_provider_cli(AnthropicProvider)
