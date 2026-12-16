/**
 * CapabilityGraph — a read-only, deterministic view of what Weave can do.
 *
 * The graph is compiled from live registrations in the tool registry, hook
 * registry, skill lifecycle, subagent manifests and explicit routes. Each of
 * those subsystems remains the source and runtime owner of its capabilities;
 * the graph never owns them, never dispatches through them, and never
 * persists them. It exists so that composition is legible, collisions are
 * caught at build time, and stale owners are rejected on assembly.
 *
 * Determinism contract: two identical assemblies must produce byte-identical
 * snapshots. Insertion order is tracked for diagnostics but all reads —
 * snapshot(), nodes(), edges(), validation errors — are sorted by stable
 * string keys. No wall-clock timestamps are stored.
 */

// ── Node and edge vocabulary ────────────────────────────────────────────────

export type CapabilityNodeKind =
  | "tool"
  | "hook"
  | "event"
  | "skill"
  | "role"
  | "subagent"
  | "policy"
  | "effect"
  | "workflow"
  | "route";

export type CapabilityEdgeKind =
  | "GOVERNED_BY"   // tool -> policy
  | "ALLOWS"        // policy -> effect
  | "SUBSCRIBES_TO" // hook -> event
  | "NARROWS"       // subagent -> role
  | "USES_TOOL"     // subagent -> tool
  | "PROVIDES"      // skill -> tool/hook/workflow
  | "ROUTES_TO";    // route -> subagent/skill/workflow

export interface CapabilityNode {
  /** Stable identifier, unique across the graph, e.g. "tool:read_file". */
  id: string;
  kind: CapabilityNodeKind;
  /** Human-readable label; never used for identity. */
  label: string;
  /** Owning subsystem or skill name, e.g. "tool-registry", "hook-registry",
   *  "subagent-manifest", "router", or a skill name. */
  owner: string;
  /** Small, JSON-serialisable descriptor. No functions, no secrets. */
  attrs?: Record<string, unknown>;
}

export interface CapabilityEdge {
  kind: CapabilityEdgeKind;
  from: string;
  to: string;
}

export interface CapabilityValidationError {
  message: string;
  kind:
    | "duplicate-node"
    | "dangling-edge"
    | "stale-owner"
    | "cross-owner-mutation";
}

export interface CapabilitySnapshot {
  nodes: CapabilityNode[];
  edges: CapabilityEdge[];
}

// ── Graph ────────────────────────────────────────────────────────────────────

export class CapabilityGraph {
  private readonly nodeMap = new Map<string, CapabilityNode>();
  private readonly edgeSet = new Map<string, CapabilityEdge>();

  private static edgeKey(e: CapabilityEdge): string {
    return `${e.kind}${e.from}${e.to}`;
  }

  /**
   * Add a node. Returns an error on duplicate id instead of throwing so the
   * caller can collect every collision in one validation pass.
   */
  addNode(node: CapabilityNode): CapabilityValidationError | null {
    if (this.nodeMap.has(node.id)) {
      return {
        kind: "duplicate-node",
        message: `Duplicate node id "${node.id}" (owner "${node.owner}")`,
      };
    }
    this.nodeMap.set(node.id, node);
    return null;
  }

  /** Add an edge. Duplicate edges are idempotent (same key overwrites). */
  addEdge(edge: CapabilityEdge): void {
    this.edgeSet.set(CapabilityGraph.edgeKey(edge), edge);
  }

  /** True if the node id exists. */
  has(id: string): boolean {
    return this.nodeMap.has(id);
  }

  get(id: string): CapabilityNode | undefined {
    return this.nodeMap.get(id);
  }

  nodesByKind(kind: CapabilityNodeKind): CapabilityNode[] {
    return this.sortedNodes().filter((n) => n.kind === kind);
  }

  nodesByOwner(owner: string): CapabilityNode[] {
    return this.sortedNodes().filter((n) => n.owner === owner);
  }

  edgesFrom(id: string): CapabilityEdge[] {
    return this.sortedEdges().filter((e) => e.from === id);
  }

  edgesTo(id: string): CapabilityEdge[] {
    return this.sortedEdges().filter((e) => e.to === id);
  }

  /**
   * Remove every node owned by `owner`, plus edges touching those nodes.
   * Returns the removed node ids (sorted) so callers can assert clean
   * replacement. Used by the skill lifecycle: a skill's dispose() removes
   * its complete contribution.
   */
  removeOwner(owner: string): string[] {
    const doomed = new Set<string>();
    for (const node of this.nodeMap.values()) {
      if (node.owner === owner) doomed.add(node.id);
    }
    for (const id of doomed) this.nodeMap.delete(id);
    for (const [key, edge] of [...this.edgeSet.entries()]) {
      if (doomed.has(edge.from) || doomed.has(edge.to)) this.edgeSet.delete(key);
    }
    return [...doomed].sort();
  }

  /**
   * Replace an owner's contribution atomically: remove the old contribution,
   * then run `declare` against this graph. If `declare` throws, the old
   * contribution stays removed — owners must tolerate re-declaration.
   */
  replaceOwner(owner: string, declare: (graph: CapabilityGraph) => void): void {
    this.removeOwner(owner);
    declare(this);
  }

  /**
   * Structural validation: every edge endpoint must reference an existing
   * node. Returns all errors, sorted for determinism. Does not mutate.
   */
  validate(): CapabilityValidationError[] {
    const errors: CapabilityValidationError[] = [];
    for (const edge of this.edgeSet.values()) {
      if (!this.nodeMap.has(edge.from)) {
        errors.push({
          kind: "dangling-edge",
          message: `Edge ${edge.kind} references missing node "${edge.from}"`,
        });
      }
      if (!this.nodeMap.has(edge.to)) {
        errors.push({
          kind: "dangling-edge",
          message: `Edge ${edge.kind} references missing node "${edge.to}"`,
        });
      }
    }
    return errors.sort((a, b) => a.message.localeCompare(b.message));
  }

  /**
   * Throw on any validation error. Call after assembly; the graph is only
   * useful if it is sound.
   */
  assertValid(): void {
    const errors = this.validate();
    if (errors.length > 0) {
      throw new Error(
        `Capability graph invalid:\n${errors.map((e) => `  - ${e.message}`).join("\n")}`
      );
    }
  }

  /** Immutable, deterministically ordered snapshot. */
  snapshot(): CapabilitySnapshot {
    return {
      nodes: this.sortedNodes().map((n) => ({ ...n, attrs: n.attrs ? { ...n.attrs } : undefined })),
      edges: this.sortedEdges().map((e) => ({ ...e })),
    };
  }

  /** Canonical serialisation — two identical assemblies are byte-identical. */
  toJSON(): string {
    return JSON.stringify(this.snapshot(), null, 2);
  }

  get size(): { nodes: number; edges: number } {
    return { nodes: this.nodeMap.size, edges: this.edgeSet.size };
  }

  private sortedNodes(): CapabilityNode[] {
    return [...this.nodeMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  private sortedEdges(): CapabilityEdge[] {
    return [...this.edgeSet.values()].sort((a, b) =>
      CapabilityGraph.edgeKey(a).localeCompare(CapabilityGraph.edgeKey(b))
    );
  }
}

// ── Well-known ids ─────────────────────────────────────────────────────────
// Centralised so every declarer agrees on the shared vocabulary. Event and
// effect nodes are the fixed join-points that hooks/subscriptions and
// tools/policies hang off.

export const CAPABILITY_OWNERS = {
  toolRegistry: "tool-registry",
  hookRegistry: "hook-registry",
  policy: "policy",
  router: "router",
  subagentManifest: "subagent-manifest",
  mcp: "mcp",
} as const;

export function toolNodeId(name: string): string {
  return `tool:${name}`;
}

export function hookNodeId(id: string): string {
  return `hook:${id}`;
}

export function eventNodeId(event: string): string {
  return `event:${event}`;
}

export function effectNodeId(effect: string): string {
  return `effect:${effect}`;
}

export function policyNodeId(name: string): string {
  return `policy:${name}`;
}

export function skillNodeId(name: string): string {
  return `skill:${name}`;
}

export function roleNodeId(role: string): string {
  return `role:${role}`;
}

export function subagentNodeId(name: string): string {
  return `subagent:${name}`;
}

export function workflowNodeId(owner: string, name: string): string {
  return `workflow:${owner}:${name}`;
}

export function routeNodeId(name: string): string {
  return `route:${name}`;
}
