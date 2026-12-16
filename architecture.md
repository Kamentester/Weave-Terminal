# Weave architecture

Weave runs a personal agent on a Mac. The user sets the brief and grants permissions. The model proposes actions. Weave controls execution, records results, and selects context.

```text
Mac app → private workspace → agent loop ⇄ model provider
                                  │
                     policy and permissions → tools
                                  │              │
                                  └── results ←──┘
                                        │
                       journal · run state · learning
```

## Follow one assignment

In the [bid comparison](README.md#the-client-just-cut-the-budget-by-20), North confirms that its price includes first-year support.

| Question | Owner | What survives |
| --- | --- | --- |
| Where did North confirm the price? | [Conversation journal](ts/src/core/continuity.ts) | The original exchange. |
| What needs another check? | [Task graph](ts/src/core/tasks.ts) | Dependencies, blockers, and completion evidence. |
| Where is the draft? | [Task workspace](ts/src/core/tasks.ts) | Working files and finished outputs. |
| Did the last action finish? | [Run state](ts/src/core/run_state.ts) | Confirmed and uncertain actions. |
| What carries into future bids? | [Rules](ts/src/index.ts) and [preferences](ts/src/core/preference_file.ts) | Check first-year charges separately. |

## Task management and workspaces

Ask Weave to track three tasks: **check the quotes → calculate totals → draft the recommendation**. Each arrow marks a prerequisite. Weave can start a task once all its prerequisites are complete. To finish it, the agent records what it checked. If work must wait, it records the blocker.

When Weave reopens North’s quote, the [task graph](ts/src/core/tasks.ts) blocks the totals and draft. Checking the quote again releases the calculation. The draft waits for the revised totals. Independent tasks keep their status.

Weave stores the graph in SQLite by project. Each update must match the current revision, so a stale update fails. After a restart or `/new`, the [agent loop](ts/src/core/loop.ts) can show the model a summary of open tasks. The summary prompts the agent to check the graph before resuming. Task records grant no permissions.

Starting a task creates three folders: `work` for drafts, `tmp` for temporary files, and `outputs` for finished files. All three persist. [Task commands](ts/src/tools/bash.ts) run in `work` under existing shell permissions. With approval, Weave can copy a finished file to the project root. It refuses to overwrite an existing file.

## Execution and authority

The [Swift host](ts/scripts/mac/main.swift) embeds Ghostty and launches Node in `~/.weave/agent/workspace/`. The [Mac sandbox](ts/scripts/mac/workspace.sb) limits file access for the agent and its children. Network access remains available. The [standalone build](BUILD.md) inherits shell access.

The [agent loop](ts/src/core/loop.ts) sends selected context, including history and tool results, to a hosted or local model through [provider adapters](ts/src/providers/index.ts).

[Stream assembly](ts/src/core/stream_tool_calls.ts) keeps partial calls separate. The [registry](ts/src/core/registry.ts) applies [policy](ts/src/core/policy.ts) before executing a tool. Policy can allow, deny, or ask. Session grants use an approval key. A retrieved message cannot renew an old approval.

Delegation defaults to off. When enabled, the [gate](ts/src/core/delegation_gate.ts) assesses whether to split work among [subagents](ts/src/core/subagent.ts).

## Continuity and recovery

The SQLite journal groups conversations by project, provider profile, endpoint, and account. Switching models preserves that scope. `/new` starts a separate conversation.

Before each call, Weave budgets space for instructions, tools, the request, and history. Under pressure it keeps recent exchanges, paired tool calls and results, and relevant excerpts. The model can retrieve earlier text by record identifier.

After an interruption, [the terminal](ts/src/index.ts) offers to continue, retry once, or abandon the work. Check uncertain effects before retrying.

## Incremental learning

[Hooks](ts/src/hooks/builtins.ts) record signals and failures. The [context router](ts/src/core/overlay_router.ts) selects relevant [notes](ts/src/core/memory.ts). Ask Weave to review preferences and choose which corrections to save.

## Why pair a skill with a command?

**The skill tells Weave when to use a tool and how to call it. The command does the repeatable work.** The model decides whether the method fits the assignment.

Suppose three offices send monthly cost reports. Weave can treat `" Travel "` and `"travel"` as the same label once you agree that spaces and capitalisation have no significance. Whether “mileage” belongs under “travel” is a separate accounting decision.

Weave generates a short Markdown guide from the active command revision. Following the [skill standard](ts/src/core/skills.ts), the [context router](ts/src/core/overlay_router.ts) offers the guide without including the SQL. For example:

> **When:** Normalise labels with stray spaces and capitals.
>
> **Run:** Call `skill_cli` with action `run`, name `normalise-label`, and the supplied text.

The [command-line interface (CLI)](ts/src/index.ts) exposes the same operation. With `weave` on your path, run this in a project that has learned the example:

```sh
printf ' Travel ' | weave --skill-cli normalise-label
```

Both routes use the same [runner](ts/src/core/skill_cli.ts) and return `travel`. The command runs locally without a model call. The surrounding conversation and the learning step can still use a model.

A recipe written entirely in prose leaves the model to reconstruct the procedure on every run. A command alone leaves the agent to infer when it applies. Pairing them keeps the instructions short and gives Weave a specific operation it can test, reuse, and repair.

After eligible work, [skill learning](ts/src/core/skill_learning.ts) can ask the model for a reusable method. For a [generated command](ts/src/core/skill_cli.ts), Weave compares alternatives on synthetic examples. It can combine compatible steps from different candidates. Each candidate runs in a separate process against an in-memory SQLite database with restricted operations and a time limit.

In the [label test](ts/test/core/skill_cli.test.ts), one candidate trims spaces and another converts text to lowercase. Both fail alone. Combining their working steps passes all three examples.

An update must demonstrate an improvement and pass earlier controls alongside the new examples. A verified revision activates automatically. The previous version supports rollback. Passing examples establish behaviour on those cases alone. These changes affect project tools. Updating the application requires a separate installation.

## Check the design

- [Journal tests](ts/test/core/continuity.test.ts): rollover within a tool turn, restart, and profile isolation.
- [Task tests](ts/test/core/tasks.test.ts): dependency changes, stale updates, workspace separation, and delivery permissions.
- [Recovery tests](ts/test/core/loop_recovery.test.ts): interrupted work and replay decisions.
- [Tool tests](ts/test/core/skill_cli.test.ts): automatic reuse, rejected regressions, stale revisions, and rollback.
- [Mac checks](ts/scripts/mac/verify-home.mjs): onboarding, private workspace boundaries, model selection, and restart.

[Install Weave](README.md#install-weave-on-your-mac) · [Build and run the focused tests](BUILD.md)
