import type { Tool, ToolResult, ToolDefinition, PermissionResult } from "./types.js";
import { loadUserProfile } from "./user_profile.js";
import { resolve } from "path";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { preflight } from "./self_edit.js";
import {
  evaluatePolicy,
  approvalKey,
  matchesApprovalKey,
  isInsidePath,
  type Effect,
  type PolicyActor,
  type PolicyConfig,
} from "./policy.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const WEAVE_ROOT = resolve(join(__dirname, "..", "..", ".."));

export interface PermissionRequest {
  toolName: string;
  args: Record<string, unknown>;
  /** True if the file being touched is inside weave's own source code. */
  isSelfEdit: boolean;
  /** The resolved file path, if applicable. */
  filePath?: string;
}

export type PermissionHandler = (
  req: PermissionRequest
) => Promise<PermissionResult | boolean> | PermissionResult | boolean;

export class ToolRegistry {
  private tools = new Map<string, Tool>();
  private permissionHandler?: PermissionHandler;
  /** Session-level grants: approvalKey → { toolName, reason } */
  private sessionGrants = new Map<string, { toolName: string; reason: string }>();
  private declareCapability: ((tool: Tool) => void) | null = null;
  private undeclareCapability: ((name: string) => void) | null = null;

  constructor(private readonly actor: PolicyActor = "main") {}

  /**
   * Attach a capability declarer. When set, every registration also writes
   * its node/edges into the shared capability graph. Registration into the
   * live map remains the source of truth; declaration is a reflection of it.
   * The declarer is called after the map is updated, so a declared tool is
   * always executable. Declaration errors propagate — a capability that
   * cannot be reflected is a composition bug, not a runtime condition.
   */
  setCapabilityDeclarer(
    declare: (tool: Tool) => void,
    undeclare?: (name: string) => void
  ): void {
    this.declareCapability = declare;
    this.undeclareCapability = undeclare ?? null;
  }

  register(tool: Tool): void {
    this.tools.set(tool.name, tool);
    this.declareCapability?.(tool);
  }

  /** Register a tool for one request without replacing a shared/core tool. */
  registerScoped(tool: Tool): () => void {
    if (this.tools.has(tool.name)) throw new Error(`Scoped tool name collision: ${tool.name}`);
    this.tools.set(tool.name, tool);
    this.declareCapability?.(tool);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.tools.get(tool.name) === tool) {
        this.tools.delete(tool.name);
        this.undeclareCapability?.(tool.name);
      }
    };
  }

  setPermissionHandler(handler: PermissionHandler): void {
    this.permissionHandler = handler;
  }

  /** Clear all session-level permission grants. */
  clearSessionPermissions(): void {
    this.sessionGrants.clear();
  }

  /** Get tool names currently allowed for this session. */
  getSessionAllowed(): string[] {
    const names = new Set<string>();
    for (const grant of this.sessionGrants.values()) {
      names.add(grant.toolName);
    }
    return [...names];
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  all(): Tool[] {
    return Array.from(this.tools.values());
  }

  definitions(): ToolDefinition[] {
    return this.all().map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  private isSelfEditPath(filePath: string): boolean {
    if (!filePath) return false;
    try {
      const resolved = resolve(filePath);
      return resolved.startsWith(WEAVE_ROOT + "/") || resolved === WEAVE_ROOT;
    } catch {
      return false;
    }
  }

  async run(
    name: string,
    args: Record<string, unknown>
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      const available = [...this.tools.keys()].join(", ");
      return { status: "error", output: `Unknown tool: "${name}". Available tools: ${available}` };
    }

    // Validate required fields before running — gives the model an actionable
    // error instead of letting it discover missing args through a cryptic
    // tool-specific failure. Catches undefined, null, and empty string.
    const required = tool.parameters?.required ?? [];
    const missing = required.filter((r) => {
      const v = args[r];
      return v === undefined || v === null || v === "";
    });
    if (missing.length > 0) {
      const provided = Object.keys(args).filter((k) => {
        const v = args[k];
        return v !== undefined && v !== null && v !== "";
      });
      return {
        status: "error",
        output: `Tool "${name}" missing required field(s): ${missing.join(", ")}. Provided: ${provided.join(", ") || "(none)"}.`,
      };
    }

    const filePath = String(args.file_path ?? args.path ?? "") || undefined;
    const isSelfEdit = filePath ? this.isSelfEditPath(filePath) : false;

    const sideEffect = tool.safety?.side_effect as string | undefined;
    const permission = tool.safety?.permission as string | undefined;
    const knownEffects = new Set(["none", "read", "write", "shell", "network"]);
    if (!sideEffect || !knownEffects.has(sideEffect)) {
      return { status: "error", output: `Blocked: unknown effect metadata for "${name}"` };
    }
    if (permission === "deny") {
      return { status: "error", output: `Blocked: "${name}" is disabled by policy` };
    }
    if (permission !== "allow" && permission !== "prompt") {
      return { status: "error", output: `Blocked: unknown permission metadata for "${name}"` };
    }

    // Every tool crosses policy. This prevents permissive or malformed metadata
    // bypassing path and effect checks. "none" has no external effect and is
    // evaluated through the harmless read branch.
    // Self-edit classification only applies to mutating operations; reads are
    // allowed for diagnosis (plan: "Read-only diagnosis remains allowed").
    const isMutating = sideEffect === "write" || sideEffect === "shell";
    const effect: Effect = (isSelfEdit && isMutating)
      ? "self-edit"
      : sideEffect === "none" ? "read" : sideEffect as Effect;
    const profile = loadUserProfile();
    const policyConfig: PolicyConfig = {
      protectedPaths: profile?.protected_paths ?? [],
      selfEditAllowed: true,
      harnessRoots: [WEAVE_ROOT],
    };
    const policyResult = evaluatePolicy({
      effect,
      command: this.actor === "harness"
        ? name
        : typeof args.command === "string" ? args.command : undefined,
      operation: name,
      path: filePath,
      url: typeof args.url === "string" ? args.url : (name === "web_search" ? "https://html.duckduckgo.com/html/" : undefined),
      actor: this.actor,
    }, policyConfig);

    const sessionGrant = policyResult.approvalKey && this.sessionGrants.has(policyResult.approvalKey);
    const shellSessionGrant = effect === "shell" && this.sessionGrants.has("shell:session");
    if (sessionGrant || shellSessionGrant) {
      // Exact grants apply to paths, URLs, and individual commands. Bash has a
      // separate explicit session grant because operators commonly run a
      // sequence of different commands in one task.
    } else if (policyResult.decision === "deny") {
      return { status: "error", output: `Blocked: ${policyResult.reason}` };
    } else if (policyResult.decision === "ask" && permission === "prompt") {
      if (!this.permissionHandler) {
        return { status: "error", output: `Blocked: "${name}" requires permission but no handler is configured` };
      }
      const raw = await this.permissionHandler({ toolName: name, args, isSelfEdit, filePath });
      const result: PermissionResult = raw === true ? "allow-once" : raw === false ? "deny" : raw;
      if (result === "deny") {
        return { status: "error", output: `Denied: user denied permission for "${name}"` };
      }
      if (result === "allow-session" && policyResult.approvalKey) {
        const grantKey = effect === "shell" ? "shell:session" : policyResult.approvalKey;
        this.sessionGrants.set(grantKey, { toolName: name, reason: policyResult.reason });
      }
    }

    try {
      // For self-edits, run preflight to verify repo state
      if (filePath && this.isSelfEditPath(filePath)) {
        const check = preflight([filePath]);
        if (!check.ok) {
          return {
            status: "error",
            output: `Self-edit preflight failed:\n${check.errors.join("\n")}`,
          };
        }
      }
      return await tool.run(args);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { status: "error", output: `Tool "${name}" failed: ${msg}` };
    }
  }
}
