# Weave

**A personal AI assistant for consultants, analysts, and researchers.**

Give Weave a brief in plain English. It can work through a stack of notes, run the numbers, and write a recommendation while you get on with something else. It learns from your corrections and can build small tools for jobs you do every week. No coding required.

[Download Weave for Mac](https://github.com/Kamentester/Weave-Terminal/releases/download/v0.1.0-preview.1/Weave.dmg) · Apple silicon · macOS 14 or later · 100 MiB

This is an early preview. Apple hasn’t notarised it, so macOS may block it. We tested it on macOS 27.2.1. [Installation and model choices](#get-started)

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

## Get started

1. [Download the disk image](https://github.com/Kamentester/Weave-Terminal/releases/download/v0.1.0-preview.1/Weave.dmg). Open it, drag **Weave Terminal** into **Applications**, and eject the disk image.
2. Open **Weave Terminal**. Answer the introductory questions or press **Enter** to skip one.
3. Choose **Sign in with ChatGPT**, then **Open Browser**. For a local model, start [Ollama](https://ollama.com/) with a downloaded model before setup and choose **Ollama (running on your computer)**.
4. Try the brief above with invented figures. Ask Weave to show its calculations, then change one assumption.

For a work Mac, check your organisation’s software and data rules first. Hosted services can receive messages, earlier exchanges, file contents, and tool results. Learning can involve extra model calls. Local models can process prompts on your Mac. Weave can still use the network for tasks and model listings.

<details>
<summary>Build Weave on your Mac with one Terminal command</summary>

You’ll need Apple’s Command Line Tools. If you don’t have them, run `xcode-select --install` and finish the installation first.

```sh
curl -qfsSL https://raw.githubusercontent.com/Kamentester/Weave-Terminal/7d3ea2912eed8ea62dcf238673cb8eb25c63af32/install.sh | /bin/bash
```

The [installer](https://github.com/Kamentester/Weave-Terminal/blob/7d3ea2912eed8ea62dcf238673cb8eb25c63af32/install.sh) downloads a fixed version of Weave’s source code and compiles it on your Mac. It checks the downloads for two prebuilt components, Node.js and the Ghostty terminal library, and uses the project’s locked dependencies. You don’t need Homebrew or a separate Node.js installation.

Open **Weave Terminal** in your home folder’s **Applications** folder. The script leaves existing copies alone. To rebuild, quit Weave and move the old app aside first. Your workspace stays in place.

</details>

## What we’ve tested

We’re designing Weave for Mac because that’s what we use. We don’t have a Windows computer to test it on. We’ve tested ChatGPT sign-in. We don’t have an Anthropic subscription to test Claude sign-in. The Claude option uses a separate Anthropic API key.

[Build from source](BUILD.md) · [MIT licence](https://github.com/Kamentester/Weave-Terminal/blob/main/LICENSE) · [Report a problem](https://github.com/Kamentester/Weave-Terminal/issues)
