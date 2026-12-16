import type { Provider, ProviderKind, ProviderProfile } from "../core/types.js";
import { openaiProvider } from "./openai.js";
import { anthropicProvider } from "./anthropic.js";
import { ollamaProvider } from "./ollama.js";
import { codexProviderProfile, loadCodexCredentials } from "../core/codex_oauth.js";
import { codexProvider } from "./codex.js";

export function createProvider(profile: ProviderProfile): Provider {
  if (profile.kind === "codex" && !profile.api_key && !profile.api_key_env) {
    const endpoint = codexProviderProfile().base_url!;
    if (profile.base_url && profile.base_url !== endpoint) throw Error("ChatGPT sign-in requires the ChatGPT endpoint.");
    return {
      async *stream_completion(request) {
        const creds = await loadCodexCredentials();
        if (!creds?.api_key) throw Error("Sign in with ChatGPT again using weave --setup.");
        const provider = codexProvider({base_url:endpoint,api_key:creds.api_key,account_id:creds.account_id,
          model:profile.model,originator:"weave"});
        yield* provider.stream_completion(request);
      }
    };
  }
  const apiKey =
    profile.api_key ??
    (profile.api_key_env ? process.env[profile.api_key_env] : undefined);

  // Local providers with a base_url don't need an API key
  const isLocal = profile.base_url && (
    profile.base_url.includes("localhost") ||
    profile.base_url.includes("127.0.0.1") ||
    profile.base_url.includes("0.0.0.0")
  );

  if (!apiKey && !isLocal) {
    throw new Error(
      `No API key for provider "${profile.name}". Set api_key or api_key_env in config.`
    );
  }

  const key = apiKey ?? "";

  switch (profile.kind) {
    case "openai":
      return openaiProvider({
        api_key: key,
        base_url: profile.base_url,
        model: profile.model,
        max_tokens: profile.max_tokens,
      });

    case "anthropic":
      return anthropicProvider({
        api_key: key,
        base_url: profile.base_url,
        model: profile.model,
        max_tokens: profile.max_tokens,
      });

    case "google":
      return openaiProvider({
        api_key: key,
        base_url:
          profile.base_url ?? "https://generativelanguage.googleapis.com/v1beta/openai",
        model: profile.model,
        max_tokens: profile.max_tokens,
      });

    case "openrouter":
      return openaiProvider({
        api_key: key,
        base_url:
          profile.base_url ?? "https://openrouter.ai/api/v1",
        model: profile.model,
        max_tokens: profile.max_tokens,
      });

    case "ollama":
      return ollamaProvider({
        base_url: profile.base_url,
        model: profile.model,
        max_tokens: profile.max_tokens,
        num_ctx: profile.context_limit,
      });

    case "codex":
      return codexProvider({
        api_key: key,
        base_url: profile.base_url ?? "https://chatgpt.com/backend-api/",
        model: profile.model,
        account_id: profile.account_id,
        max_tokens: profile.max_tokens,
      });

    default:
      if (profile.base_url) {
        return openaiProvider({
          api_key: key,
          base_url: profile.base_url,
          model: profile.model,
          max_tokens: profile.max_tokens,
        });
      }
      throw new Error(
        `Unsupported provider kind: "${profile.kind}". For custom OpenAI-compatible providers, add a base_url to your config.`
      );
  }
}

export { openaiProvider } from "./openai.js";
export { anthropicProvider } from "./anthropic.js";
