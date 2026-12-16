# Run Weave from source on macOS

These steps build the terminal version. The Mac app also includes a private workspace and its own runtime. The source command runs with your shell’s access, so use a separate trial folder.

## Build

Install [Node.js](https://nodejs.org/) 24.14 or later and Apple’s Command Line Tools. From the source root:

```sh
cd ts
npm ci
npm run build
export WEAVE="$PWD/dist/index.js"
node "$WEAVE" --help
```

## Check the build

From the same directory, run the focused checks for conversation recovery, tool learning, and model selection:

```sh
node --import tsx --test test/core/{continuity,context_window,recall,session,loop_recovery,terminal,skill_cli,models,tasks}.test.ts test/ui/input.test.ts
```

The tests use fixtures. They do not establish access to a live provider account.

## Start a trial

```sh
mkdir -p "$HOME/Weave-trial"
cd "$HOME/Weave-trial"
node "$WEAVE"
```

Choose a provider and follow the setup prompts. Reopen Weave from the same directory with the same provider profile to continue. The shell variable lasts for this terminal session.

Type `/` to see five controls: `/new`, `/reload`, `/model`, `/thinking`, and `/quit`. Reloading keeps the conversation, refreshes profile and model settings, and clears session permissions.

Try “Track the supplier quotes, check the totals, then draft a recommendation.” Ask “What’s waiting?” after you reopen Weave. If a supplier changes a price, ask Weave to reopen the quote check. The totals and recommendation then need a fresh check.

Each task has separate folders for drafts, temporary files, and finished work. They stay in the project’s local state across restarts and new conversations. When Weave asks to copy a finished file into the project, check the destination. The copy requires an unused filename.

## Keep local data private

Keep `.weave/`, `weave.config.json`, and `~/.config/weave/` out of public repositories. They can contain conversation history, tool output, credentials, and personal preferences. Hosted providers receive selected context. Weave checks [Pi’s model catalogue](https://pi.dev/) for ChatGPT model updates.

Project commands that Weave creates for text and JSON use restricted SQL workflows. Each runs in a separate process with an in-memory database. After Weave creates a command, you can pipe input to it from the same project folder:

```sh
printf ' NORTH WEST ' | node "$WEAVE" --skill-cli region-key
```

This example requires a command named `region-key`. Ask Weave to create and test it first. A verified command activates automatically. Ask Weave to inspect, disable, or roll back a command if its output changes unexpectedly.

## Design references

[Posthorse](https://github.com/fitchmultz/pi-posthorse) and [Blackhole](https://github.com/k0valik/pi-blackhole) informed the continuity design. [Harness²](https://github.com/google-research/harness2) inspired the comparison of candidate workflows. [Pi](https://github.com/earendil-works/pi) informed the terminal controls and model catalogue.
