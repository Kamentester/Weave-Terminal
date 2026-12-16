import { execFileSync } from "child_process";
import type { Tool, ToolResult } from "../core/types.js";

/**
 * web_search — Firecrawl primary, DuckDuckGo fallback.
 *
 * Shells out to `firecrawl search <query> --json --limit N` and parses the
 * compact JSON envelope. If Firecrawl is unavailable, unauthenticated, or
 * errors, it falls back to a no-dependency DuckDuckGo HTML scrape so the tool
 * degrades gracefully instead of failing outright.
 */

// ── Firecrawl ────────────────────────────────────────────────────────────────

interface FirecrawlSearchResult {
  url: string;
  title: string;
  description: string;
  position: number;
}

interface FirecrawlSearchEnvelope {
  success: boolean;
  data?: {
    web?: FirecrawlSearchResult[];
  };
  error?: string;
}

async function searchFirecrawl(
  query: string,
  maxResults: number,
): Promise<ToolResult> {
  try {
    const stdout = execFileSync(
      "firecrawl",
      ["search", query, "--json", "--limit", String(maxResults)],
      {
        encoding: "utf-8",
        timeout: 60_000,
        maxBuffer: 1024 * 1024 * 5,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const envelope = JSON.parse(stdout) as FirecrawlSearchEnvelope;

    if (!envelope.success) {
      // Handled by caller as a fallback signal.
      return {
        status: "error",
        output: `Firecrawl search failed: ${envelope.error ?? "unknown error"}`,
      };
    }

    const results = envelope.data?.web ?? [];
    if (results.length === 0) {
      return { status: "ok", output: "No results found." };
    }

    return {
      status: "ok",
      output: formatResults(
        results.map((r) => ({
          title: r.title,
          url: r.url,
          snippet: r.description?.trim() ?? "",
        })),
      ),
    };
  } catch (err: any) {
    // ENOENT — binary not on PATH; anything else — non-zero exit / timeout.
    const reason =
      err?.code === "ENOENT"
        ? "Firecrawl CLI not found on PATH"
        : [err?.stdout, err?.stderr].filter(Boolean).join("\n").trim() ||
          (err?.message ?? String(err));
    return { status: "error", output: `Firecrawl unavailable: ${reason}` };
  }
}

// ── DuckDuckGo fallback ──────────────────────────────────────────────────────

const DUCKDUCKGO_URL = "https://html.duckduckgo.com/html/";

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

async function searchDuckDuckGo(
  query: string,
  maxResults: number,
): Promise<ToolResult> {
  try {
    const url = `${DUCKDUCKGO_URL}?q=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; Weave/1.0)" },
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      return { status: "error", output: `DuckDuckGo search failed: HTTP ${res.status}` };
    }

    const html = await res.text();
    const results = parseDuckDuckGoHtml(html, maxResults);

    if (results.length === 0) {
      return { status: "ok", output: "No results found." };
    }

    return { status: "ok", output: formatResults(results) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "error", output: `DuckDuckGo search failed: ${msg}` };
  }
}

function parseDuckDuckGoHtml(html: string, maxResults: number): SearchResult[] {
  const results: SearchResult[] = [];
  const resultPattern =
    /<a[^>]*class="result__a"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;

  let match;
  while ((match = resultPattern.exec(html)) && results.length < maxResults) {
    let url = match[1];
    const uddgMatch = url.match(/uddg=([^&]+)/);
    if (uddgMatch) {
      url = decodeURIComponent(uddgMatch[1]);
    }
    const title = stripHtml(match[2]);
    const snippet = stripHtml(match[3]);
    if (title && url) {
      results.push({ title, url, snippet });
    }
  }
  return results;
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// ── Shared formatting ────────────────────────────────────────────────────────

function formatResults(results: SearchResult[]): string {
  return results
    .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`)
    .join("\n\n");
}

// ── Tool ──────────────────────────────────────────────────────────────────────

export const webSearchTool: Tool = {
  name: "web_search",
  description:
    "Search the web using Firecrawl (DuckDuckGo fallback). Returns titles, URLs, and snippets.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Search query",
      },
      max_results: {
        type: "number",
        description: "Maximum number of results (default: 5)",
      },
    },
    required: ["query"],
  },
  safety: {
    side_effect: "network",
    permission: "prompt",
    reason: "Searches the internet",
  },
  async run(args): Promise<ToolResult> {
    const query = args.query as string;
    const maxResults = (args.max_results as number) ?? 5;

    if (!query) {
      return { status: "error", output: "Error: query is required" };
    }

    const primary = await searchFirecrawl(query, maxResults);
    if (primary.status === "ok") {
      return primary;
    }

    // Firecrawl failed — degrade to DuckDuckGo.
    const fallback = await searchDuckDuckGo(query, maxResults);
    if (fallback.status === "ok") {
      return fallback;
    }

    // Both failed — surface both reasons.
    return {
      status: "error",
      output: `${primary.output}\nDuckDuckGo fallback also failed: ${fallback.output}`,
    };
  },
};