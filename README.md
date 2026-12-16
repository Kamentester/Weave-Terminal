# Weave

**A personal AI assistant for consultants, analysts, and researchers.**

Give Weave an assignment in plain English, from comparing supplier bids to finding contradictions in interview notes. It can work through the steps on its own, check the result, and bring you the questions that need a decision. It remembers where you left off and learns how you like the work done.

[Download Weave for Mac](https://github.com/Kamentester/Weave-Terminal/releases/download/v0.1.0-preview.1/Weave.dmg) · Apple silicon · macOS 14 or later · 100 MiB

This is an early preview. Apple hasn’t notarised it, so macOS may block it. We tested it on macOS 27.2.1. [Installation and model choices](#get-started)

## The client just cut the budget by 20%

It’s Thursday afternoon. You have three proposals, a week of interview notes, and a steering committee meeting at nine. Paste the relevant material into Weave and give it a brief:

> We now have £480,000. Compare all three proposals against the new ceiling. Include implementation costs. Flag anything the suppliers priced differently. Draft a one-page recommendation and give me the strongest argument against it. Show me where each figure came from.

Weave can break the assignment into smaller jobs, run calculations, compare the results, and draft the brief. If one supplier quotes an annual fee and another quotes a three-year total, you can ask it to put both on the same basis. If a supplier left migration costs blank, you want a question for the supplier. Treating a blank as zero could make for a very expensive meeting.

You decide what to recommend. If the committee wants a different spending limit, ask Weave to rerun the comparison and show which conclusions change.

## Pick up the thread next week

Every AI model has a limit on how much it can read at once. Weave keeps a searchable journal on your Mac and gives the model a smaller working set.

**Automatic rollover** keeps a long assignment moving. As the conversation fills up, Weave carries recent exchanges, the latest task note when available, and relevant earlier material into the next stretch of work. It makes room locally, without asking a model to summarise the conversation.

When the brief is ready, close the app and reopen it with the same provider profile. Ask, *“Who said migration was included? Find the original wording.”* Weave can look up the exchange, including earlier tool results. Check the passage before you rely on it. A search can miss something, and a supplier can change its mind.

## Teach it once. Refine it as you go.

**Your preferences.** Tell Weave, *“Lead with the decision. Put assumptions beside the figures. Keep the background for the appendix.”* Weave picks up corrections as you work. Type `/learn review` to choose which ones to save.

**Your recurring work.** Suppose each regional office uses a different name for the same cost category. After a successful task, Weave can turn the clean-up into a small reusable tool. It tries different approaches on examples, checks the answers, and activates a working version automatically. The next report can use the same rule without asking a model to work it out again.

**Small, tested updates.** When a new category appears, Weave can improve the tool and rerun the old examples alongside the new ones. You can inspect the result, disable a tool, or ask Weave to restore the previous version. Those updates apply to the tools it learns. You choose when to install a new version of the app.

## A lightweight workspace with a choice of models

Weave keeps its working files, memory, and learned tools together on your Mac, separate from the app. Its 100 MiB download takes about 291 MiB on disk. You choose the AI model separately, so you can use a hosted service or a model running on your own computer.

A local model needs its own disk space and memory. Choose one that supports tools if you want Weave to take action. The model you choose affects how much it can do independently.

## Get started

1. [Download the disk image](https://github.com/Kamentester/Weave-Terminal/releases/download/v0.1.0-preview.1/Weave.dmg). Open it, drag **Weave Terminal** into **Applications**, and eject the disk image.
2. Open **Weave Terminal**. Answer the introductory questions or press **Enter** to skip one.
3. Choose **Sign in with ChatGPT**, then **Open Browser**. For a local model, start [Ollama](https://ollama.com/) with a downloaded model before setup and choose **Ollama (running on your computer)**.
4. Try the brief above with invented figures. Ask Weave to show its calculations, then change one assumption.

For a work Mac, check your organisation’s software and data rules first. Hosted services can receive messages, earlier exchanges, file contents, and tool results. Learning can involve extra model calls. Local models can process prompts on your Mac. Weave can still use the network for tasks and model listings.

<details>
<summary>Install with one Terminal command</summary>

```sh
curl -qfsSL https://raw.githubusercontent.com/Kamentester/Weave-Terminal/v0.1.0-preview.1/install.sh | /bin/bash
```

The [installer](install.sh) checks the download and installs Weave in your own Applications folder. It leaves an existing copy alone. To update, quit Weave and replace the app in Finder. Your work stays in your home folder.

</details>

## What we’ve tested

We’re designing Weave for Mac because that’s what we use. We don’t have a Windows computer to test it on. We’ve tested ChatGPT sign-in. We don’t have an Anthropic subscription to test Claude sign-in. The Claude option uses a separate Anthropic API key.

[Build from source](BUILD.md) · [MIT licence](LICENSE) · [Report a problem](https://github.com/Kamentester/Weave-Terminal/issues)
