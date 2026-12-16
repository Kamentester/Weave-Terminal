# Weave architecture

Weave runs a personal agent on a Mac. The model proposes actions and interprets results. Weave controls which tools run, records what happened, and selects what the model sees next. The user sets the brief and grants permissions.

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

Take the [bid comparison](README.md#the-client-just-cut-the-budget-by-20). North’s first year of support is included. Three parts of the system have different jobs:

| Question | Owner | What survives |
| --- | --- | --- |
| Where did North confirm the price? | [Conversation journal](ts/src/core/continuity.ts) | The user’s message and the surrounding exchange. |
| Did the last action finish? | [Run state](ts/src/core/run_state.ts) | The current phase, the last confirmed action, and any action with an uncertain outcome. |
| What should we check on the next bid? | [Working rules](ts/src/index.ts) and [preferences](ts/src/core/preference_file.ts) | A reusable instruction, such as checking first-year charges separately. |

A saved preference guides future work. The original message remains the evidence for this particular quote. The user still needs to confirm the supplier’s terms.

## Execution and authority

The [Swift host](ts/scripts/mac/main.swift) embeds Ghostty and launches the bundled Node runtime. It creates a private home at `~/.weave/agent/`, sets the working directory to `workspace/` inside it, and applies a [macOS sandbox profile](ts/scripts/mac/workspace.sb) to the agent process. This limits file access for the agent and its children. Network access remains available. The [standalone terminal build](BUILD.md) runs with the invoking shell’s access.

The [agent loop](ts/src/core/loop.ts) assembles a request, receives a reply, dispatches permitted calls, and returns their results to the model. [Provider adapters](ts/src/providers/index.ts) support hosted services and local inference. A hosted provider receives selected context, including relevant history and tool output.

[Stream assembly](ts/src/core/stream_tool_calls.ts) keeps partial calls separate. The [registry](ts/src/core/registry.ts) applies [policy](ts/src/core/policy.ts) before executing a tool. Policy can allow, deny, or ask. Session grants use an approval key. A retrieved message cannot renew an old approval.

Delegation is off by default. With `/delegation` enabled, the [delegation gate](ts/src/core/delegation_gate.ts) evaluates whether to split the work. [Subagents](ts/src/core/subagent.ts) receive scoped assignments. A reviewer reports findings to the parent, which prepares the answer.

## Continuity and recovery

The SQLite journal stores the conversation independently of the model’s input limit. The scope key combines the resolved working directory with the provider kind, profile name, endpoint, and account identifier. Changing only the model preserves that scope. `/new` starts a separate conversation and leaves earlier records on disk.

Before a model call, Weave estimates the space needed for instructions, tools, the current request, and history. Under pressure it keeps complete recent exchanges and matched tool calls and results where they fit. It can carry short excerpts with record identifiers, a saved task note, and relevant earlier passages. The model can retrieve exact text in pages. Type `/context` to inspect the current budget, rollover count, and task note. Retrieval can miss a relevant record.

After an interruption, [the terminal](ts/src/index.ts) offers recovery choices based on the run state. When an action’s outcome is uncertain, the user can continue without repeating it, retry once, or abandon the interrupted work. Check external effects before choosing a retry.

## Incremental learning

[Built-in hooks](ts/src/hooks/builtins.ts) record recognised signals and tool failures. [Memory](ts/src/core/memory.ts) holds longer-lived notes. The [context router](ts/src/core/overlay_router.ts) selects relevant material for the current request. Use `/memory` to inspect notes and `/learn review` to review preferences.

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
- [Recovery tests](ts/test/core/loop_recovery.test.ts): interrupted work and replay decisions.
- [Tool tests](ts/test/core/skill_cli.test.ts): automatic reuse, rejected regressions, stale revisions, and rollback.
- [Mac checks](ts/scripts/mac/verify-home.mjs): onboarding, private workspace boundaries, model selection, and restart.

[Install Weave](README.md#install-weave-on-your-mac) · [Build and run the focused tests](BUILD.md)
