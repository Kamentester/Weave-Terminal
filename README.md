# Weave

**Name your agent. Tell it how you work. Give it the job.**

Weave is a personal AI assistant for consultants, analysts, and researchers. Give it a brief in plain English. It can work through your notes, run the numbers, and draft a recommendation while you get on with something else.

## Install Weave on your Mac

**We recommend the [one-command installer](https://github.com/Kamentester/Weave-Terminal/blob/7d3ea2912eed8ea62dcf238673cb8eb25c63af32/install.sh).** It builds Weave on your Mac. You’ll need Apple silicon and macOS 14 or later.

Press **⌘ Space**, type **Terminal**, and press **Return**. Copy this line, paste it into Terminal, and press **Return**:

```sh
curl -qfsSL https://raw.githubusercontent.com/Kamentester/Weave-Terminal/7d3ea2912eed8ea62dcf238673cb8eb25c63af32/install.sh | /bin/bash
```

If the installer asks for Apple’s Command Line Tools, run `xcode-select --install`. Finish the installation, then paste the Weave command again.

When the installer finishes, open Finder and press **⇧⌘H** to go to your home folder. Open **Applications**, then **Weave Terminal**.

1. **Name your agent.** Tell it what to call you, too.
2. **Tell it how you work.** Try “Use British English. Lead with the decision. Flag any figure you can’t verify.”
3. **Choose a model.** Select **Sign in with ChatGPT**, then **Open Browser**. For a local model, start [Ollama](https://ollama.com/) with a downloaded model before setup and choose **Ollama (running on your computer)**.

Now give your agent an assignment. You set the goal and decide where it should stop for your approval. Weave can work out the steps.

## The client just cut the budget by 20%

It’s Thursday afternoon. You have three proposals, a week of interview notes, and a steering committee meeting at nine. Paste the relevant material into Weave and give it a brief:

> We now have £480,000. Compare all three proposals against the new ceiling. Include implementation costs. Flag anything the suppliers priced differently. Draft a one-page recommendation and give me the strongest argument against it. Show me where each figure came from.

Weave can put annual fees and three-year quotes on the same footing, check the totals, and draft the brief. A blank beside migration costs deserves a follow-up question. Treating it as zero could make for a very expensive meeting.

**Ask for a second pair of eyes.** Type `/delegation` to turn on extra help. Weave can give a separate reviewer a narrow job, such as checking every total against the original quotes. The reviewer can read the work and report discrepancies without changing your draft.

**Choose where it should pause.** When Weave asks for permission, you can allow an action once, say no, or, where offered, allow that kind of work for the session. If an interruption leaves Weave unsure whether an action ran, you can continue without repeating it.

## Pick up the thread next week

Weave keeps a searchable journal on your Mac. It keeps your working rules and preferences separate from project notes, past mistakes, and sources. Type `/memory` to see what it has saved. Tell it, *“Finance approved the May figures. The April forecast is still in the folder for reference.”* It can record which source to use and bring that distinction back when it matters.

**Automatic rollover** keeps long assignments moving. Every AI model has a limit on how much it can read at once. As you approach that limit, Weave makes room locally. It carries forward recent exchanges, a task note when available, and relevant earlier material. You can keep working without starting a new chat or writing a handover.

Reopen Weave with the same provider profile next week and ask, *“Who said migration was included? Find the original wording.”* Weave can retrieve earlier messages and tool results. Check the passage before you rely on it. A search can miss something, and a supplier can change its mind.

## How Weave learns on the job

**Your preferences.** Tell Weave, *“Lead with the decision. Put assumptions beside the figures. Keep the background for the appendix.”* Weave records corrections it recognises and keeps track of failed attempts. Type `/learn review` to choose which preferences to save. For a standing instruction, try `/rules add Show all costs excluding VAT unless I ask otherwise`.

**Your recurring work.** Suppose each regional office uses a different name for the same cost category. After a successful task, Weave can turn the clean-up into a small reusable tool. It tries different approaches on examples, checks the answers, and activates a working version automatically. Next week it can apply the same rule directly.

**Small, tested updates.** When a new category appears, Weave can improve the tool and rerun the old examples alongside the new ones. Ask Weave to inspect, disable, or roll back a tool. You decide when to update the app itself.

## A lightweight Mac app

The app takes about 291 MiB on disk. Weave keeps working files, memory, and learned tools in a separate folder on your Mac. Choose a hosted service or run a model locally. Local models need additional disk space and memory. Choose one that supports tools if you want Weave to take action.

For a work Mac, check your organisation’s software and data rules first. Hosted services can receive messages, earlier exchanges, file contents, and tool results. Learning can involve extra model calls. Local models can process prompts on your Mac. Weave can still use the network for tasks and model listings.

The installer leaves existing copies alone. To rebuild, quit Weave and move the old app aside first. Your workspace stays in place.

## What we’ve tested

We tested this preview on macOS 27.2.1. We’re designing Weave for Mac because that’s what we use. We don’t have a Windows computer to test it on. We’ve tested ChatGPT sign-in. We don’t have an Anthropic subscription to test Claude sign-in. The Claude option uses a separate Anthropic API key.

[Developer guide](BUILD.md) · [MIT licence](https://github.com/Kamentester/Weave-Terminal/blob/main/LICENSE) · [Report a problem](https://github.com/Kamentester/Weave-Terminal/issues)
