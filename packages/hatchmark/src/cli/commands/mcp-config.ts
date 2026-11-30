import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { VERSION } from "../../version.js";
import type { CommandResult } from "../io.js";
import { usageError } from "../usage.js";
import type { InstallStatus, SkillAgent } from "./skills.js";

export const MCP_CONFIGS = {
  claude: ".mcp.json",
  codex: ".codex/config.toml",
} as const satisfies Record<SkillAgent, string>;

const SERVER = "hatchmark";
const FS_ERRORS = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC"]);

export type McpConfigStatus =
  | "missing"
  | "current"
  | "stale"
  | "foreign"
  | "blocked"
  | "invalid"
  | "unreadable";

interface Entry {
  command: string;
  args: string[];
}

export interface McpConfig {
  agent: SkillAgent;
  file: string;
  path: string;
  status: McpConfigStatus;
  expected: Entry;
  text?: string;
  servers?: Record<string, unknown>;
  version?: string;
  problem?: string;
}

export interface McpPlan {
  agent: SkillAgent;
  file: string;
  path: string;
  status: InstallStatus;
  text: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function expectedEntry(root: string): Promise<Entry> {
  const manifest: unknown = await readFile(path.join(root, "package.json"), "utf8")
    .then((text) => JSON.parse(text) as unknown)
    .catch(() => undefined);
  const depends =
    isRecord(manifest) &&
    [manifest.dependencies, manifest.devDependencies].some(
      (deps) => isRecord(deps) && SERVER in deps,
    );
  return {
    command: "npx",
    args: depends ? [SERVER, "mcp"] : ["-y", `${SERVER}@${VERSION}`, "mcp"],
  };
}

function writtenVersion(entry: unknown): string | null | undefined {
  if (!isRecord(entry) || entry.command !== "npx" || !Array.isArray(entry.args)) return undefined;
  if (Object.keys(entry).some((key) => key !== "command" && key !== "args")) return undefined;
  const args = entry.args as unknown[];
  if (args.length === 2 && args[0] === SERVER && args[1] === "mcp") return null;
  const pinned = /^hatchmark@(\S+)$/.exec(String(args[1]));
  if (args.length === 3 && args[0] === "-y" && pinned !== null && args[2] === "mcp")
    return pinned[1];
  return undefined;
}

const sameEntry = (entry: unknown, expected: Entry) =>
  JSON.stringify(entry) === JSON.stringify(expected);

function servers(agent: SkillAgent, text: string): Record<string, unknown> | string {
  try {
    const data: unknown = agent === "claude" ? JSON.parse(text) : parseToml(text);
    if (!isRecord(data)) return "is not a JSON object";
    const key = agent === "claude" ? "mcpServers" : "mcp_servers";
    const list = data[key] ?? {};
    return isRecord(list) ? list : `has a ${key} that is not a table of servers`;
  } catch (error) {
    return `cannot be parsed (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`;
  }
}

export async function inspectMcpConfig(root: string, agent: SkillAgent): Promise<McpConfig> {
  const file = MCP_CONFIGS[agent];
  const full = path.join(root, file);
  const expected = await expectedEntry(root);
  const config = (status: McpConfigStatus, extra: Partial<McpConfig> = {}): McpConfig => ({
    agent,
    file,
    path: full,
    status,
    expected,
    ...extra,
  });
  let current = root;
  try {
    const parts = file.split("/");
    for (const [i, part] of parts.entries()) {
      current = path.join(current, part);
      const info = await lstat(current).catch((error: { code?: string }) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (info === undefined) return config("missing");
      const last = i === parts.length - 1;
      if (last ? !info.isFile() : !info.isDirectory()) {
        return config("blocked", {
          problem: info.isSymbolicLink()
            ? `${current} is a symlink`
            : `${current} is not a regular ${last ? "file" : "directory"}`,
        });
      }
    }
    const text = await readFile(full, "utf8");
    const list = servers(agent, text);
    if (typeof list === "string") return config("invalid", { text, problem: `${full} ${list}` });
    const entry = list[SERVER];
    if (entry === undefined) return config("missing", { text, servers: list });
    const version = writtenVersion(entry);
    if (version === undefined) return config("foreign", { text, servers: list });
    return config(sameEntry(entry, expected) ? "current" : "stale", {
      text,
      servers: list,
      ...(version === null ? {} : { version }),
    });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== "string" || !FS_ERRORS.has(code)) throw error;
    return config("unreadable", { problem: `${current} cannot be read (${code})` });
  }
}

const tomlEntry = (entry: Entry) =>
  [
    `[mcp_servers.${SERVER}]`,
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
  ].join("\n");

function withoutServer(list: Record<string, unknown>): string {
  const { [SERVER]: _, ...rest } = list;
  return JSON.stringify(rest);
}

function nextToml(config: McpConfig): string | undefined {
  const text = config.text ?? "";
  const lines = text.split("\n");
  const header = /^\s*\[\s*mcp_servers\s*\.\s*(?:hatchmark|"hatchmark")\s*\]\s*(?:#.*)?$/;
  const own = /^\s*\[\s*mcp_servers\s*\.\s*(?:hatchmark|"hatchmark")\s*\./;
  const start = lines.findIndex((line) => header.test(line));
  let next: string;
  if (start === -1) {
    if (config.servers?.[SERVER] !== undefined) return undefined;
    next = `${text.replace(/\s*$/, "")}${text.trim() === "" ? "" : "\n\n"}${tomlEntry(config.expected)}\n`;
  } else {
    let end = start + 1;
    while (end < lines.length && !(/^\s*\[/.test(lines[end] ?? "") && !own.test(lines[end] ?? "")))
      end++;
    while (end > start + 1 && (lines[end - 1] ?? "").trim() === "") end--;
    next = [...lines.slice(0, start), tomlEntry(config.expected), ...lines.slice(end)].join("\n");
  }
  const list = servers("codex", next);
  if (typeof list === "string") return undefined;
  if (!sameEntry(list[SERVER], config.expected)) return undefined;
  if (withoutServer(list) !== withoutServer(config.servers ?? {})) return undefined;
  const { mcp_servers: _a, ...before } = parseToml(text);
  const { mcp_servers: _b, ...after } = parseToml(next);
  return JSON.stringify(before) === JSON.stringify(after) ? next : undefined;
}

function nextJson(config: McpConfig): string {
  const data =
    config.text === undefined ? {} : (JSON.parse(config.text) as Record<string, unknown>);
  const list = isRecord(data.mcpServers) ? data.mcpServers : {};
  return `${JSON.stringify({ ...data, mcpServers: { ...list, [SERVER]: config.expected } }, null, 2)}\n`;
}

function refuseMcp(problems: string[]): CommandResult {
  return usageError(
    "HM0010",
    `cannot write the MCP client config: ${problems.length} file${problems.length === 1 ? "" : "s"} cannot be written safely, so nothing was written`,
    {
      expected: problems,
      help: "--force replaces a hatchmark server entry that Hatchmark did not write; symlinks, files that do not parse and unreadable paths are never written, so fix them or choose another --agent",
    },
  );
}

export async function planMcpConfigs(
  root: string,
  agents: readonly SkillAgent[],
  force: boolean,
): Promise<McpPlan[] | CommandResult> {
  const plans: McpPlan[] = [];
  const problems: string[] = [];
  for (const agent of agents) {
    const config = await inspectMcpConfig(root, agent);
    const { file, path: full } = config;
    if (config.status === "current") {
      plans.push({ agent, file, path: full, status: "unchanged", text: config.text ?? "" });
      continue;
    }
    if (config.problem !== undefined) {
      problems.push(config.problem);
      continue;
    }
    if (config.status === "foreign" && !force) {
      problems.push(`${full} has a hatchmark server entry that Hatchmark did not write`);
      continue;
    }
    const text = agent === "claude" ? nextJson(config) : nextToml(config);
    if (text === undefined) {
      problems.push(
        `${full} defines the hatchmark server in a form Hatchmark cannot edit in place; write it as a [mcp_servers.hatchmark] table`,
      );
      continue;
    }
    plans.push({
      agent,
      file,
      path: full,
      status: config.text === undefined ? "created" : "updated",
      text,
    });
  }
  return problems.length > 0 ? refuseMcp(problems) : plans;
}

export async function writeMcpConfigs(plans: readonly McpPlan[]): Promise<string | undefined> {
  let current = "";
  try {
    for (const plan of plans) {
      if (plan.status === "unchanged") continue;
      current = plan.path;
      await mkdir(path.dirname(plan.path), { recursive: true });
      await writeFile(plan.path, plan.text);
    }
    return undefined;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== "string" || !FS_ERRORS.has(code)) throw error;
    return `${current} cannot be written (${code})`;
  }
}
