import { readFileSync } from "fs";
import { resolve, extname } from "path";
import type { Tool, ToolResult } from "../core/types.js";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

export function readFileTool(cwd: string): Tool {
  return {
    name: "read_file",
    description:
      "Read the contents of a file. Returns the file content with line numbers. For image files, returns base64-encoded image data.",
    parameters: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Absolute path to the file to read",
        },
        offset: {
          type: "number",
          description: "Line number to start reading from (1-indexed)",
        },
        limit: {
          type: "number",
          description: "Maximum number of lines to return",
        },
      },
      required: ["file_path"],
    },
    safety: {
      side_effect: "read",
      permission: "allow",
      reason: "Reading files is always safe",
    },
    run(args): ToolResult {
      if (!args.file_path || typeof args.file_path !== "string") {
        return { status: "error", output: "Error: file_path is required (must be a string)." };
      }
      const filePath = resolve(args.file_path);
      const ext = extname(filePath).toLowerCase();

      // Handle image files
      if (IMAGE_EXTENSIONS.has(ext)) {
        try {
          const buf = readFileSync(filePath);
          const mediaType = MIME_MAP[ext] ?? "application/octet-stream";
          return {
            status: "ok",
            output: `[Image: ${filePath} (${mediaType}, ${buf.length} bytes)]`,
            meta: {
              image_base64: buf.toString("base64"),
              image_media_type: mediaType,
            },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { status: "error", output: `Error reading image: ${msg}` };
        }
      }

      // Text files — validate offset/limit instead of trusting the runtime
      // cast: a string "2" would otherwise concatenate into line labels like
      // "20", and a negative offset would slice from the end of the file.
      const coerceNumber = (value: unknown, name: string, fallback: number): number | string => {
        if (value === undefined || value === null) return fallback;
        const num = typeof value === "number" ? value : Number(value);
        if (!Number.isInteger(num) || num < 1) return `${name} must be a positive integer, got ${JSON.stringify(value)}`;
        return num;
      };
      const offsetOrErr = coerceNumber(args.offset, "offset", 1);
      if (typeof offsetOrErr === "string") return { status: "error", output: offsetOrErr };
      const limitOrErr = coerceNumber(args.limit, "limit", 2000);
      if (typeof limitOrErr === "string") return { status: "error", output: limitOrErr };
      const offset = offsetOrErr;
      const limit = limitOrErr;

      try {
        const content = readFileSync(filePath, "utf-8");
        const lines = content.split("\n");
        const sliced = lines.slice(offset - 1, offset - 1 + limit);
        const numbered = sliced
          .map((line, i) => `${offset + i}: ${line}`)
          .join("\n");
        return { status: "ok", output: numbered };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "error", output: `Error reading file: ${msg}` };
      }
    },
  };
}
