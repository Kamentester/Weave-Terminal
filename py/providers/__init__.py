from .base import Provider, StreamEvent
from .openai_provider import OpenAIProvider
from .anthropic_provider import AnthropicProvider

PROVIDERS = {
    "openai": OpenAIProvider,
    "anthropic": AnthropicProvider,
}

def get_provider(name: str, **kwargs) -> Provider:
    cls = PROVIDERS.get(name)
    if not cls:
        raise ValueError(f"Unknown provider: {name}. Available: {list(PROVIDERS.keys())}")
    return cls(**kwargs)
