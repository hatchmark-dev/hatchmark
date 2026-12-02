import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { VERSION } from "@hatchmark/render/version.js";
import {
  createReport,
  type Diagnostic,
  docsCommand,
  renderHuman,
} from "../../diagnostics/index.js";
import type { CommandHelp } from "../help.js";
import { type CommandContext, type CommandResult, EXIT, type ExitCode } from "../io.js";

/** Shown before every suggestion is sent, in the terminal preview and in the agent preview JSON. */
export const SUGGEST_PRIVACY_NOTICE =
  "Your email is used only to reply to this suggestion and is deleted after 12 months. Nothing else from your project is sent. Privacy: https://hatchmark.dev/privacy/";

const SUGGEST_API = "https://api.hatchmark.dev";
const SUGGEST_TIMEOUT_MS = 10_000;

export const suggestHelp: CommandHelp = {
  name: "suggest",
  summary:
    "Suggest a feature to the Hatchmark team. Shows exactly what will be sent and sends only once confirmed.",
  usage:
    "hatchmark suggest [--title <text>] [--body <text|->] [--email <address>] [--component <type>] [--code <HMxxxx>]... [--from <draft.json>] [--yes]",
  options: [
    { flag: "--title <text>", description: "One line, 3 to 120 characters." },
    {
      flag: "--body <text|->",
      description: "What you want to do and why, 10 to 5000 characters. - reads it from stdin.",
    },
    {
      flag: "--email <address>",
      description: "Optional address for a reply. Used only to answer this suggestion.",
    },
    {
      flag: "--component <type>",
      description: "The block type the suggestion is about, such as map or table.",
    },
    {
      flag: "--code <HMxxxx>",
      description: "A diagnostic code the suggestion is about; repeat for up to 10.",
    },
    {
      flag: "--from <draft.json>",
      description:
        "Read the suggestion from a JSON file shaped like the preview payload, such as a draft saved after a failed send. Flags win over the file.",
    },
    {
      flag: "--yes, -y",
      description:
        "Send without asking. Without it, a person in a terminal is asked Send? [y/N]; in CI, for an agent, or when stdin or stdout is not a terminal, it prints a preview and sends nothing.",
    },
  ],
  example: {
    command:
      'hatchmark suggest --title "Bubble maps for totals" --body "Show revenue by state as sized circles instead of shading." --component map',
    description:
      "In a terminal, asks for an optional email, shows the request and asks Send? [y/N]. Run by an agent or with --json, prints the preview and the exact command that sends it, and sends nothing.",
  },
};

export interface SuggestPayload {
  title: string;
  body: string;
  email: string | null;
  context: { version: string; component?: string; codes?: string[] };
}

export interface SuggestFlags {
  title?: string;
  body?: string;
  email?: string;
  component?: string;
  codes: string[];
  from?: string;
  yes: boolean;
}

interface Draft {
  title?: string;
  body?: string;
  email?: string | null;
  component?: string;
  codes?: string[];
}

const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
const COMPONENT = /^[a-z][a-z0-9_]{0,31}$/;
const CODE = /^HM\d{4}$/;
const MAX_CODES = 10;
const MAX_LINKS = 5;
const MAX_REQUEST_BYTES = 16_384;

function characters(text: string): number {
  return [...text].length;
}

function titleProblem(title: string): string | undefined {
  const trimmed = title.trim();
  if (/[\r\n]/.test(trimmed)) return "the title must be one line";
  const length = characters(trimmed);
  if (length < 3 || length > 120)
    return `the title must be 3 to 120 characters after trimming spaces (got ${length})`;
  return undefined;
}

function bodyProblem(body: string): string | undefined {
  const trimmed = body.trim();
  const length = characters(trimmed);
  if (length < 10 || length > 5000)
    return `the description must be 10 to 5000 characters (got ${length})`;
  const links = trimmed.match(/https?:\/\//gi)?.length ?? 0;
  if (links > MAX_LINKS)
    return `the description may hold at most ${MAX_LINKS} links (got ${links})`;
  return undefined;
}

function emailProblem(email: string): string | undefined {
  if (email.length > 254 || !EMAIL.test(email))
    return "the email must be one address like you@example.com, at most 254 characters";
  return undefined;
}

function contextProblems(draft: Draft): string[] {
  const problems: string[] = [];
  if (draft.component !== undefined && !COMPONENT.test(draft.component)) {
    problems.push(
      `the component "${draft.component}" must start with a lowercase letter and hold only a-z, 0-9 and _, at most 32 characters`,
    );
  }
  for (const code of draft.codes ?? []) {
    if (!CODE.test(code)) problems.push(`"${code}" is not a diagnostic code like HM5040`);
  }
  if ((draft.codes?.length ?? 0) > MAX_CODES)
    problems.push(`at most ${MAX_CODES} codes can be sent (got ${draft.codes?.length})`);
  return problems;
}

function payloadOf(draft: Required<Pick<Draft, "title" | "body">> & Draft): SuggestPayload {
  return {
    title: draft.title.trim(),
    body: draft.body.trim(),
    email:
      draft.email === undefined || draft.email === null || draft.email === "" ? null : draft.email,
    context: {
      version: VERSION,
      ...(draft.component !== undefined ? { component: draft.component } : {}),
      ...(draft.codes !== undefined && draft.codes.length > 0 ? { codes: draft.codes } : {}),
    },
  };
}

function sizeProblem(payload: SuggestPayload): string | undefined {
  const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
  if (bytes <= MAX_REQUEST_BYTES) return undefined;
  return `the suggestion is ${bytes} bytes once encoded as JSON, and at most ${MAX_REQUEST_BYTES} can be sent; shorten the description`;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function sendCommand(payload: SuggestPayload, endpoint: Endpoint): string {
  const flags: [string, string][] = [
    ["title", payload.title],
    ["body", payload.body],
  ];
  if (payload.email !== null) flags.push(["email", payload.email]);
  if (payload.context.component !== undefined) flags.push(["component", payload.context.component]);
  for (const code of payload.context.codes ?? []) flags.push(["code", code]);
  return [
    `HATCHMARK_API_URL=${shellQuote(endpoint.base)}`,
    "hatchmark suggest",
    ...flags.map(([name, value]) => `--${name}=${shellQuote(value)}`),
    "--yes",
  ].join(" ");
}

/** The command that suggests the features behind these diagnostics, before --title and --body; --component only when every diagnostic has the same block type. */
export function suggestHint(
  found: readonly { code: string; component?: string | undefined }[],
): string {
  const components = new Set(
    found.map((f) => (f.component !== undefined && COMPONENT.test(f.component) ? f.component : "")),
  );
  const codes = [...new Set(found.map((f) => f.code))].sort().slice(0, MAX_CODES);
  return [
    "hatchmark suggest",
    ...(components.size === 1 && !components.has("") ? [`--component ${[...components][0]}`] : []),
    ...codes.map((code) => `--code ${code}`),
  ].join(" ");
}

function usage(code: "HM0002" | "HM0003", messages: string[], help?: string): CommandResult {
  const report = createReport(
    messages.map(
      (message): Diagnostic => ({
        code,
        severity: "error",
        message,
        ...(help !== undefined ? { help } : {}),
        docs: docsCommand(code),
      }),
    ),
  );
  return { exitCode: EXIT.usage, json: { ...report, sent: false }, human: renderHuman(report) };
}

const DRAFT_KEYS = new Set(["title", "body", "email", "context"]);
const CONTEXT_KEYS = new Set(["version", "component", "codes"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readDraft(
  ctx: CommandContext,
  file: string,
): Promise<{ draft: Draft } | { error: CommandResult }> {
  const fail = (message: string) => ({ error: usage("HM0002", [`--from ${file}: ${message}`]) });
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path.resolve(ctx.root, file), "utf8"));
  } catch (error) {
    return fail(`cannot read it (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!isRecord(value)) return fail("must hold an object shaped like the preview payload");
  const context = value.context ?? {};
  if (!isRecord(context)) return fail("context must be an object");
  const unknown = [
    ...Object.keys(value).filter((k) => !DRAFT_KEYS.has(k)),
    ...Object.keys(context)
      .filter((k) => !CONTEXT_KEYS.has(k))
      .map((k) => `context.${k}`),
  ];
  if (unknown.length > 0) return fail(`Hatchmark sends no field ${unknown.join(", ")}`);
  const draft: Draft = {};
  for (const [name, v] of [
    ["title", value.title],
    ["body", value.body],
    ["email", value.email],
    ["component", context.component],
  ] as const) {
    if (v === undefined || (name === "email" && v === null)) {
      if (v === null) draft.email = null;
      continue;
    }
    if (typeof v !== "string")
      return fail(`${name === "component" ? "context.component" : name} must be a string`);
    draft[name] = v;
  }
  if (context.codes !== undefined) {
    if (!Array.isArray(context.codes) || !context.codes.every((c) => typeof c === "string"))
      return fail("context.codes must be a list of strings");
    draft.codes = context.codes;
  }
  return { draft };
}

function preview(payload: SuggestPayload, url: string): string {
  const rows: [string, string][] = [
    ["title", payload.title],
    ["body", payload.body],
    ["email", payload.email ?? "(none)"],
    ["version", payload.context.version],
  ];
  if (payload.context.component !== undefined) rows.push(["component", payload.context.component]);
  if (payload.context.codes !== undefined) rows.push(["codes", payload.context.codes.join(", ")]);
  const lines = rows.map(([name, value]) =>
    value
      .split("\n")
      .map((line, i) => `  ${(i === 0 ? name : "").padEnd(11)}${line}`.trimEnd())
      .join("\n"),
  );
  return [
    `This will be sent to Hatchmark (${url}):`,
    "",
    ...lines,
    "",
    SUGGEST_PRIVACY_NOTICE,
  ].join("\n");
}

interface Endpoint {
  base: string;
  url: string;
}

function resolveEndpoint(env: CommandContext["io"]["env"]): Endpoint | undefined {
  const raw = env.HATCHMARK_API_URL;
  if (raw === undefined || raw === "") {
    return { base: SUGGEST_API, url: `${SUGGEST_API}/v1/suggest` };
  }
  if (!URL.canParse(raw) || /[?#]/.test(raw)) return undefined;
  const parsed = new URL(raw);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/"
  ) {
    return undefined;
  }
  return { base: parsed.origin, url: `${parsed.origin}/v1/suggest` };
}

function isCI(env: CommandContext["io"]["env"]): boolean {
  const value = env.CI?.trim().toLowerCase();
  return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

/** True when hatchmark suggest would ask a person for missing fields and confirmation. */
export async function asksInTerminal(ctx: CommandContext): Promise<boolean> {
  return (
    ctx.mode === "human" &&
    ctx.io.stdinIsTTY === true &&
    ctx.io.stdoutIsTTY &&
    !isCI(ctx.io.env) &&
    !(await ctx.io.isAgent())
  );
}

type Sent =
  | { ok: true; id: string | null }
  | { ok: false; exitCode: ExitCode; diagnostics: Diagnostic[]; unconfirmed?: true };

function failure(
  exitCode: ExitCode,
  code: "HM0002" | "HM0012" | "HM9001",
  message: string,
  help: string,
): Sent & { ok: false } {
  return {
    ok: false,
    exitCode,
    diagnostics: [{ code, severity: "error", message, help, docs: docsCommand(code) }],
  };
}

const NOT_CONNECTED = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function errorCode(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause : undefined;
  for (const candidate of [cause, error]) {
    if (isRecord(candidate) && typeof candidate.code === "string") return candidate.code;
  }
  return undefined;
}

function retryAfter(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  if (/^\d+$/.test(header.trim())) return Number(header.trim());
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000));
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text());
  } catch {
    return undefined;
  }
}

async function send(
  ctx: CommandContext,
  endpoint: Endpoint,
  payload: SuggestPayload,
  timeoutMs: number,
): Promise<Sent> {
  const url = endpoint.url;
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  let body: unknown;
  try {
    response = await (ctx.io.fetch ?? fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": `hatchmark/${VERSION}` },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal,
    });
    body = await readJson(response);
  } catch (error) {
    const timedOut = signal.aborted;
    const reason =
      error instanceof Error
        ? error.cause instanceof Error
          ? error.cause.message
          : error.message
        : String(error);
    const code = errorCode(error);
    if (!timedOut && code !== undefined && NOT_CONNECTED.has(code)) {
      return failure(
        EXIT.environment,
        "HM0012",
        `cannot reach ${url} (${reason}); suggestion not sent`,
        "check the network connection and run the same command again",
      );
    }
    return {
      ...failure(
        EXIT.environment,
        "HM0012",
        timedOut
          ? `delivery unconfirmed: no answer from ${url} within ${timeoutMs / 1000} seconds`
          : `delivery unconfirmed: the connection to ${url} failed before an answer (${reason})`,
        "the suggestion may have arrived, and sending it again may deliver it twice; send it again only if it matters that it arrived",
      ),
      unconfirmed: true,
    };
  }
  const status = response.status;
  const rejected = `rejected by the service (${status})`;
  if (status === 201) {
    return { ok: true, id: isRecord(body) && typeof body.id === "string" ? body.id : null };
  }
  if (status >= 300 && status < 400) {
    return failure(
      EXIT.environment,
      "HM0012",
      `${rejected}: it answered with a redirect, which Hatchmark does not follow`,
      "check HATCHMARK_API_URL if it is set, or try again later",
    );
  }
  if (status === 422) {
    const fields = isRecord(body) && isRecord(body.fields) ? Object.entries(body.fields) : [];
    return {
      ok: false,
      exitCode: EXIT.usage,
      diagnostics: (fields.length > 0 ? fields : [["request", "invalid"]]).map(
        ([field, message]): Diagnostic => ({
          code: "HM0002",
          severity: "error",
          message: `${rejected}: ${field}: ${String(message)}`,
          help: "fix the field and run the command again",
          docs: docsCommand("HM0002"),
        }),
      ),
    };
  }
  if (status === 429) {
    const seconds = retryAfter(response.headers.get("retry-after"), Date.now());
    return failure(
      EXIT.environment,
      "HM0012",
      `${rejected}: too many suggestions from this network for now`,
      seconds === undefined
        ? "try again later"
        : `try again in ${seconds} seconds, after ${new Date(Date.now() + seconds * 1000).toISOString()}`,
    );
  }
  if (status >= 500) {
    return failure(
      EXIT.environment,
      "HM0012",
      `${rejected}: the service is unavailable`,
      "try again later",
    );
  }
  return failure(
    EXIT.internal,
    "HM9001",
    `${rejected}: the request is malformed`,
    "this is a bug in Hatchmark: please report it at https://github.com/hatchmark-dev/hatchmark/issues",
  );
}

async function saveDraft(payload: SuggestPayload): Promise<string> {
  const file = path.join(
    tmpdir(),
    `hatchmark-suggestion-${Date.now()}-${randomBytes(4).toString("hex")}.json`,
  );
  await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  return file;
}

async function deliver(
  ctx: CommandContext,
  endpoint: Endpoint,
  payload: SuggestPayload,
  typed: boolean,
  timeoutMs: number,
): Promise<CommandResult> {
  const sent = await send(ctx, endpoint, payload, timeoutMs);
  if (sent.ok) {
    return {
      exitCode: EXIT.ok,
      json: { format_version: "1", sent: true, id: sent.id, endpoint: endpoint.url },
      human: `Sent. Thank you.${sent.id !== null ? ` Reference: ${sent.id}` : ""}`,
    };
  }
  const report = createReport(sent.diagnostics);
  const draft = typed ? await saveDraft(payload) : undefined;
  return {
    exitCode: sent.exitCode,
    json: {
      ...report,
      sent: sent.unconfirmed ? null : false,
      endpoint: endpoint.url,
      ...(draft !== undefined ? { draft } : {}),
    },
    human: [
      renderHuman(report, { color: ctx.color }),
      ...(draft !== undefined
        ? [
            `Your suggestion is saved. To send it ${sent.unconfirmed ? "again if it did not arrive" : "later"}, run:\n  hatchmark suggest --from ${shellQuote(draft)}`,
          ]
        : []),
    ].join("\n\n"),
  };
}

async function ask(
  ctx: CommandContext,
  prompt: string,
  problem: (value: string) => string | undefined,
): Promise<string | undefined> {
  const readLine = ctx.io.readLine;
  if (readLine === undefined) return undefined;
  for (;;) {
    const answer = await readLine(prompt);
    if (answer === undefined) return undefined;
    const found = problem(answer);
    if (found === undefined) return answer;
    ctx.io.stdout(`${found}\n`);
  }
}

async function askBody(ctx: CommandContext): Promise<string | undefined> {
  const readLine = ctx.io.readLine;
  if (readLine === undefined) return undefined;
  for (;;) {
    ctx.io.stdout("Describe what you want to do (end with an empty line):\n");
    const lines: string[] = [];
    for (;;) {
      const line = await readLine("> ");
      if (line === undefined) return undefined;
      if (line === "") break;
      lines.push(line);
    }
    const body = lines.join("\n");
    const found = bodyProblem(body);
    if (found === undefined) return body;
    ctx.io.stdout(`${found}\n`);
  }
}

const NOT_SENT: CommandResult = {
  exitCode: EXIT.ok,
  json: { format_version: "1", sent: false },
  human: "Not sent.",
};

export async function suggest(
  ctx: CommandContext,
  positionals: string[],
  flags: SuggestFlags,
  timeoutMs = SUGGEST_TIMEOUT_MS,
): Promise<CommandResult> {
  if (positionals.length > 0) {
    return usage(
      "HM0002",
      [`unexpected argument "${positionals[0]}"`],
      "run hatchmark suggest --help",
    );
  }
  const endpoint = resolveEndpoint(ctx.io.env);
  if (endpoint === undefined) {
    return usage(
      "HM0002",
      ["HATCHMARK_API_URL must be an http or https origin, such as http://127.0.0.1:8787"],
      "remove any path, query, fragment or credentials, or unset it to use https://api.hatchmark.dev",
    );
  }
  let draft: Draft = {};
  if (flags.from !== undefined) {
    const read = await readDraft(ctx, flags.from);
    if ("error" in read) return read.error;
    draft = read.draft;
  }
  if (flags.title !== undefined) draft.title = flags.title;
  if (flags.body !== undefined)
    draft.body = flags.body === "-" ? ((await ctx.io.readStdin?.()) ?? "") : flags.body;
  if (flags.email !== undefined) draft.email = flags.email;
  if (flags.component !== undefined) draft.component = flags.component;
  if (flags.codes.length > 0) draft.codes = [...new Set(flags.codes)];

  const problems = [
    ...(draft.title !== undefined ? [titleProblem(draft.title)] : []),
    ...(draft.body !== undefined ? [bodyProblem(draft.body)] : []),
    ...(typeof draft.email === "string" && draft.email !== "" ? [emailProblem(draft.email)] : []),
    ...contextProblems(draft),
  ].filter((p): p is string => p !== undefined);
  if (problems.length > 0) return usage("HM0002", problems, "run hatchmark suggest --help");

  const url = endpoint.url;
  const interactive = flags.body !== "-" && (await asksInTerminal(ctx));
  if (!interactive) {
    const missing = [
      ...(draft.title === undefined ? ["--title"] : []),
      ...(draft.body === undefined ? ["--body"] : []),
    ];
    if (missing.length > 0) {
      return usage(
        "HM0003",
        missing.map((m) => `missing ${m}`),
        "pass --title and --body (--body - reads stdin); hatchmark suggest asks for them only when a person runs it in a terminal",
      );
    }
    const payload = payloadOf({
      ...draft,
      title: draft.title as string,
      body: draft.body as string,
    });
    const tooLarge = sizeProblem(payload);
    if (tooLarge !== undefined) return usage("HM0002", [tooLarge]);
    if (flags.yes) return deliver(ctx, endpoint, payload, false, timeoutMs);
    const command = sendCommand(payload, endpoint);
    return {
      exitCode: EXIT.ok,
      json: {
        format_version: "1",
        sent: false,
        endpoint: url,
        payload,
        privacy: SUGGEST_PRIVACY_NOTICE,
        send: command,
      },
      human: `${preview(payload, url)}\n\nSuggestion not sent. To send it, run:\n  ${command}`,
    };
  }

  let typed = false;
  if (draft.title === undefined) {
    const title = await ask(ctx, "Title: ", titleProblem);
    if (title === undefined) return NOT_SENT;
    draft.title = title;
    typed = true;
  }
  if (draft.body === undefined) {
    const body = await askBody(ctx);
    if (body === undefined) return NOT_SENT;
    draft.body = body;
    typed = true;
  }
  if (draft.email === undefined) {
    const email = await ask(ctx, "Email for a reply (optional, press Enter to skip): ", (v) =>
      v.trim() === "" ? undefined : emailProblem(v.trim()),
    );
    if (email === undefined) return NOT_SENT;
    draft.email = email.trim() === "" ? null : email.trim();
    typed = true;
  }
  const payload = payloadOf({ ...draft, title: draft.title, body: draft.body });
  const tooLarge = sizeProblem(payload);
  if (tooLarge !== undefined) {
    const result = usage("HM0002", [tooLarge]);
    if (!typed) return result;
    const file = await saveDraft(payload);
    return {
      ...result,
      human: `${result.human}\n\nYour suggestion is saved in ${file}. Shorten the body there, then run:\n  hatchmark suggest --from ${shellQuote(file)}`,
    };
  }
  ctx.io.stdout(`\n${preview(payload, url)}\n\n`);
  if (!flags.yes) {
    const answer = await ctx.io.readLine?.("Send? [y/N] ");
    if (answer === undefined || !/^\s*y(es)?\s*$/i.test(answer)) return NOT_SENT;
  }
  return deliver(ctx, endpoint, payload, typed, timeoutMs);
}
