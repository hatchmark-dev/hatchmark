import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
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
const TOML_HEADER =
  /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:hatchmark|"hatchmark")[ \t]*\][ \t]*(?:#.*)?\r?$/;
const TOML_SUBTABLE = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:hatchmark|"hatchmark")[ \t]*\./;
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;
const FS_ERRORS = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC"]);

export type McpConfigStatus =
  | "missing"
  | "current"
  | "stale"
  | "foreign"
  | "blocked"
  | "invalid"
  | "unreadable";

export interface Entry {
  command: string;
  args: string[];
}

export interface McpConfig {
  agent: SkillAgent;
  file: string;
  path: string;
  status: McpConfigStatus;
  expected: Entry;
  written?: Entry;
  text?: string;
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

async function expectedEntry(root: string, localCli: string | undefined): Promise<Entry> {
  const manifest: unknown = await readFile(path.join(root, "package.json"), "utf8")
    .then((text) => JSON.parse(text) as unknown)
    .catch(() => undefined);
  const depends =
    isRecord(manifest) &&
    [manifest.dependencies, manifest.devDependencies].some(
      (deps) => isRecord(deps) && SERVER in deps,
    );
  if (depends) return LOCAL_ENTRY;
  if (localCli !== undefined) return { command: "node", args: [localCli, "mcp"] };
  return { command: "npx", args: ["-y", `${SERVER}@>=${VERSION}`, "mcp"] };
}

const LOCAL_ENTRY: Entry = { command: "npx", args: [SERVER, "mcp"] };

const LOCAL_CLI = /[\\/]dist[\\/]cli[\\/]bin\.js$/;

function writtenEntry(
  entry: unknown,
): { entry: Entry; version?: string; orLater?: boolean } | undefined {
  if (!isRecord(entry) || Object.keys(entry).sort().join(",") !== "args,command") return undefined;
  const { command, args } = entry;
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) return undefined;
  const list = args as string[];
  if (command === "node") {
    const [cli = "", sub] = list;
    return list.length === 2 && sub === "mcp" && path.isAbsolute(cli) && LOCAL_CLI.test(cli)
      ? { entry: { command, args: list } }
      : undefined;
  }
  if (command !== "npx") return undefined;
  if (list.length === 2 && list[0] === SERVER && list[1] === "mcp") {
    return { entry: { command, args: list } };
  }
  const [flag, spec, sub] = list;
  const range = spec?.startsWith(`${SERVER}@`) ? spec.slice(SERVER.length + 1) : "";
  const orLater = range.startsWith(">=");
  const version = orLater ? range.slice(2) : range;
  if (list.length === 3 && flag === "-y" && sub === "mcp" && SEMVER.test(version)) {
    return { entry: { command, args: list }, version, orLater };
  }
  return undefined;
}

const sameEntry = (a: Entry, b: Entry) =>
  a.command === b.command && JSON.stringify(a.args) === JSON.stringify(b.args);

export function mcpRuns(entry: Entry): string {
  if (entry.command === "node") return `the hatchmark CLI at ${entry.args[0]}`;
  const spec = entry.args[0] === "-y" ? entry.args[1] : undefined;
  if (spec === undefined) return "the project's installed hatchmark";
  const version = spec.slice(SERVER.length + 1);
  return version.startsWith(">=")
    ? `the project's installed hatchmark, else hatchmark ${version.slice(2)} or later`
    : `hatchmark ${version}`;
}

function parseServers(agent: SkillAgent, text: string): Record<string, unknown> | string {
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

export async function inspectMcpConfig(
  root: string,
  agent: SkillAgent,
  localCli?: string,
): Promise<McpConfig> {
  const file = MCP_CONFIGS[agent];
  const full = path.join(root, file);
  const expected = await expectedEntry(root, localCli);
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
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        await readFile(full),
      );
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return config("invalid", {
        problem: `${full} is not valid UTF-8; add the hatchmark server by hand, ${mcpSnippet({ agent, expected })}`,
      });
    }
    if (text.startsWith("\uFEFF")) {
      return config("invalid", {
        problem: `${full} starts with a byte order mark; add the hatchmark server by hand, ${mcpSnippet({ agent, expected, text })}`,
      });
    }
    const list = parseServers(agent, text);
    if (typeof list === "string") return config("invalid", { text, problem: `${full} ${list}` });
    const entry = list[SERVER];
    if (entry === undefined) return config("missing", { text });
    const written = writtenEntry(entry);
    if (written === undefined || !ownedBytes(agent, text, written.entry)) {
      return config("foreign", { text });
    }
    if (written.entry.command === "node" && !sameEntry(written.entry, expected)) {
      return config("foreign", { text });
    }
    const resolvesInstalled = written.orLater === true && sameEntry(expected, LOCAL_ENTRY);
    return config(sameEntry(written.entry, expected) || resolvesInstalled ? "current" : "stale", {
      text,
      written: written.entry,
      ...(written.version === undefined ? {} : { version: written.version }),
    });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== "string" || !FS_ERRORS.has(code)) throw error;
    return config("unreadable", { problem: `${current} cannot be read (${code})` });
  }
}

const jsonEntry = (entry: Entry) =>
  `{ "command": ${JSON.stringify(entry.command)}, "args": [${entry.args.map((a) => JSON.stringify(a)).join(", ")}] }`;

const tomlTable = (entry: Entry, eol: string) =>
  [
    `[mcp_servers.${SERVER}]`,
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map((a) => JSON.stringify(a)).join(", ")}]`,
  ].join(eol);

const tomlInline = (entry: Entry) =>
  `${SERVER} = { command = ${JSON.stringify(entry.command)}, args = [${entry.args.map((a) => JSON.stringify(a)).join(", ")}] }`;

const INLINE_SERVERS = /^[ \t]*mcp_servers[ \t]*=[ \t]*\{/m;

export function mcpSnippet(config: Pick<McpConfig, "agent" | "expected" | "text">): string {
  if (config.agent === "claude")
    return `under "mcpServers": "${SERVER}": ${jsonEntry(config.expected)}`;
  return INLINE_SERVERS.test(config.text ?? "")
    ? `inside the braces of the mcp_servers = { ... } inline table, after a comma: ${tomlInline(config.expected)}`
    : `the table ${tomlTable(config.expected, "\n")}`;
}

interface Span {
  start: number;
  end: number;
  insert: string;
}

function skipSpace(text: string, i: number): number {
  while (i < text.length && " \t\r\n".includes(text[i] as string)) i++;
  return i;
}

function skipString(text: string, i: number): number {
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === "\\") j++;
    else if (text[j] === '"') return j + 1;
  }
  throw new Error("unterminated string");
}

function skipValue(text: string, i: number): number {
  const c = text[i];
  if (c === '"') return skipString(text, i);
  if (c === "{" || c === "[") {
    let depth = 0;
    for (let j = i; j < text.length; j++) {
      const d = text[j];
      if (d === '"') j = skipString(text, j) - 1;
      else if (d === "{" || d === "[") depth++;
      else if (d === "}" || d === "]") {
        depth--;
        if (depth === 0) return j + 1;
      }
    }
    throw new Error("unterminated value");
  }
  let j = i;
  while (j < text.length && !",}] \t\r\n".includes(text[j] as string)) j++;
  return j;
}

interface Member {
  key: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
}

function objectMembers(text: string, open: number): { members: Member[]; close: number } {
  const members: Member[] = [];
  let i = skipSpace(text, open + 1);
  while (text[i] !== "}") {
    const keyStart = i;
    const keyEnd = skipString(text, i);
    const key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    i = skipSpace(text, keyEnd);
    if (text[i] !== ":") throw new Error("expected a colon");
    const valueStart = skipSpace(text, i + 1);
    const valueEnd = skipValue(text, valueStart);
    members.push({ key, keyStart, valueStart, valueEnd });
    i = skipSpace(text, valueEnd);
    if (text[i] === ",") i = skipSpace(text, i + 1);
  }
  return { members, close: i };
}

function insertMember(text: string, open: number, member: string): Span {
  const { members } = objectMembers(text, open);
  const last = members.at(-1);
  if (last === undefined) return { start: open + 1, end: open + 1, insert: member };
  const lineStart = text.lastIndexOf("\n", last.keyStart) + 1;
  const indent = text.slice(lineStart, last.keyStart);
  const separator = /^[ \t]*$/.test(indent)
    ? `,${text.includes("\r\n") ? "\r\n" : "\n"}${indent}`
    : ", ";
  return { start: last.valueEnd, end: last.valueEnd, insert: `${separator}${member}` };
}

function jsonMember(text: string): { open: number; list?: number; member?: Member } {
  const root = skipSpace(text, 0);
  if (text[root] !== "{") throw new Error("not an object");
  const servers = objectMembers(text, root).members.filter((m) => m.key === "mcpServers");
  if (servers.length === 0) return { open: root };
  const [list] = servers;
  if (servers.length > 1 || list === undefined || text[list.valueStart] !== "{")
    throw new Error("ambiguous mcpServers");
  const own = objectMembers(text, list.valueStart).members.filter((m) => m.key === SERVER);
  if (own.length > 1) throw new Error("duplicate hatchmark entries");
  return { open: root, list: list.valueStart, ...(own[0] ? { member: own[0] } : {}) };
}

function tomlTableSpan(text: string): { start: number; end: number; content: string } | undefined {
  const lines = text.split("\n");
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  const start = lines.findIndex((line) => TOML_HEADER.test(line));
  if (start === -1) return undefined;
  let end = start + 1;
  while (
    end < lines.length &&
    !(/^[ \t]*\[/.test(lines[end] ?? "") && !TOML_SUBTABLE.test(lines[end] ?? ""))
  )
    end++;
  while (end > start + 1 && /^[ \t]*(?:#.*)?\r?$/.test(lines[end - 1] ?? "")) end--;
  const endOffset = Math.min(offsets[end] ?? text.length, text.length);
  const startOffset = offsets[start] ?? 0;
  return {
    start: startOffset,
    end: endOffset,
    content: text.slice(startOffset, endOffset).replace(/\r?\n$/, ""),
  };
}

function ownedBytes(agent: SkillAgent, text: string, entry: Entry): boolean {
  try {
    if (agent === "claude") {
      const { member } = jsonMember(text);
      return (
        member !== undefined && text.slice(member.valueStart, member.valueEnd) === jsonEntry(entry)
      );
    }
    const table = tomlTableSpan(text);
    if (table !== undefined)
      return table.content === tomlTable(entry, text.includes("\r\n") ? "\r\n" : "\n");
    return INLINE_SERVERS.test(text) && text.split(tomlInline(entry)).length === 2;
  } catch {
    return false;
  }
}

function jsonSpan(text: string, entry: Entry): Span {
  const { open, list, member } = jsonMember(text);
  const value = jsonEntry(entry);
  if (list === undefined)
    return insertMember(text, open, `"mcpServers": { "${SERVER}": ${value} }`);
  if (member !== undefined)
    return { start: member.valueStart, end: member.valueEnd, insert: value };
  return insertMember(text, list, `"${SERVER}": ${value}`);
}

function tomlSpan(text: string, entry: Entry): Span {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const table = tomlTable(entry, eol);
  const span = tomlTableSpan(text);
  if (span === undefined) {
    const lead = text === "" ? "" : text.endsWith("\n") ? eol : `${eol}${eol}`;
    return { start: text.length, end: text.length, insert: `${lead}${table}${eol}` };
  }
  const closed = span.end > 0 && text[span.end - 1] === "\n";
  return { start: span.start, end: span.end, insert: `${table}${closed ? eol : ""}` };
}

function edit(config: McpConfig): string | undefined {
  const text = config.text;
  if (text === undefined) {
    return config.agent === "claude"
      ? `{\n  "mcpServers": {\n    "${SERVER}": ${jsonEntry(config.expected)}\n  }\n}\n`
      : `${tomlTable(config.expected, "\n")}\n`;
  }
  try {
    const span =
      config.agent === "claude" ? jsonSpan(text, config.expected) : tomlSpan(text, config.expected);
    const next = text.slice(0, span.start) + span.insert + text.slice(span.end);
    const kept = text.length - span.end;
    if (next.slice(0, span.start) !== text.slice(0, span.start)) return undefined;
    if (next.slice(next.length - kept) !== text.slice(span.end)) return undefined;
    const parse = (t: string) =>
      (config.agent === "claude" ? JSON.parse(t) : parseToml(t)) as Record<string, unknown>;
    const key = config.agent === "claude" ? "mcpServers" : "mcp_servers";
    const before = parse(text);
    const after = parse(next);
    const want = {
      ...before,
      [key]: { ...(before[key] as object | undefined), [SERVER]: config.expected },
    };
    return JSON.stringify(after) === JSON.stringify(want) ? next : undefined;
  } catch {
    return undefined;
  }
}

export async function unwritable(file: string): Promise<string | undefined> {
  let target = file;
  for (;;) {
    try {
      await access(target, constants.W_OK);
      return undefined;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "ENOENT" && path.dirname(target) !== target) {
        target = path.dirname(target);
        continue;
      }
      return `${target} cannot be written (${String(code)})`;
    }
  }
}

function refuseMcp(problems: string[]): CommandResult {
  return usageError(
    "HM0010",
    `cannot write the MCP client config: ${problems.length} file${problems.length === 1 ? "" : "s"} cannot be written safely, so nothing was written`,
    {
      expected: problems,
      help: "--force replaces a hatchmark server entry that Hatchmark did not write; Hatchmark never writes through a symlink, into a file it cannot parse or write, or when it cannot add its entry without changing other bytes, so add the entry shown by hand or fix the path",
    },
  );
}

export async function planMcpConfigs(
  root: string,
  agents: readonly SkillAgent[],
  force: boolean,
  localCli?: string,
): Promise<McpPlan[] | CommandResult> {
  const plans: McpPlan[] = [];
  const problems: string[] = [];
  for (const agent of agents) {
    const config = await inspectMcpConfig(root, agent, localCli);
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
    const text = edit(config);
    if (text === undefined) {
      problems.push(
        `${full} cannot take the hatchmark server without changing other bytes; add it by hand, ${mcpSnippet(config)}`,
      );
      continue;
    }
    const blocked = await unwritable(full);
    if (blocked !== undefined) {
      problems.push(blocked);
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
