import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Tool, ToolResult } from "./types.js";

export interface McpServerConfig {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
}

/**
 * Connect to an MCP server and return its tools wrapped as Weave tools.
 */
export async function connectMcpServer(config: McpServerConfig): Promise<Tool[]> {
  const client = new Client(
    { name: "weave", version: "0.1.0" },
    { capabilities: {} }
  );

  if (config.command) {
    // Stdio transport
    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: config.env,
      stderr: "ignore",
    });
    await client.connect(transport);
  } else if (config.url) {
    // For HTTP/SSE transport, we'd need a different transport
    // For now, throw with a helpful message
    throw new Error(
      `HTTP transport for MCP servers is not yet supported. Use stdio transport with "command" instead.`
    );
  } else {
    throw new Error(`MCP server "${config.name}" must specify either "command" or "url".`);
  }

  // Discover tools
  const { tools: mcpTools } = await client.listTools();

  // Wrap each MCP tool as a Weave Tool
  const wrappedTools: Tool[] = mcpTools.map((mcpTool) => ({
    name: `mcp__${config.name}__${mcpTool.name}`,
    description: mcpTool.description ?? `MCP tool: ${mcpTool.name}`,
    parameters: (mcpTool.inputSchema as any) ?? { type: "object", properties: {} },
    safety: {
      side_effect: "network" as const,
      permission: "prompt" as const,
      reason: `MCP server tool from "${config.name}"`,
    },
    async run(args: Record<string, unknown>): Promise<ToolResult> {
      try {
        const result = await client.callTool({
          name: mcpTool.name,
          arguments: args,
        });
        // Extract text content from the result
        const content = result.content;
        let output: string;
        if (Array.isArray(content)) {
          output = content
            .map((block: any) => {
              if (block.type === "text") return block.text;
              return JSON.stringify(block);
            })
            .join("\n");
        } else if (typeof content === "string") {
          output = content;
        } else {
          output = JSON.stringify(content);
        }
        return { status: "ok", output };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "error", output: `MCP tool error: ${msg}` };
      }
    },
  }));

  return wrappedTools;
}

/**
 * Connect to all configured MCP servers and collect their tools.
 * Logs connection failures but doesn't crash.
 */
export async function connectAllMcpServers(
  servers: McpServerConfig[]
): Promise<Tool[]> {
  const allTools: Tool[] = [];

  for (const server of servers) {
    try {
      const tools = await connectMcpServer(server);
      allTools.push(...tools);
      console.error(`[mcp] Connected to "${server.name}": ${tools.length} tools`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[mcp] Failed to connect to "${server.name}": ${msg}`);
    }
  }

  return allTools;
}
