#!/usr/bin/env node

import { loadConfig, resolveProvider, saveConfig } from "./core/config.js";
import { chooseModel, recentDialogue, recoveryChoice, reviewLearning } from "./core/terminal_session.js";
import { agentLoop } from "./core/loop.js";
import { listSessionLogs } from "./core/recall.js";
import { Continuity } from "./core/continuity.js";
import { createProvider } from "./providers/index.js";
import { SKILL_GEN_MAX_TOKENS } from "./core/skill_gates.js";
import { createDefaultRegistry, registerMcpTools } from "./tools/index.js";
import { composeRuntime } from "./core/compose.js";
import type { Tool } from "./core/types.js";
import { HookRegistry } from "./hooks/registry.js";
import { registerBuiltins } from "./hooks/builtins.js";
import { loadShellHooks } from "./hooks/shell.js";
import type { PreLlmCallArgs } from "./hooks/types.js";
import { Input } from "./ui/input.js";
import { Renderer } from "./ui/render.js";
import { Layout } from "./ui/layout.js";
import { style } from "./ui/theme.js";
import { ensureOnboard } from "./core/onboard.js";
import { loadUserProfile } from "./core/user_profile.js";
import {
  formatApprovalCard,
  renderApprovalCard,
  formatRecoveryCard,
  renderRecoveryCard,
  renderDelegationSetting,
  stateLabel,
  type OperatorState,
  type DelegationSetting,
} from "./core/operator_surface.js";
import { loadRunState } from "./core/run_state.js";
import { detectAttention } from "./core/attention.js";
import { existsSync } from "fs";
import { dirname, join } from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import type { Message, ToolCall, ToolResult, ThinkingEffort } from "./core/types.js";
import { createRuntimePaths } from "./core/runtime_paths.js";
import { JobStore } from "./core/job_store.js";
import { Mailbox } from "./core/mailbox.js";
import type { BannerEvent } from "./core/banners.js";
import { executeScheduleCommand } from "./core/schedule_commands.js";
import { executeLearningCommand } from "./core/learning_commands.js";
import { deliverLiveState } from "./core/live_state.js";

// ── Simple renderer for default (non-verbose) mode ───────────────────────────
class SimpleRenderer {
  private output: string[] = [];

  banner() {}
  userMessage() {}
  responseStart() {}
  streamText(chunk: string) {
    this.output.push(chunk);
    process.stdout.write(chunk);
  }
  streamEnd() { process.stdout.write("\n"); }
  toolCallStart() {}
  toolCallResult() {}
  compactToolLine() {}
  toggleLastToolExpansion() {}
  turnEnd() {}
  done(turns: number, stopReason?: string) {
    if (stopReason && stopReason !== "stop") {
      process.stderr.write(`[${stopReason}]\n`);
    }
  }
  error(message: string) { console.error(`error: ${message}`); }
  banners() {}
  info() {}
  updateStatus() {}
  setAgentName() {}
  setShowThinking() {}
  setThinkingLevel() {}
  permissionPrompt() { return ""; }
  getOutput() { return this.output.join(""); }
  getLayoutInfo() { return { chatBudget: 20, inputLines: 8, maxMenuLines: 15 }; }
}

// ── JSON renderer for --json mode ────────────────────────────────────────────
class JsonRenderer {
  private write(event: Record<string, unknown>) {
    process.stdout.write(JSON.stringify(event) + "\n");
  }
  banner() { this.write({ type: "start" }); }
  userMessage(text: string) { this.write({ type: "user", text }); }
  responseStart() {}
  streamText(chunk: string) { this.write({ type: "text", content: chunk }); }
  streamEnd() {}
  toolCallStart(call: ToolCall) { this.write({ type: "tool", name: call.name }); }
  toolCallResult(result: ToolResult) { this.write({ type: "tool_result", status: result.status }); }
  compactToolLine() {}
  toggleLastToolExpansion() {}
  turnEnd() {}
  done(turns: number, stopReason?: string) { this.write({ type: "done", turns, stop_reason: stopReason }); }
  error(message: string) { this.write({ type: "error", message }); }
  banners() {}
  info() {}
  updateStatus() {}
  setAgentName() {}
  setShowThinking() {}
  setThinkingLevel() {}
  permissionPrompt() { return ""; }
  getLayoutInfo() { return { chatBudget: 20, inputLines: 8, maxMenuLines: 15 }; }
}

type RendererInstance = Renderer | SimpleRenderer | JsonRenderer;

// Track layout for cleanup
let activeLayout: Layout | null = null;

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const cwd = process.cwd();
  const args = process.argv.slice(2);

  // Parse flags — boolean flags don't consume the next arg
  const BOOLEAN_FLAGS = new Set(["x", "json", "debug", "help", "models", "setup", "onboard", "init-agent", "uninstall"]);
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--") || args[i] === "-x") {
      const key = args[i].startsWith("--") ? args[i].slice(2) : "x";
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = "true";
      } else {
        const next = args[i + 1];
        if (next && !next.startsWith("-")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = "true";
        }
      }
    } else {
      positional.push(args[i]);
    }
  }

  if (flags.help) { printHelp(); process.exit(0); }
  if (args[0] === "--skill-cli") {
    if (args.length !== 2 || process.stdin.isTTY) throw Error("Pipe text to weave --skill-cli NAME");
    if (process.env.WEAVE_MANAGED_HOME && (process.env.HOME !== process.env.WEAVE_MANAGED_HOME ||
        cwd !== join(process.env.WEAVE_MANAGED_HOME,"workspace"))) throw Error("Wrong managed workspace");
    const { runCli } = await import("./core/skill_cli.js");
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 65536) throw Error("Input limit");
      chunks.push(chunk);
    }
    process.stdout.write(runCli(cwd,args[1],Buffer.concat(chunks).toString("utf8")).output);
    return;
  }

  if (flags.uninstall || positional[0] === "uninstall") {
    runUninstall();
  }

  const headless = !!flags.x;
  const jsonMode = !!flags.json;

  // Models command
  if (flags.models) {
    const tmpInput = new Input();
    await listModels(cwd, process.stdin.isTTY ? (o, h, a) => tmpInput.select(o, h, a) : undefined);
    tmpInput.close();
    process.exit(0);
  }

  // Onboarding — runs first, before provider config
  if (flags.onboard) {
    await ensureOnboard(true);
    // Fall through to the REPL instead of exiting
  }

  // Provider/profile setup as a standalone command.
  if (flags.setup) {
    await ensureOnboard(true);
    process.exit(0);
  }

  // Init agent template
  if (flags["init-agent"]) {
    const { scaffoldAgentTemplate, formatScaffoldResult } = await import("./core/agent_template.js");
    console.log("\nScaffolding agent template...\n");
    const result = scaffoldAgentTemplate(cwd);
    console.log(formatScaffoldResult(result));
    console.log("\nDone. Edit .weave/kernel.md and .weave/persona.md to customise your agent.");
    process.exit(0);
  }

  if (process.env.WEAVE_MANAGED_HOME) {
    const home = process.env.WEAVE_MANAGED_HOME;
    if (process.env.HOME !== home || cwd !== join(home,"workspace")) {
      throw Error("Weave could not open its managed workspace.");
    }
    process.umask(0o077);
    if (!existsSync(join(cwd,".weave","kernel.md"))) {
      const { scaffoldAgentTemplate } = await import("./core/agent_template.js");
      scaffoldAgentTemplate(cwd);
    }
  }

  // Run the unified onboarding conversation (profile + provider).
  // It's a no-op if both are already configured.
  await ensureOnboard(false);

  // Load the config (now guaranteed to have at least one provider, or
  // the user chose to skip).
  let config = loadConfig(cwd);
  if (config.providers.length === 0) {
    console.error("no AI model configured. run `weave --setup` to add one.");
    process.exit(1);
  }

  // Shared input handler. created early for prompts/permission
  const input = new Input();

  // Auto-scaffold .weave/ if missing (first run in a new folder)
  if (!existsSync(join(cwd, ".weave")) && process.stdin.isTTY) {
    const readline = await import("readline");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise<string>(r =>
      rl.question(`\n${style.accent("?")} Set up Weave in this folder? (Y/n) `, a => { rl.close(); r(a.trim()); })
    );
    if (answer.toLowerCase() !== "n") {
      const { scaffoldAgentTemplate, formatScaffoldResult } = await import("./core/agent_template.js");
      const result = scaffoldAgentTemplate(cwd);
      console.log(formatScaffoldResult(result));
      console.log(`${style.muted("Edit .weave/kernel.md and .weave/persona.md to customise me.")}`);
    }
    console.log();
  }

  if (flags.provider) config.active_provider = flags.provider;
  let providerProfile = { ...resolveProvider(config) };
  if (flags.model) providerProfile.model = flags.model;

  const userProfile = loadUserProfile();
  let agentName = userProfile?.agent_name || "weave";

  // Pick renderer — default is TUI, -x is headless
  let ui: RendererInstance;
  if (jsonMode) {
    ui = new JsonRenderer();
  } else if (headless) {
    ui = new SimpleRenderer();
  } else {
    const layout = new Layout();
    activeLayout = layout;
    input.setLayout(layout);
    ui = new Renderer(layout);
  }

  // Wake word
  if (positional.length > 0 && positional[0].toLowerCase() === agentName.toLowerCase()) {
    const wakePrompt = positional.slice(1).join(" ");
    if (wakePrompt) {
      if (activeLayout) activeLayout.init();
      await runOnce(wakePrompt, providerProfile, cwd, ui, agentName);
      if (activeLayout) { activeLayout.cleanup(); activeLayout = null; }
      return;
    }
    positional.shift();
  }

  const prompt = positional.join(" ");
  if (prompt) {
    if (activeLayout) activeLayout.init();
    await runOnce(prompt, providerProfile, cwd, ui, agentName);
    if (activeLayout) { activeLayout.cleanup(); activeLayout = null; }
    return;
  }

  // Headless mode without a prompt — read from stdin
  if (headless) {
    if (!process.stdin.isTTY) {
      // Piped input: read all of stdin
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) {
        chunks.push(chunk);
      }
      const piped = Buffer.concat(chunks).toString("utf-8").trim();
      if (piped) {
        if (activeLayout) activeLayout.init();
        await runOnce(piped, providerProfile, cwd, ui, agentName);
        if (activeLayout) { activeLayout.cleanup(); activeLayout = null; }
        return;
      }
    }
    console.error("error: interactive mode not available in headless mode (-x)");
    console.error("usage: weave \"your prompt\" or echo \"prompt\" | weave -x");
    process.exit(1);
  }

  let provider: any;
  try {
    provider = createProvider(providerProfile);
  } catch (err: any) {
    if (process.stdin.isTTY) {
      console.warn(`\n⚠️  ${err.message}`);
      console.log("Let's configure your provider now.\n");
      await ensureOnboard(true);
      try {
        config = loadConfig(cwd);
        const updatedProfile = resolveProvider(config);
        provider = createProvider(updatedProfile);
        providerProfile = { ...updatedProfile };
      } catch (retryErr: any) {
        console.error(`error: ${retryErr.message}`);
        process.exit(1);
      }
    } else {
      console.error(`error: ${err.message}`);
      process.exit(1);
    }
  }
  // Connect MCP servers if configured (fetched first so composition can
  // declare them under the mcp owner in one pass)
  let mcpTools: Tool[] = [];
  if (config.mcp_servers && config.mcp_servers.length > 0) {
    try {
      const { connectAllMcpServers } = await import("./core/mcp.js");
      mcpTools = await connectAllMcpServers(config.mcp_servers);
    } catch (err) {
      console.error(`[mcp] Failed to connect MCP servers: ${err instanceof Error ? err.message : err}`);
    }
  }

  const { registry, hooks, graph: capabilityGraph } = composeRuntime(cwd, {
    mcpTools,
    shellHooks: (config as any).hooks,
  });

  // Set up interactive permission handler for dangerous tools
  registry.setPermissionHandler(async (req) => {
    ui.info(stateLabel("awaiting-approval"));
    const card = formatApprovalCard(req.toolName, req.args);
    const cardText = renderApprovalCard(card);

    // Self-edit: weave is modifying its own code.
    if (req.isSelfEdit && req.filePath) {
      const shortPath = req.filePath.replace(process.env.HOME ?? "", "~");
      const choice = await input.select(
        ["Allow once", "No"],
        `weave wants to modify its own code: ${shortPath}\n${cardText}`,
      );
      if (choice === 0) return "allow-once";
      return "deny";
    }
    // Bash: show the command and offer session-level allow
    if (req.toolName === "bash") {
      const choice = await input.select(
        ["Allow once", "Allow bash this session", "No"],
        `${card.action}: ${card.target}\n${cardText}`,
      );
      if (choice === 0) return "allow-once";
      if (choice === 1) return "allow-session";
      return "deny";
    }
    // Other prompt tools (write_file, edit_file, web_fetch, etc.)
    const choice = await input.select(
      ["Allow once", `Allow ${req.toolName} this session`, "No"],
      `${card.action}: ${card.target}\n${cardText}`,
    );
    if (choice === 0) return "allow-once";
    if (choice === 1) return "allow-session";
    return "deny";
  });

  const maxTurns = parseInt(flags["max-turns"] ?? "25", 10);

  // Slash command definitions for the selector
  const SLASH_COMMANDS: Array<{ name: string; description: string; action: string }> = [
    { name: "/help", description: "Show available commands", action: "/help" },
    { name: "/schedule", description: "Create and inspect scheduled jobs", action: "/schedule" },
    { name: "/banners", description: "Show recent state banners", action: "/banners" },
    { name: "/quit", description: "Exit weave", action: "/quit" },
    { name: "/new", description: "Start a fresh session", action: "/new" },
    { name: "/resume", description: "Import recent legacy conversation", action: "/resume" },
    { name: "/context", description: "Show context budget and session details", action: "/context" },
    { name: "/compact", description: "Keep the two latest exchanges in context", action: "/compact" },
    { name: "/model", description: "Search and switch models", action: "/models" },
    { name: "/provider", description: "Switch provider (arrow-key select)", action: "/provider" },
    { name: "/config", description: "Show current config", action: "/config" },
    { name: "/onboard", description: "Set up user profile", action: "/onboard" },
    { name: "/memory", description: "Show memory entries", action: "/memory" },
    { name: "/rules", description: "Show, add, or remove rules", action: "/rules" },
    { name: "/persona", description: "Show or change persona (name, tone)", action: "/persona" },
    { name: "/lint", description: "Run memory linter", action: "/lint" },
    { name: "/skills", description: "List loaded skills", action: "/skills" },
    { name: "/capabilities", description: "Show the capability graph", action: "/capabilities" },
    { name: "/create-skill", description: "Create a new skill", action: "/create-skill" },
    { name: "/learn", description: "Show observations or rollback refinements", action: "/learn" },
    { name: "/route", description: "Classify a prompt", action: "/route" },
    { name: "/tools", description: "Toggle tool transcript (on/off)", action: "/tools" },
    { name: "/thinking", description: "Select thinking effort (off/low/medium/high/max)", action: "/thinking" },
    { name: "/init-agent", description: "Scaffold .weave/ agent template", action: "/init-agent" },
    { name: "/improve", description: "Score directive files (kernel, persona, skills)", action: "/improve" },
    { name: "/delegation", description: "Toggle subagent delegation (on/off)", action: "/delegation" },
  ];

  let running = true;
  let showToolTranscript = true;
  let showThinking: ThinkingEffort = providerProfile.thinking_effort ?? "medium";

  // When thinking is off, tell the model not to emit reasoning blocks.
  hooks.on("pre_llm_call", (args: PreLlmCallArgs) => {
    if (showThinking) return;
    if (args.source === "extension" || args.source === "command") return;
    return {
      context:
        "[Weave directive] Do not emit thinking, reasoning, or analysis blocks. " +
        "Do not use <|channel|>thought, <:think>, <thinking>, <reasoning>, or any " +
        "similar delimiters. Respond directly.",
    };
  }, { id: "thinking-suppress", priority: 2 });
  process.on("SIGINT", () => {
    if (activeLayout) { activeLayout.cleanup(); activeLayout = null; }
    running = false;
  });

  const activate = (next: typeof providerProfile) => {
    const replacement = createProvider(next);
    if (providerProfile.name !== next.name || providerProfile.kind !== next.kind ||
        providerProfile.base_url !== next.base_url || providerProfile.account_id !== next.account_id) rotateSession(next);
    providerProfile = { ...next };
    provider = replacement;
    ui.updateStatus(next.model, 0);
  };

  // Slash command executor — used by both the slash callback and post-submit handling
  const execSlashCommand = async (cmd: string): Promise<boolean> => {
    if (cmd === "/quit" || cmd === "/exit" || cmd === "/q") return false;
    if (cmd === "/help" || cmd === "/h") { printSlashHelp(); return true; }
    if (cmd === "/schedule" || cmd.startsWith("/schedule ")) {
      const store = new JobStore(createRuntimePaths(cwd).jobsFile);
      try {
        const result = executeScheduleCommand(store, cmd.slice("/schedule".length).trim());
        for (const line of result.lines) console.log(line);
        if (typeof (ui as any).banners === "function" && result.banners.length > 0) (ui as any).banners(result.banners);
      } catch (error) { ui.error(error instanceof Error ? error.message : String(error)); }
      return true;
    }
    if (cmd === "/banners") {
      const mailbox = new Mailbox(createRuntimePaths(cwd).mailboxFile);
      const messages = mailbox.drain();
      if (typeof (ui as any).banners === "function") (ui as any).banners(messages.map((message) => ({ kind: message.kind as BannerEvent["kind"], title: message.title, detail: message.body, priority: message.priority, at: message.createdAt })));
      return true;
    }
    if (cmd === "/new" || cmd === "/clear") {
      rotateSession();
      if (activeLayout) activeLayout.clearConversation();
      return true;
    }
    if (cmd === "/context") {
      const s=continuity.status();
      ui.info(`${s.exchanges} exchanges · ${s.rollovers} rollovers · `+
        (s.inputBudget ? `last input ~${s.estimatedInput}/${s.inputBudget} tokens` : "no request yet")+
        (s.checkpoint ? " · "+s.checkpoint : ""));
      return true;
    }
    if (cmd === "/compact") {
      continuity.compact();
      conversation=continuity.history();
      ui.info("Recent exchanges retained. Earlier text stays searchable.");
      return true;
    }
    if (cmd === "/resume") {
      if (conversation.length || loadRunState(cwd)) {
        ui.info("Finish the current work or start a new session before restoring a conversation.");
        return true;
      }
      const history = recentDialogue(cwd);
      if (!history.length) { ui.info("No completed conversation to resume."); return true; }
      const label = "Resume " + history.length/2 + " recent exchanges with " + providerProfile.name + "?";
      if (await input.select(["Leave closed", "Resume"], label) === 1) {
        for (let i=0;i<history.length;i+=2) {
          continuity.save(continuity.head.id,"legacy-"+i,history.slice(i,i+2),true);
        }
        conversation = continuity.history();
        ui.info("Conversation restored. You can continue where you left off.");
      }
      return true;
    }
    if (cmd === "/models" || cmd === "/model" || cmd.startsWith("/model ")) {
      const value = cmd.startsWith("/model ") ? cmd.slice(7).trim() : "";
      const next = value ? chooseModel(providerProfile,value) :
        await listModels(cwd, (o,h,a)=>input.select(o,h,a,"model"), providerProfile);
      if (!next) return true;
      const updated = { ...providerProfile, model:next };
      activate(updated);
      const entry = config.providers.find(p=>p.name===updated.name);
      if (entry) entry.model=next;
      config.active_provider=updated.name;
      if (!existsSync(join(cwd,"weave.config.json"))) saveConfig(config);
      ui.info("Model: " + next);
      return true;
    }
    if (cmd === "/provider" || cmd.startsWith("/provider ")) {
      const name=cmd.slice(9).trim();
      const index=name ? config.providers.findIndex(p=>p.name.toLowerCase()===name.toLowerCase()) :
        await input.select(config.providers.map(p=>p.name+" ["+p.model+"]"),"Providers",
          Math.max(0,config.providers.findIndex(p=>p.name===providerProfile.name)));
      const found=config.providers[index];
      if (!found) { if(name) ui.info("Unknown provider: "+name); return true; }
      activate(found);
      config.active_provider=found.name;
      if (!existsSync(join(cwd,"weave.config.json"))) saveConfig(config);
      ui.info("Provider: "+found.name);
      return true;
    }
    if (cmd === "/memory" || cmd.startsWith("/memory ")) {
      const domain = cmd.replace("/memory", "").trim() || undefined;
      const { listMemory } = await import("./core/memory.js");
      const entries = listMemory(cwd, domain as any);
      if (entries.length === 0) { console.log(domain ? `No memory in domain: ${domain}` : "No memory entries yet."); }
      else { entries.forEach(e => { console.log(`  [${e.frontmatter.domain}] ${e.frontmatter.branch} — ${e.frontmatter.status} (${e.frontmatter.confidence})`); }); }
      return true;
    }
    if (cmd === "/rules" || cmd.startsWith("/rules ")) {
      const kernelPath = join(cwd, ".weave/kernel.md");
      if (!existsSync(kernelPath)) {
        console.log("No kernel.md found. Run /init-agent to set up.");
        return true;
      }
      const { readFileSync: rf, writeFileSync: wf } = await import("fs");
      const raw = rf(kernelPath, "utf-8");
      const arg = cmd.slice("/rules".length).trim();

      if (arg.startsWith("add ")) {
        const rule = arg.slice(4).trim();
        let updated: string;
        if (raw.includes("## Custom Rules")) {
          updated = raw.replace("## Custom Rules", "## Custom Rules\n\n" + rule);
        } else {
          updated = raw.trimEnd() + "\n\n## Custom Rules\n\n" + rule + "\n";
        }
        wf(kernelPath, updated, "utf-8");
        console.log("Added rule: " + rule);
        return true;
      }

      if (arg.startsWith("remove ")) {
        const num = parseInt(arg.slice(7).trim(), 10);
        const lines = raw.split("\n");
        const ruleIndices: number[] = [];
        lines.forEach((line, i) => {
          const trimmed = line.trim();
          if (trimmed && !trimmed.startsWith("#") && !trimmed.startsWith("These are") && !trimmed.startsWith("Edit this")) {
            ruleIndices.push(i);
          }
        });
        if (num < 1 || num > ruleIndices.length) {
          console.log("Invalid rule number. Valid: 1-" + ruleIndices.length);
          return true;
        }
        lines[ruleIndices[num - 1]] = "";
        wf(kernelPath, lines.join("\n").replace(/\n{3,}/g, "\n\n"), "utf-8");
        console.log("Removed rule " + num);
        return true;
      }

      // Show rules
      const rules = raw.split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#") && !l.startsWith("These are") && !l.startsWith("Edit this"));
      if (rules.length === 0) {
        console.log("No rules in kernel.md yet. Use: /rules add <rule>");
      } else {
        console.log("\nCurrent rules:\n");
        rules.forEach((r, i) => console.log("  " + (i + 1) + ". " + r));
        console.log("\nAdd: /rules add <text>  Remove: /rules remove <N>");
      }
      return true;
    }
    if (cmd === "/persona" || cmd.startsWith("/persona ")) {
      const personaPath = join(cwd, ".weave/persona.md");
      if (!existsSync(personaPath)) {
        console.log("No persona.md found. Run /init-agent to set up.");
        return true;
      }
      const { readFileSync: rf, writeFileSync: wf } = await import("fs");
      const raw = rf(personaPath, "utf-8");
      const arg = cmd.slice("/persona".length).trim();

      if (arg.startsWith("name ")) {
        const name = arg.slice(5).trim();
        const updated = raw.replace(/- My name:.*$/m, "- My name: " + name);
        wf(personaPath, updated, "utf-8");
        agentName = name;
        ui.setAgentName(name);
        ui.updateStatus(providerProfile.model, 0);
        console.log("Name set to: " + name);
        return true;
      }

      if (arg.startsWith("tone ")) {
        const tone = arg.slice(5).trim();
        const sectionMatch = raw.match(/(## How I talk to you[\s\S]*?)(\n## |$)/);
        if (sectionMatch) {
          const updated = raw.replace(
            /(## How I talk to you[\s\S]*?)(\n## |$)/,
            "## How I talk to you\n\n- " + tone + "\n$2"
          );
          wf(personaPath, updated, "utf-8");
          console.log("Tone set to: " + tone);
        } else {
          const updated = raw.trimEnd() + "\n\n## How I talk to you\n\n- " + tone + "\n";
          wf(personaPath, updated, "utf-8");
          console.log("Tone set to: " + tone);
        }
        return true;
      }

      // Show persona
      const nameMatch = raw.match(/- My name:\s*(.+)/);
      const name = nameMatch ? nameMatch[1].trim() : "(not set)";
      console.log("\nName: " + name);
      const toneMatch = raw.match(/## How I talk to you\s*\n([\s\S]*?)(## |$)/);
      if (toneMatch) {
        const tones = toneMatch[1].split("\n").map((l) => l.trim()).filter((l) => l.startsWith("-"));
        console.log("Tone:");
        tones.forEach((t) => console.log("  " + t));
      }
      console.log("\nChange: /persona name <text>  /persona tone <description>");
      return true;
    }
    if (cmd === "/lint") {
      const { lintMemory, formatLintResults } = await import("./core/memory_lint.js");
      console.log(formatLintResults(lintMemory(cwd)));
      return true;
    }
    if (cmd === "/init-agent") {
      const { scaffoldAgentTemplate, formatScaffoldResult } = await import("./core/agent_template.js");
      console.log(formatScaffoldResult(scaffoldAgentTemplate(cwd)));
      return true;
    }
    if (cmd === "/improve" || cmd.startsWith("/improve ")) {
      const { findDirectiveFiles, formatScore, scoreByLine } = await import("./core/directive_judge.js");
      const arg = cmd.slice("/improve".length).trim();
      if (!arg) {
        // List all scorable files with their scores
        const files = findDirectiveFiles(cwd);
        if (files.length === 0) {
          console.log("No directive files found. Run /init-agent to scaffold.");
        } else {
          console.log("\nDirective scores (higher is better):\n");
          for (const f of files) {
            console.log(formatScore(f.score, f.label));
            console.log(`  ${f.path}`);
            console.log();
          }
        }
      } else {
        // Score a specific file by section
        let target = arg;
        if (target === "kernel") target = ".weave/kernel.md";
        else if (target === "persona") target = ".weave/persona.md";
        const fullPath = target.startsWith(".weave/") ? join(cwd, target) : target;
        if (!existsSync(fullPath)) {
          console.log(`File not found: ${target}`);
        } else {
          const lines = scoreByLine(fullPath);
          console.log(`\nLine scores for ${target}:\n`);
          for (const s of lines) {
            console.log(formatScore(s.score, s.heading + ": " + s.line.slice(0, 60)));
            console.log();
          }
        }
      }
      return true;
    }
    if (cmd === "/onboard" || cmd.startsWith("/onboard ")) {
      await ensureOnboard(true);
      config = loadConfig(cwd);
      activate(resolveProvider(config));
      registry.clearSessionPermissions();
      const updatedProfile = loadUserProfile();
      agentName = updatedProfile?.agent_name || "weave";
      ui.setAgentName(agentName);
      ui.updateStatus(providerProfile.model, 0);
      ui.info("profile updated");
      return true;
    }
    if (cmd === "/delegation") {
      delegationEnabled = !delegationEnabled;
      const setting: DelegationSetting = { enabled: delegationEnabled, label: delegationEnabled ? "on" : "off" };
      console.log(renderDelegationSetting(setting));
      return true;
    }
    if (cmd === "/config") {
      const safe = JSON.parse(JSON.stringify(config));
      for (const p of safe.providers ?? []) { if (p.api_key) p.api_key = "****" + p.api_key.slice(-4); }
      console.log(JSON.stringify(safe, null, 2));
      return true;
    }
    if (cmd === "/skills") {
      const { getSkills } = await import("./core/skills.js");
      const skills = getSkills();
      const { cliCatalog } = await import("./core/skill_cli.js");
      const commands = cliCatalog(cwd);
      for (const c of commands) console.log(c.name+" [project/CLI"+(c.enabled?"":", disabled")+"] "+c.guide);
      if (!skills.length && !commands.length) { console.log("No custom skills yet. I'll create them as we work together."); }
      else { skills.forEach((s, i) => { console.log(`  ${i + 1}. ${s.name} [${s.scope}/${s.tier}] — ${s.description}`); }); }
      return true;
    }
    if (cmd === "/learn" || cmd.startsWith("/learn ")) {
      try {
        if (cmd.trim() === "/learn review") {
          ui.info(await reviewLearning(cwd,(options,title)=>input.select(options,title)));
          return true;
        }
        const result = executeLearningCommand(cwd, cmd.slice("/learn".length).trim());
        for (const line of result.lines) console.log(line);
        if (typeof (ui as any).banners === "function" && result.banners.length > 0) (ui as any).banners(result.banners);
      } catch (error) { ui.error(error instanceof Error ? error.message : String(error)); }
      return true;
    }
    if (cmd === "/route" || cmd.startsWith("/route ")) {
      const rp = cmd.replace("/route", "").trim() || await input.ask("Prompt to classify: ");
      if (rp) { const { classify, formatClassification } = await import("./core/router.js"); console.log("\n" + formatClassification(classify(rp))); }
      return true;
    }
    if (cmd === "/capabilities") {
      const { formatCapabilities } = await import("./core/capability_compile.js");
      console.log("\n" + formatCapabilities(capabilityGraph));
      return true;
    }
    if (cmd === "/tools") {
      const opts = ["on", "off"];
      const idx = await input.select(opts, "Tool transcript", showToolTranscript ? 0 : 1);
      if (idx >= 0) {
        showToolTranscript = idx === 0;
        ui.info(`tool transcript ${showToolTranscript ? "on" : "off"}`);
      }
      return true;
    }
    if (cmd === "/thinking") {
      const levels: ThinkingEffort[] = ["off", "low", "medium", "high", "max"];
      const labels = levels.map(l => `thinking: ${l}`);
      const currentIdx = levels.indexOf(showThinking);
      const idx = await input.select(labels, "Reasoning effort", currentIdx >= 0 ? currentIdx : 2);
      if (idx >= 0) {
        showThinking = levels[idx];
        ui.setShowThinking(showThinking !== "off");
        ui.setThinkingLevel(showThinking);
        ui.updateStatus(providerProfile.model, 0);
      }
      return true;
    }
    if (cmd === "/create-skill" || cmd.startsWith("/create-skill ")) {
      const args = cmd.replace("/create-skill", "").trim();
      if (args) {
        const parts = args.split(/\s+/);
        const name = parts[0];
        const desc = parts.slice(1).join(" ") || "Custom skill";
        const { createSkill } = await import("./core/skills.js");
        const s = createSkill(name, desc, "", "Follow standard procedure for this task type.");
        console.log(`\nCreated skill: ${s.name}`);
      } else {
        const sn = await input.ask("Skill name: ");
        if (sn) { const { createSkill } = await import("./core/skills.js"); const s = createSkill(sn, "", "", ""); console.log(`Created: ${s.name}`); }
      }
      return true;
    }
    // Unknown command
    console.log(`Unknown command: ${cmd}. Type /help for available commands.`);
    return true;
  };

  // Slash callback — opens selector when / is pressed at empty prompt
  const slashCallback = async (): Promise<string | null> => {
    const options = SLASH_COMMANDS.map(c => `${c.name}  ${c.description}`);
    const selected = await input.select(options, "Commands:");
    if (selected >= 0) {
      return SLASH_COMMANDS[selected].action;
    }
    return null;
  };

  // Initialize the TUI layout (scroll regions, fixed input area)
  if (activeLayout) {
    activeLayout.init();
  }

  // Set default thinking level so it appears in the status bar at startup
  ui.setShowThinking(showThinking !== "off");
  ui.setThinkingLevel(showThinking);

  ui.banner(providerProfile.model, agentName, cwd);
  const liveBanners = deliverLiveState(cwd);
  if (typeof (ui as any).banners === "function" && liveBanners.length > 0) (ui as any).banners(liveBanners);

  // Show recovery card and require an explicit operator disposition before
  // any model call. Headless mode has no implicit answer and therefore fails closed.
  const recoveryCard = formatRecoveryCard(cwd);
  let recoveryAction: "resume" | "retry-uncertain" | "discard" | undefined;
  let startupAttention: Array<{ kind: string; title: string; evidence: string[] }> = [];
  if (recoveryCard) {
    ui.info(stateLabel("interrupted"));
    console.error(`\n${style.accent("?")} ${renderRecoveryCard(recoveryCard)}\n`);
    const choices = recoveryCard.uncertainAction
      ? ["Continue without repeating the uncertain action", "Retry the uncertain action once", "Abandon the interrupted work"]
      : ["Continue from the saved point", "Abandon the interrupted work"];
    const choice = await input.select(choices, "Interrupted work needs a decision:");
    recoveryAction = recoveryChoice(!!recoveryCard.uncertainAction,choice);
    if (!recoveryAction) {
      ui.info("Interrupted work is still saved.");
      input.close();
      activeLayout?.cleanup();
      return;
    }
    ui.info(stateLabel(recoveryAction === "discard" ? "ready" : "recovering"));
  } else {
    const attention = detectAttention(cwd);
    if (attention.length > 0) {
      ui.info(`Needs attention: ${attention.map((item) => item.title).join("; ")}`);
    } else {
      ui.info(stateLabel("ready"));
    }
    startupAttention = attention;
  }

  // A terminal conversation spans restarts and model windows. Provider changes
  // select a separate journal. Only /new starts a new conversation here.
  const continuity = new Continuity(cwd,providerProfile);
  for (const tool of continuity.tools()) {
    if (registry.get(tool.name)) throw Error("Session tool collision: "+tool.name);
    registry.register(tool);
  }
  let conversation: Message[] = continuity.history();
  if (conversation.length && !recoveryCard) ui.info("Conversation restored. /context shows session details.");
  else if (!conversation.length && !recoveryCard && listSessionLogs(cwd).length)
    ui.info("Use /resume to import the last legacy conversation.");
  let delegationEnabled = false;
  const rotateSession = (next?: typeof providerProfile) => {
    registry.clearSessionPermissions();
    delegationEnabled = false;
    if (next) continuity.switchProvider(cwd,next);
    else continuity.fresh();
    conversation = continuity.history();
  };
  const runSlashCommand = async (cmd: string): Promise<boolean> => {
    if (!activeLayout) {
      try { return await execSlashCommand(cmd); }
      catch (err) { ui.error(err instanceof Error ? err.message : String(err)); return true; }
    }

    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      activeLayout?.println(args.map(String).join(" "));
    };
    try {
      return await execSlashCommand(cmd);
    } catch (err: any) {
      activeLayout.println(`${style.err("error")} ${style.text(err?.message ?? String(err))}`);
      return true;
    } finally {
      console.log = originalLog;
      activeLayout?.beginInput();
    }
  };

  while (running) {
    const text = await input.prompt(undefined, () => {
      showToolTranscript = !showToolTranscript;
      ui.info(`tool transcript ${showToolTranscript ? "on" : "off"}`);
    });
    if (!text.trim()) {
      if (process.stdin.isTTY) continue;
      break;
    }
    if (text === "exit" || text === "quit") break;

    // Slash commands are transient control UI; only command output enters the transcript.
    if (text.startsWith("/")) {
      const shouldContinue = await runSlashCommand(text);
      if (!shouldContinue) break;
      continue;
    }

    const wakeMatch = text.match(new RegExp(`^${agentName}\\s+(.+)$`, "i"));
    const actualPrompt = wakeMatch ? wakeMatch[1] : text;


    ui.userMessage(text);
    const turnBanners = deliverLiveState(cwd);
    if (typeof (ui as any).banners === "function" && turnBanners.length > 0) (ui as any).banners(turnBanners);
    let queuedBusyCommand: string | null = null;
    let pendingToolCall: ToolCall | null = null;
    const stopBusySlashCapture = input.startBusySlashCapture((cmd) => {
      queuedBusyCommand = cmd;
    });
    try {
      ui.info(stateLabel("working"));
      const disposition = recoveryAction;
      recoveryAction = undefined;
      const result = await agentLoop(actualPrompt, provider, registry, {
        max_turns: maxTurns,
        cwd,
        model: providerProfile.model,
        max_tokens: providerProfile.max_tokens,
        context_limit: providerProfile.context_limit,
        thinking: showThinking,
        history: conversation,
        continuity,
        delegation_enabled: delegationEnabled,
        recovery_action: disposition,
        startup_attention: startupAttention,
        capability_graph: capabilityGraph,
        on_text: (t) => ui.streamText(t),
        on_tool_call: (c) => {
          if (showToolTranscript) {
            ui.toolCallStart(c);
          } else {
            pendingToolCall = c;
          }
        },
        on_tool_result: (r) => {
          if (showToolTranscript) {
            ui.toolCallResult(r);
          } else if (pendingToolCall) {
            ui.compactToolLine(pendingToolCall, r);
            pendingToolCall = null;
          }
        },
      }, hooks);
      startupAttention = []; // self-audit fires once per session, not per prompt
      if (result.stop_reason !== "recovery_required") conversation = continuity.history();
      stopBusySlashCapture();
      if (result.stop_reason === "recovery_required") ui.info(result.final_answer);
      else if (result.stop_reason === "await_user") ui.info("Waiting for your reply.");
      else if (result.stop_reason === "error") ui.error(result.final_answer);
      else ui.info(stateLabel("done"));
      ui.streamEnd();
      ui.done(result.turns, result.stop_reason);
      if (queuedBusyCommand) {
        const shouldContinue = await runSlashCommand(queuedBusyCommand);
        if (!shouldContinue) break;
      }
    } catch (err: any) {
      stopBusySlashCapture();
      ui.info(stateLabel("failed"));
      ui.error(err.message ?? String(err));
    }
  }

  // The journal commits each exchange before the next prompt.
  continuity.close();
  input.close();
  if (activeLayout) {
    activeLayout.cleanup();
    activeLayout = null;
  }
}

async function runOnce(
  prompt: string,
  providerProfile: any,
  cwd: string,
  ui: RendererInstance,
  agentName: string
) {
  let provider: any;
  try {
    provider = createProvider(providerProfile);
  } catch (err: any) {
    console.error(`\n⚠️  ${err.message}`);
    console.error("Please set the required environment variable, or run 'weave --setup' to configure a provider.");
    process.exit(1);
  }
  // Higher-budget provider for skill generation (distil, repair, maintenance
  // propose, behavioural comparison). Cloned from the active profile with
  // SKILL_GEN_MAX_TOKENS so distillation JSON is not truncated by the chat-turn
  // cap. Falls back to the main provider if construction fails.
  let distilProvider: any = provider;
  try {
    distilProvider = createProvider({ ...providerProfile, max_tokens: SKILL_GEN_MAX_TOKENS });
  } catch {
    distilProvider = provider;
  }
  const maxTurns = 25;
  const config = loadConfig(cwd);

  // Connect MCP servers if configured (fetched first so composition can
  // declare them under the mcp owner in one pass)
  let mcpTools: Tool[] = [];
  if (config.mcp_servers && config.mcp_servers.length > 0) {
    try {
      const { connectAllMcpServers } = await import("./core/mcp.js");
      mcpTools = await connectAllMcpServers(config.mcp_servers);
    } catch (err) {
      console.error(`[mcp] Failed to connect MCP servers: ${err instanceof Error ? err.message : err}`);
    }
  }

  const { registry, hooks, graph: capabilityGraph } = composeRuntime(cwd, {
    mcpTools,
    shellHooks: (config as any).hooks,
  });

  ui.userMessage(prompt);
  ui.banner(providerProfile.model, agentName, cwd);

  const result = await agentLoop(prompt, provider, registry, {
    max_turns: maxTurns,
    cwd,
    model: providerProfile.model,
    max_tokens: providerProfile.max_tokens,
    distilProvider,
    context_limit: providerProfile.context_limit,
    thinking: "medium",
    capability_graph: capabilityGraph,
    on_text: (t) => ui.streamText(t),
    on_tool_call: (c) => ui.toolCallStart(c),
    on_tool_result: (r) => ui.toolCallResult(r),
  }, hooks);

  if (result.stop_reason === "error" || result.stop_reason === "recovery_required") {
    ui.error(result.final_answer);
    process.exitCode = 1;
  }
  ui.streamEnd();
  ui.done(result.turns, result.stop_reason);
}

async function listModels(cwd:string, select?:(options:string[],header:string,active:number)=>Promise<number>,
                          current?:ReturnType<typeof resolveProvider>) {
  const config=loadConfig(cwd);
  if (!current && !config.providers.length) {console.log("Run weave --setup to connect a provider.");return;}
  const p=current ?? resolveProvider(config);
  const {fetchModels,refreshCodexModels,getAnthropicModels,getGoogleModels}=await import("./core/models.js");
  const key=p.api_key ?? (p.api_key_env ? process.env[p.api_key_env] : "") ?? "";
  const models=p.kind==="codex" ? await refreshCodexModels() :
    p.kind==="anthropic" ? getAnthropicModels() : p.kind==="google" ? getGoogleModels() :
    await fetchModels(p.base_url ?? (p.kind==="openai"?"https://api.openai.com/v1":""),key);
  if (!models.length) {console.log("No models found for "+p.name+".");return;}
  const active=models.findIndex(m=>m.id===p.model);
  const label=p.kind==="codex" ? "ChatGPT" : p.name;
  const options=models.map(m=>{
    const distinct=m.name && m.name.toLowerCase()!==m.id.toLowerCase();
    return m.id+(distinct ? " ("+m.name+")" : "")+" ["+label+"]";
  });
  if (!select) {
    models.forEach((m,i)=>console.log((i===active?"* ":"  ")+m.name+" ("+m.id+")"));
    return;
  }
  const selected=await select(options,"Select model · "+label,active);
  const pick=models[selected];
  if (!pick) return;
  if (!current && !existsSync(join(cwd,"weave.config.json"))) {
    p.model=pick.id;
    saveConfig(config);
  }
  return pick.id;
}

function runUninstall(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const installScript = join(here, "..", "..", "install.sh");
  const result = spawnSync("bash", [installScript, "--uninstall"], { stdio: "inherit" });
  if (result.error) {
    console.error(`failed to run uninstall: ${result.error.message}`);
    process.exit(1);
  }
  process.exit(result.status ?? 0);
}
function printHelp() {
  console.log(`
weave · TypeScript coding agent

Usage:
  weave                         Interactive REPL (default)
  weave "your prompt"           Run prompt in TUI mode
  weave -x "your prompt"        Headless mode (clean output)
  echo "prompt" | weave -x      Pipe input
  weave --json "prompt"         JSON output (one event per line)

Flags:
  -x              Headless mode (no TUI, clean output)
  --json          JSON output
  --model         Override model
  --provider      Use specific provider
  --max-turns     Max agent turns (default: 25)
  --models        List and select models
  --skill-cli NAME  Run a verified project CLI on standard input
  --setup         Provider configuration wizard
  --onboard       User onboarding wizard
  --init-agent    Scaffold .weave/ agent template directory
  --uninstall     Remove installed Weave scripts, with prompts to retain config and project memory
  --debug         Show debug info
  --help          Show this help

Slash commands (in REPL):
  /help /quit /new /model /provider /memory /rules /persona /lint /skills /learn /route /tools /thinking /init-agent /improve

Examples:
  weave                             # Start REPL
  weave "fix the bug in main.ts"   # TUI with prompt
  weave -x "fix the bug"           # Headless
  echo "explain this" | weave -x   # Pipe
  weave --json "list all files"    # JSON output
`);
}

function printSlashHelp() {
  console.log(`
Slash commands:
  /help           Show this help
  /quit, /exit    Exit weave
  /context         Show estimated input, rollovers, and checkpoint
  /compact         Keep two recent exchanges and retain searchable history
  /new, /clear     Start a fresh session
  /model [name]   Show models or switch model
  /provider [name] Show providers or switch provider
  /onboard        Set up user profile
  /config         Show current config
  /memory [domain] Show memory entries\n  /rules [add|remove] Show, add, or remove rules\n  /persona [name|tone] Show or change persona
  /lint           Run memory linter
  /skills         List loaded skills
  /capabilities   Show the capability graph (what weave can do, by owner)
  /create-skill   Create a new skill
  /learn [refinements|rollback <id>] Show observations or reverse a refinement
  /route <prompt> Classify a prompt
  /tools          Toggle tool transcript (on/off)
  /thinking       Select thinking effort (off/low/medium/high/max)
  /init-agent     Scaffold .weave/ agent template
  /improve        Score directive files (kernel, persona, skills)

Note: Conversation persists across prompts within a session, with a
rolling context window — old turns retire to a recall store and return when
relevant. Use /new to start fresh.
`);
}

main().catch((err) => {
  console.error(`fatal: ${err.message ?? err}`);
  process.exit(1);
});
