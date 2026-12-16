import { readFileSync, existsSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { codexProviderProfile } from "./codex_oauth.js";
import { homedir } from "os";
import type { ZeroConfig, ProviderProfile } from "./types.js";

const CONFIG_DIR = join(homedir(), ".config", "weave");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");
const PROJECT_CONFIG = "weave.config.json";

export function loadConfig(cwd: string): ZeroConfig {
  // 1. Try project config first; a malformed file falls through to the user
  // config and env defaults instead of suppressing them entirely.
  const projectPath = join(cwd, PROJECT_CONFIG);
  if (existsSync(projectPath)) {
    const parsed = parseConfig(projectPath);
    if (parsed) return parsed;
  }

  // 2. Try user config
  if (existsSync(CONFIG_FILE)) {
    const parsed = parseConfig(CONFIG_FILE);
    if (parsed) return parsed;
  }

  // 3. Return defaults — try env vars
  return defaultsFromEnv();
}

/** Parse a config file; null on read/parse failure so callers can fall through. */
function parseConfig(path: string): ZeroConfig | null {
  try {
    const raw = readFileSync(path, "utf-8");
    const config = JSON.parse(raw) as ZeroConfig;
    if (!Array.isArray(config.providers)) return null;
    for (const p of config.providers) {
      if (p.kind !== "codex") continue;
      if (!p.model || /^gpt-5\.4(?:-mini)?$/i.test(p.model)) p.model = codexProviderProfile().model;
      // Old user profiles copied a short-lived OAuth token into config.
      if (path === CONFIG_FILE && p.name === "Codex" && p.base_url === codexProviderProfile().base_url &&
          existsSync(join(CONFIG_DIR, "codex-token.json"))) {
        delete p.api_key;
        delete p.account_id;
      }
    }
    return config;
  } catch (err) {
    console.error(`Warning: failed to parse config at ${path}:`, err);
    return null;
  }
}

function defaultsFromEnv(): ZeroConfig {
  const providers: ProviderProfile[] = [];

  // Check for Codex credentials file
  const codexTokenPath = join(CONFIG_DIR, "codex-token.json");
  if (existsSync(codexTokenPath)) {
    try {
      const raw = readFileSync(codexTokenPath, "utf-8");
      const creds = JSON.parse(raw);
      if (creds.api_key) {
        const profile = codexProviderProfile();
        profile.model = process.env.WEAVE_MODEL || profile.model;
        providers.push(profile);
      }
    } catch {
      // ignore parse errors
    }
  }

  // Check for OpenAI key
  if (process.env.OPENAI_API_KEY) {
    providers.push({
      name: "openai",
      kind: "openai",
      api_key_env: "OPENAI_API_KEY",
      model: process.env.WEAVE_MODEL ?? "gpt-4o",
    });
  }

  // Check for Anthropic key
  if (process.env.ANTHROPIC_API_KEY) {
    providers.push({
      name: "anthropic",
      kind: "anthropic",
      api_key_env: "ANTHROPIC_API_KEY",
      model: process.env.WEAVE_MODEL ?? "claude-sonnet-4-20250514",
    });
  }

  // Check for Google key
  if (process.env.GOOGLE_API_KEY) {
    providers.push({
      name: "google",
      kind: "google",
      api_key_env: "GOOGLE_API_KEY",
      model: process.env.WEAVE_MODEL ?? "gemini-2.5-flash",
    });
  }

  return { providers };
}

export function saveConfig(config: ZeroConfig): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { encoding:"utf-8", mode:0o600 });
}

export function resolveProvider(
  config: ZeroConfig
): ProviderProfile {
  // Use active provider if set
  if (config.active_provider) {
    const found = config.providers.find(
      (p) => p.name === config.active_provider
    );
    if (found) return found;
  }

  // Use first available provider
  if (config.providers.length > 0) {
    return config.providers[0];
  }

  throw new Error(
    "No provider configured. Set OPENAI_API_KEY, ANTHROPIC_API_KEY, or GOOGLE_API_KEY, " +
    "or create ~/.config/weave/config.json"
  );
}
