# Weave

Weave is a personal AI assistant for Mac. You can leave work half-finished, close the app, and pick up the conversation tomorrow.

Say you’re organising a school trip. On Monday, you agree on a budget. On Tuesday, a parent asks about wheelchair access. By Friday, you’ve compared six venues and forgotten why you ruled out the first one.

You can ask Weave:

> Why did we drop the science museum? Find the original note and show me what it said.

Weave can search the conversation and bring back the passage. You can check the wording yourself before you tell thirty families where to meet.

## Getting started

**Weave is in early testing.** We’ve tested the Mac app on Apple silicon. This repository contains the source code. We don’t have a public, ready-to-install Mac download yet.

If you already have the app, open **Weave Terminal**. Weave asks what you’d like to call it and what it should call you. Press **Enter** to skip a question.

Choose **Sign in with ChatGPT**, then **Open Browser**. Sign in and return to Weave. You can type in your own words or paste something with **⌘V**.

Here’s a first conversation you can try with made-up details:

> We have £600 for 30 people, including transport. The coach costs £180. The museum charges £12 per person. Can we afford it? Show me what’s left and what we still need to check.

Now add a detail:

> The museum’s lift will be out of service that week. We need step-free access. Keep the museum on the list in case we change the date.

Quit with **⌘Q**. When you reopen Weave with the same account and provider, ask:

> Where did we get to with the trip?

## Teach it how you work

If Weave writes a long letter when you need a short message for parents, tell it:

> For school trips, put the date, cost, and reply deadline at the top. Keep the rest short enough to read on a phone.

Type `/learn review` to see which preferences Weave has picked up. Choose **Save preference** for anything you want it to remember.

Weave can also make small tools for repetitive jobs. For example, ask it to count lunch choices when one family writes “Veg”, another writes “vegetarian”, and a third leaves the box blank. Tell it to count blanks as “still to reply”. Weave can test a counting rule on examples and automatically save it for the next trip. Check the first count yourself, especially the blanks.

## What Weave remembers

Weave keeps a searchable journal on your Mac. When a conversation gets long, it keeps the latest exchanges and a short note about the work, if one is available. It can look up older details as needed. It can still miss something, so ask for the original wording when a decision matters.

A few shortcuts are useful. Type them where you normally write a message.

| To do this | Type |
| --- | --- |
| See the latest task note, if there is one | `/context` |
| See the tools it has learned | `/skills` |
| Choose a different AI model | `/model` |
| Start a separate conversation | `/new` |

Starting a new conversation leaves the old one on your Mac.

## What leaves your Mac

When you use ChatGPT or another online service, Weave sends it your message and the material it needs to answer. That can include earlier messages, file contents, and results from tools. Learning a new task can also involve extra requests. Your provider’s prices and usage limits apply.

For the school trip, try using counts and made-up names. Leave children’s personal details out of the conversation. If Weave asks for permission to do something you don’t understand, decline and ask it to explain.

## What we’ve tested

We’re designing Weave for Mac because that’s what we use. We don’t have a Windows computer to test it on.

We’ve tested signing in with ChatGPT. We don’t have an Anthropic subscription to test signing in with Claude. The Claude option currently asks for an Anthropic API key, which is separate from a Claude subscription.

## For developers

[Build and test the terminal version](BUILD.md) · [How Weave manages a long conversation](ts/src/core/continuity.ts) · [How it learns a tool](ts/src/core/skill_cli.ts)

## Licence

MIT
