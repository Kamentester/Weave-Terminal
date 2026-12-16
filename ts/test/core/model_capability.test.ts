import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyToolCallCapability,
  buildToolFormatNudge,
} from "../../src/core/model_capability.js";

describe("classifyToolCallCapability", () => {
  it("classifies Claude models as native", () => {
    assert.equal(classifyToolCallCapability("claude-sonnet-4-20250514"), "native");
    assert.equal(classifyToolCallCapability("claude-3-5-haiku-20241022"), "native");
    assert.equal(classifyToolCallCapability("claude-3-opus-20240229"), "native");
  });

  it("classifies GPT models as native", () => {
    assert.equal(classifyToolCallCapability("gpt-4o"), "native");
    assert.equal(classifyToolCallCapability("gpt-4o-mini"), "native");
    assert.equal(classifyToolCallCapability("o1"), "native");
    assert.equal(classifyToolCallCapability("o3-mini"), "native");
  });

  it("classifies Gemini models as native", () => {
    assert.equal(classifyToolCallCapability("gemini-2.5-pro"), "native");
    assert.equal(classifyToolCallCapability("gemini-2.0-flash"), "native");
  });

  it("classifies Gemma models as text", () => {
    assert.equal(classifyToolCallCapability("gemma2:9b"), "text");
    assert.equal(classifyToolCallCapability("gemma3:4b"), "text");
    assert.equal(classifyToolCallCapability("gemma:12b"), "text");
  });

  it("classifies Phi models as text", () => {
    assert.equal(classifyToolCallCapability("phi3:3.8b"), "text");
    assert.equal(classifyToolCallCapability("phi3.5"), "text");
  });

  it("classifies GLM models as native", () => {
    assert.equal(classifyToolCallCapability("glm-4.5-air"), "native");
    assert.equal(classifyToolCallCapability("GLM-4.7-Flash"), "native");
    assert.equal(classifyToolCallCapability("glm-5.2"), "native");
  });

  it("classifies Llama models as unknown", () => {
    assert.equal(classifyToolCallCapability("llama3.1:8b"), "unknown");
    assert.equal(classifyToolCallCapability("llama3.2:3b"), "unknown");
  });

  it("classifies Qwen models as unknown", () => {
    assert.equal(classifyToolCallCapability("qwen2.5:7b"), "unknown");
  });

  it("classifies gpt-oss models as unknown", () => {
    assert.equal(classifyToolCallCapability("gpt-oss:20b"), "unknown");
  });

  it("defaults to unknown for unrecognised models", () => {
    assert.equal(classifyToolCallCapability("some-random-model"), "unknown");
    assert.equal(classifyToolCallCapability(""), "unknown");
  });

  it("is case-insensitive", () => {
    assert.equal(classifyToolCallCapability("GEMMA2:9B"), "text");
    assert.equal(classifyToolCallCapability("Claude-Sonnet-4"), "native");
    assert.equal(classifyToolCallCapability("Phi3"), "text");
    assert.equal(classifyToolCallCapability("GLM-4.5-Air"), "native");
  });
});

describe("buildToolFormatNudge", () => {
  it("tells the model to use tool: prefix notation", () => {
    const nudge = buildToolFormatNudge();
    assert.ok(nudge.includes("tool: tool_name key=value"));
  });

  it("tells the model to wait for results and not fabricate them", () => {
    const nudge = buildToolFormatNudge();
    assert.ok(nudge.includes("wait for the result"));
    assert.ok(nudge.includes("Do not write the result yourself"));
  });

  it("includes an example", () => {
    const nudge = buildToolFormatNudge();
    assert.ok(nudge.includes("read_file file_path=/etc/hosts"));
  });
});