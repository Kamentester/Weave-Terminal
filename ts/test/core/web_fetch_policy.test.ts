import { it } from "node:test";
import assert from "node:assert/strict";
import { webFetchTool } from "../../src/tools/web_fetch.js";

it("web_fetch does not follow redirects without separate approval", async () => {
  const original = globalThis.fetch;
  let redirectMode: RequestRedirect | undefined;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    redirectMode = init?.redirect;
    return new Response(null, {
      status: 302,
      headers: { location: "https://other.example/final" },
    });
  }) as typeof fetch;
  try {
    const result = await webFetchTool.run({ url: "https://example.test/start" });
    assert.equal(redirectMode, "manual");
    assert.equal(result.status, "error");
    assert.match(result.output, /separate approval/);
    assert.match(result.output, /other\.example\/final/);
  } finally {
    globalThis.fetch = original;
  }
});
