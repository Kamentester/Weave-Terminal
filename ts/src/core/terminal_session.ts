import type { Message, ProviderProfile } from "./types.js";
import { listSessionLogs, readSessionLog } from "./recall.js";
import { getObservations } from "./observations.js";
import { distillPreference, entryExistsInPreferences, placePreferenceEntry } from "./preference_file.js";
import { getCodexModels } from "./models.js";

export function chooseModel(profile: ProviderProfile, value: string): string {
  if (profile.kind !== "codex") return value;
  const key = value.trim().toLowerCase();
  const found = getCodexModels().find(m => m.id === key || m.name.toLowerCase() === key);
  if (!found) throw Error("Choose a listed ChatGPT model with /models.");
  return found.id;
}

// Only a completed question and answer return to the conversation. Never
// replay historical tool calls, tool outputs, system prompts, or approvals.
export function recentDialogue(cwd: string): Message[] {
  const file = listSessionLogs(cwd).at(-1);
  if (!file) return [];
  const history: Message[] = [];
  let remaining = 16000;
  for (const record of readSessionLog(file).reverse()) {
    const first = record.raw?.[0], last = record.raw?.at(-1);
    if (first?.role !== "user" || last?.role !== "assistant" || last.tool_calls?.length) continue;
    if (typeof first.content !== "string" || typeof last.content !== "string" || !last.content.trim()) continue;
    remaining -= first.content.length + last.content.length;
    if (remaining < 0) break;
    history.unshift({role:"user",content:first.content},{role:"assistant",content:last.content});
    if (history.length >= 8) break;
  }
  return history;
}

type Select = (choices:string[], title:string) => Promise<number>;

export async function reviewLearning(cwd:string, select:Select):Promise<string> {
  const items = getObservations(cwd,{count:100}).reverse()
    .filter(o=>o.type==="preference" || o.type==="correction")
    .map(o=>({id:o.id,entry:distillPreference(o.summary)}))
    .filter(o=>o.entry && !/[\x00-\x1f\x7f-\x9f]/.test(o.entry) && !entryExistsInPreferences(cwd,o.entry));
  if (!items.length) return "No new preferences or corrections to review.";
  const selected = items[await select(items.map(o=>o.entry),"Review a preference or correction")];
  if (!selected) return "No changes.";
  const decision = await select(["Leave unchanged","Save preference"],"Remember this preference?\n"+selected.entry);
  if (decision !== 1) return "No changes.";
  const current = getObservations(cwd,{count:100}).find(o=>o.id===selected.id);
  if (!current || distillPreference(current.summary)!==selected.entry) return "The observation changed. Review it again.";
  placePreferenceEntry(cwd,selected.entry);
  if (!entryExistsInPreferences(cwd,selected.entry)) throw Error("Could not verify the saved preference.");
  return "Saved preference: "+selected.entry;
}

export function recoveryChoice(uncertain:boolean, choice:number) {
  if (choice===0) return "resume";
  if (uncertain && choice===1) return "retry-uncertain";
  if (choice===(uncertain?2:1)) return "discard";
  return undefined;
}
