# Weave

**Give your AI agent the whole assignment.**

You ask an AI assistant to compare two bids. Five seconds later, you have a table. You check the small print, put both prices on a three-year basis, chase down an assumption about support, and rewrite the recommendation. Somewhere along the way, you became the assistant.

Weave is a personal AI agent for consultants, analysts, and researchers who work on a Mac. Give it the bids, the spending limit, and the decision you need to make. It works through the comparison, checks the figures, and brings you a recommendation you can challenge. When the supplier changes the terms on Friday, you can pick up where you left off.

**[Install Weave](#install-weave-on-your-mac)** · [Try the bid comparison](#the-client-just-cut-the-budget-by-20) · [Architecture](architecture.md)

## Install Weave on your Mac

**We recommend the [one-command installer](https://github.com/Kamentester/Weave-Terminal/blob/bbaaad7b1125e926d23725664ce880bb0b80cecd/install.sh).** It builds Weave on your Mac. You’ll need Apple silicon and macOS 14 or later.

Press **⌘ Space**, type **Terminal**, and press **Return**. Copy this line, paste it into Terminal, and press **Return**:

```sh
curl -qfsSL https://raw.githubusercontent.com/Kamentester/Weave-Terminal/bbaaad7b1125e926d23725664ce880bb0b80cecd/install.sh | /bin/bash
```

If the installer asks for Apple’s Command Line Tools, run `xcode-select --install`. Finish the installation, then paste the Weave command again.

When the installer finishes, open Finder and press **⇧⌘H** to go to your home folder. Open **Applications**, then **Weave Terminal**.

1. **Name your agent.** Tell it what to call you, too.
2. **Tell it how you work.** Try “Use British English. Lead with the decision. Flag any figure you can’t verify.”
3. **Choose a model.** Select **Sign in with ChatGPT**, then **Open Browser**. For a local model, start [Ollama](https://ollama.com/) with a downloaded model before setup and choose **Ollama (running on your computer)**.

## The client just cut the budget by 20%

You have £480,000 to spend over three years. The steering committee meets tomorrow. Try pasting this into Weave:

> North quoted £414,000 for implementation and £24,000 a year for support. South quoted £462,000 and £4,000 a year. Both contracts run for three years. Our limit is £480,000. Which bid should I recommend on cost? Show the arithmetic and tell me what to check before I sign.

Here’s the comparison if both suppliers charge for support from day one.

| Three-year cost | North | South |
| --- | ---: | ---: |
| Implementation | £414,000 | £462,000 |
| Support | £72,000 | £12,000 |
| **Total** | **£486,000** | **£474,000** |
| Against budget | £6,000 over | £6,000 under |

South is the only bid within budget. Once Weave finishes, close it. Reopen it with the same provider profile and type:

> North just confirmed that the first year of support is included. Update the recommendation. Give me two sentences for the committee.

**The recommendation changes.** North now costs £462,000 over three years, £12,000 less than South. You have £18,000 to spare and a clear explanation for the committee.

## How much of the job can you hand over?

**The work behind the recommendation.** Ask Weave to track the quotes, the totals, and the committee draft. Each task gets its own folder. When you ask Weave to reopen North’s quote, it flags the totals and the draft for another check. Ask “What’s waiting?” when you return.

Type `/` for five controls: `/new`, `/reload`, `/model`, `/thinking`, and `/quit`.

**The follow-through.** When Weave asks permission, approve an action once, decline it, or allow it for the session where offered. If work stops halfway through and Weave can’t tell whether an action finished, you can continue without repeating it.

**The handover.** Weave keeps a searchable journal on your Mac. As the conversation fills the model’s working space, automatic rollover carries the latest exchanges, relevant earlier material, and any saved task note forward. You can keep working. Ask *“Where did North confirm that?”* and check the original wording before you sign.

## What gets easier on the next assignment?

Tell Weave, *“Whenever we compare bids, show me what’s included in year one.”* Ask to review your preferences, then choose which correction to save.

Weave keeps your working rules separate from project notes, sources, and past mistakes. You want the habit of checking first-year charges to travel from one assignment to the next. North’s pricing belongs to this bid.

**Weave builds its own tools for recurring work.** Suppose each office uses a different name for the same cost category. Weave can try several ways to reconcile the labels, test them on examples, and activate a working rule automatically. Next month it can apply that rule directly.

When another office joins, Weave tests an update against both old and new examples. You can ask it to roll back a change or switch a tool off. You decide when to update the app itself.

## A lightweight Mac app

The Mac preview takes about 291 MiB on disk. Weave keeps your workspace and memory separate from the app. Choose a hosted service or run a model locally with Ollama. Local models need additional disk space and memory. Choose one that supports tools for multi-step work.

For a work Mac, check your organisation’s software and data rules first. Hosted services can receive messages, earlier exchanges, file contents, and tool results. Learning can involve extra model calls. Local models can process prompts on your Mac. Weave can still use the network for tasks and model listings.

The installer leaves existing copies alone. To rebuild, quit Weave and move the old app aside first. Your workspace stays in place.

## What we’ve tested

We tested this preview on macOS 27.2.1. We’re designing Weave for Mac because that’s what we use. We don’t have a Windows computer to test it on. We’ve tested ChatGPT sign-in. We don’t have an Anthropic subscription to test Claude sign-in. The Claude option uses a separate Anthropic API key.

[Architecture](architecture.md) · [Developer guide](BUILD.md) · [MIT licence](https://github.com/Kamentester/Weave-Terminal/blob/main/LICENSE) · [Report a problem](https://github.com/Kamentester/Weave-Terminal/issues)
