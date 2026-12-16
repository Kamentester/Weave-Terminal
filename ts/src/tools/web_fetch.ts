import type { Tool, ToolResult } from "../core/types.js";

const MAX_OUTPUT_CHARS = 5000;

export const webFetchTool: Tool = {
  name: "web_fetch",
  description: "Fetch content from a URL. Returns text content of web pages, JSON, or plain text.",
  parameters: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "URL to fetch",
      },
    },
    required: ["url"],
  },
  safety: {
    side_effect: "network",
    permission: "prompt",
    reason: "Fetches content from a URL",
  },
  async run(args): Promise<ToolResult> {
    const url = args.url as string;

    if (!url) {
      return { status: "error", output: "Error: url is required" };
    }

    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; Weave/1.0)",
          Accept: "text/html,application/json,text/plain,*/*",
        },
        signal: AbortSignal.timeout(15_000),
        // Redirect destinations require their own exact network approval. Do not
        // follow automatically because that would widen the approved effect.
        redirect: "manual",
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        return {
          status: "error",
          output: location
            ? `Redirect requires separate approval: ${new URL(location, url).toString()}`
            : `Redirect blocked: HTTP ${res.status}`,
        };
      }

      if (!res.ok) {
        return { status: "error", output: `Fetch failed: HTTP ${res.status}` };
      }

      const contentType = res.headers.get("content-type") ?? "";
      const text = await res.text();

      let output: string;

      if (contentType.includes("application/json")) {
        // JSON — return formatted
        try {
          const parsed = JSON.parse(text);
          output = JSON.stringify(parsed, null, 2);
        } catch {
          output = text;
        }
      } else if (contentType.includes("text/html")) {
        // HTML — strip tags to get readable text
        output = stripHtmlTags(text);
      } else {
        // Plain text or other
        output = text;
      }

      // Cap output
      if (output.length > MAX_OUTPUT_CHARS) {
        output = output.slice(0, MAX_OUTPUT_CHARS) + "\n\n[Truncated at 5000 characters]";
      }

      return { status: "ok", output };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { status: "error", output: `Fetch failed: ${msg}` };
    }
  },
};

function stripHtmlTags(html: string): string {
  return (
    html
      // Remove script and style blocks
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      // Remove HTML comments
      .replace(/<!--[\s\S]*?-->/g, "")
      // Replace block elements with newlines
      .replace(/<\/?(div|p|br|hr|h[1-6]|li|tr|blockquote)[^>]*>/gi, "\n")
      // Remove all remaining tags
      .replace(/<[^>]+>/g, "")
      // Decode common entities
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, " ")
      // Collapse whitespace
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}
