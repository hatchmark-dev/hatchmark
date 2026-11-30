import type { Readable, Writable } from "node:stream";
import { nodeMcpHost, serveStdio } from "../../node/index.js";
import type { CommandHelp } from "../help.js";
import { type CommandContext, EXIT, type PrintedResult } from "../io.js";

export const mcpHelp: CommandHelp = {
  name: "mcp",
  summary:
    "Serve this project's metrics to an AI agent over MCP on stdin and stdout: list and describe metrics and dashboards, and answer questions with the numbers the dashboards show. Read-only.",
  usage: "hatchmark mcp",
  options: [],
  example: {
    command: "claude mcp add hatchmark -- npx hatchmark mcp --cwd /path/to/project",
    description: "Connects Claude Code to the project's metrics.",
  },
};

export async function mcp(
  ctx: CommandContext,
  streams: { stdin?: Readable; stdout?: Writable } = {},
): Promise<PrintedResult> {
  await serveStdio(nodeMcpHost(ctx.root, ctx.io.env), streams.stdin, streams.stdout);
  return { exitCode: EXIT.ok, printed: true };
}
