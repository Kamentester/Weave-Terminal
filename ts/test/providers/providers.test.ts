import { describe, it } from "node:test";
import assert from "node:assert/strict";

// ── 1.1 Codex URL construction ───────────────────────────────────────────────

describe("Codex provider URL construction", () => {
  it("produces /responses endpoint from trailing-slash base_url", async () => {
    // We test by importing the module and mocking fetch to capture the URL
    let capturedUrl = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: any, _init?: any) => {
      capturedUrl = typeof url === "string" ? url : url.toString();
      return new Response(JSON.stringify({ error: "test" }), { status: 400 });
    };

    try {
      const { codexProvider } = await import("../../src/providers/codex.js");
      const provider = codexProvider({
        api_key: "test-key",
        base_url: "https://chatgpt.com/backend-api/",
        model: "test-model",
      });

      // Consume the async generator to trigger the fetch
      const gen = provider.stream_completion({
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        model: "test-model",
      });
      for await (const _ of gen) {
        // drain
      }

      assert.equal(
        capturedUrl,
        "https://chatgpt.com/backend-api/codex/responses",
        "URL should target the ChatGPT Codex responses endpoint"
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("produces /responses endpoint from base_url without trailing slash", async () => {
    let capturedUrl = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: any, _init?: any) => {
      capturedUrl = typeof url === "string" ? url : url.toString();
      return new Response(JSON.stringify({ error: "test" }), { status: 400 });
    };

    try {
      const { codexProvider } = await import("../../src/providers/codex.js");
      const provider = codexProvider({
        api_key: "test-key",
        base_url: "https://chatgpt.com/backend-api",
        model: "test-model",
      });

      const gen = provider.stream_completion({
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        model: "test-model",
      });
      for await (const _ of gen) {
        // drain
      }

      assert.equal(
        capturedUrl,
        "https://chatgpt.com/backend-api/codex/responses",
        "URL should target the ChatGPT Codex responses endpoint"
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// ── 1.2 Anthropic tool argument accumulation ─────────────────────────────────

describe("Anthropic provider tool argument streaming", () => {
  it("accumulates multiple input_json_delta chunks into one argument string", async () => {
    const originalFetch = globalThis.fetch;

    // Build SSE events — each sent as a separate chunk with proper framing
    const sseEvents = [
      { type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", content: [], model: "test", stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool_1", name: "test_tool", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"name":' } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"hello"}' } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 50 } },
      { type: "message_stop" },
    ];

    globalThis.fetch = async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          for (const evt of sseEvents) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`));
          }
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    };

    try {
      const { anthropicProvider } = await import("../../src/providers/anthropic.js");
      const provider = anthropicProvider({
        api_key: "test-key",
        model: "test-model",
      });

      const events: any[] = [];
      const gen = provider.stream_completion({
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        model: "test-model",
      });
      for await (const event of gen) {
        events.push(event);
      }

      // Collect tool_call_delta events
      const deltas = events.filter((e) => e.type === "tool_call_delta");
      assert.equal(deltas.length, 2, `should emit 2 tool_call_delta events, got ${deltas.length}: ${JSON.stringify(events.map(e => e.type))}`);

      // Both deltas should reference the same tool_call_id
      assert.equal(deltas[0].tool_call_id, "tool_1");
      assert.equal(deltas[1].tool_call_id, "tool_1");

      // The fragments should be the two partial JSON strings
      assert.equal(deltas[0].arguments_fragment, '{"name":');
      assert.equal(deltas[1].arguments_fragment, '"hello"}');

      // Should also have tool_call_start and tool_call_end
      const starts = events.filter((e) => e.type === "tool_call_start");
      const ends = events.filter((e) => e.type === "tool_call_end");
      assert.equal(starts.length, 1);
      assert.equal(ends.length, 1);
      assert.equal(starts[0].tool_call_id, "tool_1");
      assert.equal(ends[0].tool_call_id, "tool_1");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});



describe("OpenAI-compatible reasoning streaming", () => {
  it("emits reasoning deltas as think-block text", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: "hidden" } }] })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: " thought" } }] })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "visible answer" } }] })}\n\n`));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    };

    try {
      const { openaiProvider } = await import("../../src/providers/openai.js");
      const provider = openaiProvider({ api_key: "test-key", model: "test-model" });
      const events: any[] = [];
      for await (const event of provider.stream_completion({
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        model: "test-model",
        thinking: true,
      })) {
        events.push(event);
      }

      const text = events.filter((e) => e.type === "text").map((e) => e.content).join("");
      assert.equal(text, "<think>hidden thought</think>\nvisible answer");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// ── 1.3 Authorization header spelling ────────────────────────────────────────

describe("Authorization header spelling", () => {
  it("OpenAI provider sends Authorization (not Authorisation)", async () => {
    let capturedHeaders: Record<string, string> = {};
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url: any, init?: any) => {
      capturedHeaders = Object.fromEntries(
        Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)])
      );
      return new Response(JSON.stringify({ choices: [{ delta: {} }] }), { status: 200 });
    };

    try {
      const { openaiProvider } = await import("../../src/providers/openai.js");
      const provider = openaiProvider({
        api_key: "test-key",
        model: "test-model",
      });

      const gen = provider.stream_completion({
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        model: "test-model",
      });
      for await (const _ of gen) {
        // drain
      }

      assert.ok(
        "authorization" in capturedHeaders,
        "should have authorization header"
      );
      assert.ok(
        !("authorisation" in capturedHeaders),
        "should NOT have misspelled authorisation header"
      );
      assert.ok(
        capturedHeaders["authorization"]?.startsWith("Bearer "),
        "should use Bearer token format"
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("Codex provider sends Authorization (not Authorisation)", async () => {
    let capturedHeaders: Record<string, string> = {};
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url: any, init?: any) => {
      capturedHeaders = Object.fromEntries(
        Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)])
      );
      return new Response(JSON.stringify({ error: "test" }), { status: 400 });
    };

    try {
      const { codexProvider } = await import("../../src/providers/codex.js");
      const provider = codexProvider({
        api_key: "test-key",
        base_url: "https://chatgpt.com/backend-api/",
        model: "test-model",
      });

      const gen = provider.stream_completion({
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        model: "test-model",
      });
      for await (const _ of gen) {
        // drain
      }

      assert.ok(
        "authorization" in capturedHeaders,
        "should have authorization header"
      );
      assert.ok(
        !("authorisation" in capturedHeaders),
        "should NOT have misspelled authorisation header"
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// ── 1.4 max_tokens threading ────────────────────────────────────────────────

describe("max_tokens threading", () => {
  it("OpenAI provider honours an explicit max_tokens in the request body", async () => {
    let capturedBody: any;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url: any, init?: any) => {
      capturedBody = JSON.parse(init?.body ?? "{}");
      return new Response(
        JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }),
        { status: 200 }
      );
    };

    try {
      const { openaiProvider } = await import("../../src/providers/openai.js");
      const provider = openaiProvider({
        api_key: "test-key",
        model: "test-model",
        max_tokens: 8192,
      });

      const gen = provider.stream_completion({
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        model: "test-model",
      });
      for await (const _ of gen) { /* drain */ }

      assert.equal(capturedBody.max_tokens, 8192, "explicit max_tokens should reach the request body");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("OpenAI provider defaults max_tokens to 4096 when unset", async () => {
    let capturedBody: any;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url: any, init?: any) => {
      capturedBody = JSON.parse(init?.body ?? "{}");
      return new Response(
        JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }),
        { status: 200 }
      );
    };

    try {
      const { openaiProvider } = await import("../../src/providers/openai.js");
      const provider = openaiProvider({
        api_key: "test-key",
        model: "test-model",
      });

      const gen = provider.stream_completion({
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        model: "test-model",
      });
      for await (const _ of gen) { /* drain */ }

      assert.equal(capturedBody.max_tokens, 4096, "unset max_tokens should default to 4096");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("createProvider threads profile.max_tokens into the provider", async () => {
    let capturedBody: any;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url: any, init?: any) => {
      capturedBody = JSON.parse(init?.body ?? "{}");
      return new Response(
        JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }),
        { status: 200 }
      );
    };

    try {
      const { createProvider } = await import("../../src/providers/index.js");
      const provider = createProvider({
        name: "openai",
        kind: "openai",
        api_key: "test-key",
        model: "test-model",
        max_tokens: 16384,
      });

      const gen = provider.stream_completion({
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        model: "test-model",
      });
      for await (const _ of gen) { /* drain */ }

      assert.equal(capturedBody.max_tokens, 16384, "profile.max_tokens should reach the request body via createProvider");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Codex multi-turn history", () => {
  it("serialises assistant history as output_text", async () => {
    let capturedBody: any;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url: any, init?: any) => {
      capturedBody = JSON.parse(String(init?.body));
      return new Response("", { status: 400 });
    };

    try {
      const { codexProvider } = await import("../../src/providers/codex.js");
      const provider = codexProvider({
        api_key: "test-key",
        base_url: "https://chatgpt.com/backend-api/",
        model: "gpt-5.4",
      });
      const gen = provider.stream_completion({
        messages: [
          { role: "user", content: "first" },
          { role: "assistant", content: "answer" },
          { role: "user", content: "second" },
        ],
        tools: [],
        model: "gpt-5.4",
      });
      for await (const _ of gen) { /* drain */ }

      assert.equal(capturedBody.input[0].content[0].type, "input_text");
      assert.equal(capturedBody.input[1].content[0].type, "output_text");
      assert.equal(capturedBody.input[2].content[0].type, "input_text");
      assert.equal(capturedBody.store, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Ollama provider connection failure handling", () => {
  it("yields a structured error naming the local server instead of throwing", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new TypeError("fetch failed");
    };

    try {
      const { ollamaProvider } = await import("../../src/providers/ollama.js");
      const provider = ollamaProvider({ model: "test-model", base_url: "http://localhost:11434" });

      const events: Array<{ type: string; error?: string }> = [];
      let threw = false;
      try {
        for await (const event of provider.stream_completion({
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          model: "test-model",
        })) {
          events.push({ type: event.type, error: (event as { error?: string }).error });
        }
      } catch {
        threw = true;
      }

      assert.equal(threw, false, "a connection failure must never throw to the loop");
      const errorEvents = events.filter((e) => e.type === "error");
      assert.ok(errorEvents.length >= 1, "must yield a structured error event");
      assert.ok(!/fetch failed/i.test(errorEvents[0].error ?? ""));
      assert.ok(/ollama|server|running/i.test(errorEvents[0].error ?? ""),
        `must point the user at the actual cause: ${errorEvents[0].error}`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Codex provider connection failure handling", () => {
  it("yields a structured, user-readable error instead of throwing fetch failed", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new TypeError("fetch failed"); // undici's raw connection error
    };

    try {
      const { codexProvider } = await import("../../src/providers/codex.js");
      const provider = codexProvider({
        api_key: "test-key",
        base_url: "https://chatgpt.com/backend-api/",
        model: "test-model",
      });

      const events: Array<{ type: string; error?: string }> = [];
      let threw = false;
      try {
        for await (const event of provider.stream_completion({
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          model: "test-model",
        })) {
          events.push({ type: event.type, error: (event as { error?: string }).error });
        }
      } catch {
        threw = true;
      }

      assert.equal(threw, false, "a connection failure must never throw to the loop");
      const errorEvents = events.filter((e) => e.type === "error");
      assert.ok(errorEvents.length >= 1, "must yield a structured error event");
      assert.ok(!/fetch failed/i.test(errorEvents[0].error ?? ""),
        `the raw undici message must not reach the user: ${errorEvents[0].error}`);
      assert.ok(/connect|network|internet|reach/i.test(errorEvents[0].error ?? ""),
        "the message must tell the user what is actually wrong");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
