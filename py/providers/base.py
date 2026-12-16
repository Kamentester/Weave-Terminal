"""
Base provider interface for zero-ts-py Python backends.

Each provider implements stream_completion() and speaks JSON lines to stdout.
This lets TypeScript call Python providers via subprocess.
"""

import json
import sys
from abc import ABC, abstractmethod
from dataclasses import dataclass, field, asdict
from typing import Any, Generator


@dataclass
class StreamEvent:
    type: str  # text, tool_call_start, tool_call_delta, tool_call_end, usage, done, error
    content: str = ""
    tool_call_id: str = ""
    tool_name: str = ""
    arguments_fragment: str = ""
    usage: dict = field(default_factory=dict)
    error: str = ""
    finish_reason: str = ""

    def to_json(self) -> str:
        d = asdict(self)
        # Remove empty fields
        return json.dumps({k: v for k, v in d.items() if v})


class Provider(ABC):
    @abstractmethod
    def stream_completion(
        self,
        messages: list[dict],
        tools: list[dict],
        model: str,
    ) -> Generator[StreamEvent, None, None]:
        """Yield StreamEvent objects for a completion request."""
        ...


def run_provider_cli(provider_class: type[Provider]):
    """
    CLI entry point: reads JSON from stdin, calls provider, writes events to stdout.
    
    Usage:
        echo '{"messages": [...], "tools": [...], "model": "...", "config": {...}}' | python base.py
    """
    data = json.loads(sys.stdin.read())

    provider = provider_class(**data.get("config", {}))

    for event in provider.stream_completion(
        messages=data["messages"],
        tools=data.get("tools", []),
        model=data.get("model", ""),
    ):
        print(event.to_json(), flush=True)
