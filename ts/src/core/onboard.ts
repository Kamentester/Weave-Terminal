import { style } from "../ui/theme.js";
import { Input } from "../ui/input.js";
import {
  loadUserProfile,
  saveUserProfile,
  createDefaultProfile,
  type UserProfile,
} from "./user_profile.js";
import { loadConfig, saveConfig } from "./config.js";
import {
  type ZeroConfig,
  type ProviderProfile,
  type ProviderKind,
} from "./types.js";

// ── helpers ──────────────────────────────────────────────────────────────────

async function detectOllama(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    const res = await fetch("http://localhost:11434/api/tags", {
      signal: controller.signal,
    });
    clearTimeout(timeout);
    return res.ok;
  } catch {
    return false;
  }
}

async function getOllamaModels(): Promise<string[]> {
  try {
    const res = await fetch("http://localhost:11434/api/tags");
    const data = await res.json() as { models?: { name: string }[] };
    return (data.models ?? []).map(m => m.name);
  } catch {
    return [];
  }
}

const API_KEY_INSTRUCTIONS: Record<string, string> = {
  chatgpt: [
    "For an OpenAI API connection, enter your API key.",
    "",
    "How to get one:",
    "  1. Open https://platform.openai.com/api-keys in your browser",
    "  2. Sign in or create an account",
    "  3. Click 'Create new key'",
    "  4. Copy the key and paste it below",
  ].join("\n"),
  claude: [
    "Claude needs an API key.",
    "",
    "How to get one:",
    "  1. Open https://console.anthropic.com/settings/keys in your browser",
    "  2. Sign in or create an account",
    "  3. Click 'Create Key'",
    "  4. Copy the key and paste it below",
  ].join("\n"),
  openrouter: [
    "OpenRouter gives you access to many AI models with one account.",
    "",
    "How to get a key:",
    "  1. Open https://openrouter.ai/keys in your browser",
    "  2. Sign in or create an account",
    "  3. Click 'Create Key'",
    "  4. Copy the key and paste it below",
  ].join("\n"),
};

// ── main conversation ────────────────────────────────────────────────────────

export class OnboardWizard {
  private input: Input;
  private profile: UserProfile;
  private config: ZeroConfig;
  private force: boolean;

  constructor(force = false) {
    this.force = force;
    this.input = new Input();
    this.profile = loadUserProfile() ?? createDefaultProfile();
    this.config = loadConfig(process.cwd());
  }

  async run(): Promise<{ profile: UserProfile; config: ZeroConfig }> {
    this.sayHi();

    if (this.profile.name) {
      console.log(
        `${style.muted(`looks like we already met. you told me to call you ${style.accent(this.profile.name)}.`)}`
      );
      console.log();
      const keep = await this.input.select(
        ["no, keep it as is", "yes, let me change something"],
        "want to change anything?"
      );
      if (keep === 1) {
        console.log();
        await this.chitchat();
      }
    } else {
      await this.chitchat();
    }

    await this.askAboutModel();
    await this.persist();

    this.sayBye();
    return { profile: this.profile, config: this.config };
  }

  private sayHi(): void {
    console.log();
    console.log(`${style.logo("weave")}`);
    console.log();
    console.log(
      `${style.text("hey. before we start, a few quick things so I can be useful to you.")}`
    );
    console.log(
      `${style.muted("answer in your own words. press Enter to skip anything.")}`
    );
    console.log(
      `${style.muted("if I get something wrong later, just correct me and I'll remember.")}`
    );
    console.log();
  }

  private sayBye(): void {
    console.log();
    console.log(`${style.ok("✓")} saved. we can change any of this later, or just by talking to me.`);
    if (this.profile.name) {
      console.log(`${style.muted(`talk soon, ${style.accent(this.profile.name)}.`)}`);
    }
  }

  // ── chitchat: who are you, how should I talk ──────────────────────────────

  private async chitchat(): Promise<void> {
    // Identity comes first. Do not lead setup with tone or language: those
    // answers are only useful once both sides of the conversation are named.
    if (this.force || !this.profile.agent_name || this.profile.agent_name === "weave") {
      console.log(
        `${style.muted("first. do you have a name for me? I'm 'weave' but you can call me whatever you like.")}`
      );
      const agentAnswer = await this.input.prompt();
      if (agentAnswer) this.profile.agent_name = agentAnswer;
      console.log();
    }

    if (this.force || !this.profile.name) {
      console.log(`${style.muted("and what should I call you?")}`);
      const userAnswer = await this.input.prompt();
      if (userAnswer) {
        this.profile.name = userAnswer;
        console.log(`${style.muted(`nice to meet you, ${style.accent(userAnswer)}.`)}`);
      } else {
        console.log(`${style.muted("ok, I'll just say 'you'.")}`);
      }
      console.log();
    }

    console.log(
      `${style.muted("how should I talk? quick and direct, or more relaxed and detailed?")}`
    );
    const styleAns = await this.input.prompt();
    if (styleAns) this.profile.working_style = styleAns;

    console.log();
    console.log(
      `${style.muted("and any language preference? (e.g. British English, French, Bahasa Indonesia)")}`
    );
    const lang = await this.input.prompt();
    if (lang) this.profile.language = lang;
    console.log();
  }

  // ── model: which AI are we talking to ─────────────────────────────────────

  private async askAboutModel(): Promise<void> {
    if (this.config.providers.length > 0 && !this.force) return;

    const hasOllama = await detectOllama();

    // Ordered by likelihood for non-technical users.
    // Ollama first if running (free, local, no key needed).
    // Offer subscription sign-in before hosted API keys.
    // Then Claude.
    // Then custom (local OpenAI-compatible server).
    // Then skip.
    const options: string[] = [];
    const providerTypes: string[] = [];
    if (hasOllama) {
      options.push("Ollama (running on your computer)");
      providerTypes.push("ollama");
    }
    options.push(
      "Sign in with ChatGPT",
      "OpenRouter (one key, many models)",
      "OpenAI API key",
      "Claude (Anthropic)",
      "Custom server (OpenAI-compatible, like a local one)",
      "Skip (I'll set this up later)"
    );
    providerTypes.push("chatgpt", "openrouter", "openai", "claude", "custom", "skip");

    const choice = await this.input.select(options, "which AI would you like me to talk to?");
    if (choice === -1) {
      console.log(`${style.muted("ok, you can set one up later with `weave --setup`.")}`);
      return;
    }

    const selected = providerTypes[choice];
    if (!selected || selected === "skip") {
      console.log(`${style.muted("ok, you can set one up later with `weave --setup`.")}`);
      return;
    }

    const provider = await this.configureProvider(selected);
    if (provider) {
      const idx = this.config.providers.findIndex(p => p.name === provider.name);
      if (idx !== -1) {
        this.config.providers[idx] = provider;
      } else {
        this.config.providers.push(provider);
      }
      this.config.active_provider = provider.name;
    }
  }

  // ── provider configuration ───────────────────────────────────────────────

  private async configureProvider(type: string): Promise<ProviderProfile | null> {
    switch (type) {
      case "ollama": return this.configureOllama();
      case "openrouter": return this.configureHosted("openrouter");
      case "chatgpt": return this.configureChatGPT();
      case "openai": return this.configureHosted("chatgpt");
      case "claude": return this.configureHosted("claude");
      case "custom": return this.configureCustomProvider();
      default: return null;
    }
  }

  private async configureOllama(): Promise<ProviderProfile> {
    const models = await getOllamaModels();
    let model = models[0] ?? "llama3";
    if (models.length > 1) {
      const choice = await this.input.select(models, "which model?");
      if (choice >= 0) model = models[choice];
    }
    return {
      name: "Ollama",
      kind: "ollama" as ProviderKind,
      base_url: "http://localhost:11434",
      api_key: "ollama",
      model,
    };
  }

  private async configureChatGPT(): Promise<ProviderProfile | null> {
    const { startCodexOAuth, codexProviderProfile } = await import("./codex_oauth.js");
    try {
      await startCodexOAuth();
      const profile = codexProviderProfile();
      console.log(style.muted("Connected to ChatGPT. Use /model to choose a model."));
      return profile;
    } catch {
      console.log(style.muted("Sign-in did not finish. Run weave --setup to try again."));
      return null;
    }
  }

  /**
   * Shared key prompt. The key is always optional: press Enter to defer
   * and set it later via the env var or `weave --setup`.
   */
  private async promptApiKey(
    kind: "openrouter" | "claude" | "chatgpt"
  ): Promise<{ key: string; envVar: string; fromEnv: boolean }> {
    const envVar: Record<string, string> = {
      chatgpt: "OPENAI_API_KEY",
      claude: "ANTHROPIC_API_KEY",
      openrouter: "OPENROUTER_API_KEY",
    };
    const env = envVar[kind];
    const existing = process.env[env];

    if (existing) {
      console.log(
        `${style.muted(`found ${style.accent(env)} in your environment, using that.`)}`
      );
      return { key: existing, envVar: env, fromEnv: true };
    }

    console.log(
      `${style.muted("(press Enter to skip — set it later via the env var or `weave --setup`)")}`
    );
    const key = (await this.input.password("paste your key: ")).trim();
    return { key, envVar: env, fromEnv: false };
  }

  /**
   * Build a hosted-provider profile from a kind and an optional key.
   * Env-sourced and missing keys are recorded as `api_key_env` (resolved at
   * call time, never written to disk); a pasted key is stored inline.
   */
  private buildHostedProfile(
    kind: "openrouter" | "claude" | "chatgpt",
    key: string,
    envVar: string,
    fromEnv: boolean
  ): ProviderProfile {
    const baseUrl =
      kind === "claude"
        ? undefined
        : kind === "openrouter"
          ? "https://openrouter.ai/api/v1"
          : "https://api.openai.com/v1";

    const profile: ProviderProfile = {
      name: kind === "chatgpt" ? "ChatGPT" : kind === "claude" ? "Claude" : "OpenRouter",
      kind: kind === "claude" ? "anthropic" : "openai",
      base_url: baseUrl,
      // Sensible default per provider. The user can change this later with /models.
      model:
        kind === "openrouter"
          ? "openrouter/free"
          : kind === "chatgpt"
            ? "gpt-4o-mini"
            : "claude-sonnet-4-20250514",
    };

    if (fromEnv) {
      profile.api_key_env = envVar;
    } else if (key) {
      profile.api_key = key;
      process.env[envVar] = key;
    } else {
      // Defer: resolve from the env var at call time.
      profile.api_key_env = envVar;
    }

    const deferred = !key && !fromEnv;
    console.log(
      `${style.muted(
        `ok, using ${style.accent(profile.name)} with ${style.accent(profile.model)}.` +
        (deferred
          ? ` set the key via ${style.accent(envVar)} or \`weave --setup\` when ready.`
          : "") +
        " change the model later with /models."
      )}`
    );
    return profile;
  }

  private async configureHosted(
    kind: "openrouter" | "claude" | "chatgpt"
  ): Promise<ProviderProfile> {
    const instructions = API_KEY_INSTRUCTIONS[kind];
    if (instructions) {
      console.log();
      console.log(instructions);
      console.log();
    }
    const { key, envVar, fromEnv } = await this.promptApiKey(kind);
    return this.buildHostedProfile(kind, key, envVar, fromEnv);
  }

  private async configureCustomProvider(): Promise<ProviderProfile | null> {
    console.log();
    console.log(
      `${style.muted("what's the server address? (e.g. http://localhost:11434/v1)")}`
    );
    const url = (await this.input.prompt()).trim();
    if (!url) {
      console.log(`${style.muted("ok, no server set up.")}`);
      return null;
    }

    const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(url);

    let key = "";
    if (isLocal) {
      console.log(`${style.muted("(local server — no key needed.)")}`);
    } else {
      console.log();
      const needKey = await this.input.select(
        ["no, it doesn't need one", "yes, it needs a key"],
        "does this server require an API key?"
      );
      if (needKey === 1) {
        key = (await this.input.password("paste your key: ")).trim();
      }
    }

    console.log();
    console.log(`${style.muted("which model? (press Enter for 'default')")}`);
    const model = (await this.input.prompt()).trim() || "default";

    console.log();
    console.log(`${style.muted("name for this provider:")}`);
    const name = (await this.input.prompt()).trim();

    const profile: ProviderProfile = {
      name: name || "custom",
      kind: "custom" as ProviderKind,
      base_url: url,
      model,
    };
    if (key) profile.api_key = key;
    return profile;
  }

  // ── persist + close ────────────────────────────────────────────────────────

  private async persist(): Promise<void> {
    saveUserProfile(this.profile);
    if (this.config.providers.length > 0) {
      saveConfig(this.config);
    }
  }

  close(): void {
    this.input.close();
  }
}

// ── public façade ────────────────────────────────────────────────────────────

export async function ensureOnboard(force = false): Promise<{
  profile: UserProfile;
  config: ZeroConfig;
}> {
  const existingProfile = loadUserProfile();
  const existingConfig = loadConfig(process.cwd());

  const hasProfile = !!existingProfile;
  const hasConfig = existingConfig.providers.length > 0;
  if (hasProfile && hasConfig && !force) {
    return { profile: existingProfile!, config: existingConfig };
  }

  if (!process.stdin.isTTY) {
    if (!existingProfile) saveUserProfile(createDefaultProfile());
    return {
      profile: existingProfile ?? createDefaultProfile(),
      config: existingConfig,
    };
  }

  // Clear the screen completely before launching the wizard
  console.clear();

  const wizard = new OnboardWizard(force);
  try {
    return await wizard.run();
  } finally {
    wizard.close();
  }
}
