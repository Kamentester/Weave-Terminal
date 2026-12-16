/**
 * Model auto-detection — fetch available models from providers.
 */

export interface ModelInfo {
  id: string;
  name: string;
}

/**
 * Fetch available models from an OpenAI-compatible endpoint.
 * Works with Ollama, LM Studio, vLLM, OpenAI, etc.
 */
export async function fetchModels(
  baseUrl: string,
  apiKey: string
): Promise<ModelInfo[]> {
  try {
    const res = await fetch(`${baseUrl}/models`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) return [];

    const data: any = await res.json();
    const models = data.data ?? data.models ?? [];

    return models.map((m: any) => ({
      id: m.id ?? m.name ?? String(m),
      name: m.id ?? m.name ?? String(m),
    }));
  } catch {
    return [];
  }
}

/**
 * Fetch models from Anthropic (hardcoded list — no API endpoint).
 */
export function getAnthropicModels(): ModelInfo[] {
  return [
    { id: "claude-sonnet-4-20250514", name: "Claude Sonnet 4" },
    { id: "claude-3-5-sonnet-20241022", name: "Claude 3.5 Sonnet" },
    { id: "claude-3-5-haiku-20241022", name: "Claude 3.5 Haiku" },
    { id: "claude-3-opus-20240229", name: "Claude 3 Opus" },
  ];
}

/**
 * Fetch models from Google (hardcoded list — no simple endpoint).
 */
export function getGoogleModels(): ModelInfo[] {
  return [
    { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
    { id: "gemini-2.0-flash", name: "Gemini 2.0 Flash" },
  ];
}

/**
 * Fetch models from OpenAI.
 */
export function getOpenAIModels(): ModelInfo[] {
  return [
    { id: "gpt-4o", name: "GPT-4o" },
    { id: "gpt-4o-mini", name: "GPT-4o Mini" },
    { id: "gpt-4-turbo", name: "GPT-4 Turbo" },
    { id: "o1", name: "o1" },
    { id: "o1-mini", name: "o1 Mini" },
  ];
}

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// Pi 1.10.0, providers/data/openai-codex.json. Keep Weave's login default first.
const generatedAt = Date.parse("2026-12-11T22:05:30.887Z");
const bundled = [
  "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-5.6-luna",
  "gpt-5.6-sol", "gpt-5.6-terra", "gpt-6-astra", "gpt-6-luna",
  "gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-astra",
].map(id => ({ id, name: id.replace(/^gpt-/, "GPT-").replace(/-([a-z])/, (_, c) => " " + c.toUpperCase()) }));
const catalogUrl = "https://pi.dev/api/models/providers/openai-codex?types=chat%2Cimage%2Cclassifier";
const interval = 4 * 60 * 60 * 1000;
const directory = join(homedir(), ".config", "weave");
const cacheFile = join(directory, "codex-models.json");
type Catalog = { checkedAt: number; lastModified: number; etag?: string; models: ModelInfo[] };

// Only display data crosses this boundary. The provider owns routing and credentials.
function chatModels(value: unknown): ModelInfo[] {
  if (!value || typeof value !== "object") return [];
  const rows = "models" in value ? value.models : Object.values(value);
  if (!Array.isArray(rows)) return [];
  return rows.flatMap(m => {
    if (!m || (m.type !== undefined && m.type !== "chat") ||
        (m.provider !== undefined && m.provider !== "openai-codex") ||
        typeof m.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(m.id) ||
        typeof m.name !== "string" || !/^[\x20-\x7e]{1,120}$/.test(m.name) || !m.name.trim()) return [];
    return [{id: m.id, name: m.name}];
  });
}

function cachedCatalog(): Catalog | undefined {
  try {
    const entry = JSON.parse(readFileSync(cacheFile, "utf8"));
    const models = chatModels(entry.models);
    if (models.length && Number.isFinite(entry.lastModified) && entry.lastModified > generatedAt &&
        Number.isFinite(entry.checkedAt) && entry.checkedAt <= Date.now()) {
      return { models, checkedAt: entry.checkedAt, lastModified: entry.lastModified,
        etag: typeof entry.etag === "string" ? entry.etag : undefined };
    }
  } catch { /* The bundled list also works on first launch. */ }
}

function merged(entry?: Catalog): ModelInfo[] {
  return [...new Map([...bundled, ...(entry?.models ?? [])].map(m => [m.id, m])).values()];
}

export function getCodexModels(): ModelInfo[] {
  return merged(cachedCatalog());
}

export async function refreshCodexModels(): Promise<ModelInfo[]> {
  const previous = cachedCatalog();
  if (process.env.WEAVE_OFFLINE || (previous && Date.now() - previous.checkedAt < interval)) return merged(previous);
  let current = previous;
  try {
    const response = await fetch(catalogUrl, {
      headers: { accept: "application/json", ...(previous?.etag ? { "if-none-match": previous.etag } : {}) },
      redirect: "error", credentials: "omit", signal: AbortSignal.timeout(4000),
    });
    const checkedAt = Date.now();
    if (response.status === 304 && previous) {
      current = { ...previous, checkedAt };
    } else {
      const lastModified = Date.parse(response.headers.get("last-modified") ?? "");
      if (!response.ok || !(lastModified > generatedAt) || (previous && lastModified < previous.lastModified)) return merged(previous);
      const models = chatModels(await response.json());
      if (!models.length) return merged(previous);
      current = { models, checkedAt, lastModified, etag: response.headers.get("etag") ?? undefined };
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = `${cacheFile}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(current), { flag: "wx", mode: 0o600 });
    try { renameSync(temp, cacheFile); }
    catch (error) { unlinkSync(temp); throw error; }
  } catch { /* A failed refresh or read-only home must not block model selection. */ }
  return merged(current);
}
