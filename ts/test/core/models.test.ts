import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTestCwd } from "../fixtures.js";

const home = mkdtempSync(join(tmpdir(), "weave-models-"));
process.env.HOME = home;
delete process.env.WEAVE_OFFLINE;
const { getCodexModels, refreshCodexModels } = await import("../../src/core/models.js");
const { chooseModel } = await import("../../src/core/terminal_session.js");
const { codexProviderProfile } = await import("../../src/core/codex_oauth.js");

test("ChatGPT catalog merges safe chat data, revalidates and survives offline use", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; cleanupTestCwd(home); });
  const profile = codexProviderProfile();
  assert.equal(profile.model, "gpt-6.1-terra");
  assert.equal(chooseModel(profile, "GPT-6 Luna"), "gpt-6-luna");
  assert.equal(chooseModel(profile, "GPT-5.6 Luna"), "gpt-5.6-luna");
  const baseline = getCodexModels();
  assert.equal(baseline.length, 11);
  const calls: Request[] = [];
  const headers = { "last-modified": "Tue, 15 Dec 2026 13:27:39 GMT", etag: '"v1"' };
  globalThis.fetch = async (url, opts) => {
    calls.push(new Request(url, opts));
    return Response.json([
      { id: "gpt-new", name: "GPT New", baseUrl: "https://invalid.example" },
      { id: "gpt-6-luna", name: "GPT-6 Luna" },
      { id: "image", name: "Image", type: "image" },
      { id: "wrong", name: "Other", provider: "other" },
      { id: "escape", name: "\x1b[2J" },
    ], { headers });
  };
  const updated = await refreshCodexModels();
  assert.equal(updated.length, 12);
  assert.equal(chooseModel(profile, "GPT New"), "gpt-new");
  assert.deepEqual(await refreshCodexModels(), updated);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.split("?")[0], "https://pi.dev/api/models/providers/openai-codex");
  assert.equal(calls[0].credentials, "omit");
  assert.deepEqual([...calls[0].headers.keys()], ["accept"]);
  const file = join(home, ".config", "weave", "codex-models.json");
  const raw = readFileSync(file, "utf8");
  assert.doesNotMatch(raw, /invalid.example/);
  const expire = () => writeFileSync(file, JSON.stringify({ ...JSON.parse(raw), checkedAt: Date.now() - 14400001 }));
  expire();
  globalThis.fetch = async (url, opts) => {
    calls.push(new Request(url, opts));
    return new Response(null, { status: 304 });
  };
  assert.deepEqual(await refreshCodexModels(), updated);
  assert.equal(calls[1].headers.get("if-none-match"), headers.etag);
  await refreshCodexModels();
  assert.equal(calls.length, 2);
  expire();
  globalThis.fetch = async () => Response.json([], { headers });
  assert.deepEqual(await refreshCodexModels(), updated);
  globalThis.fetch = async () => { throw Error("offline"); };
  assert.deepEqual(await refreshCodexModels(), updated);
  writeFileSync(file, "{");
  assert.deepEqual(await refreshCodexModels(), baseline);
});
