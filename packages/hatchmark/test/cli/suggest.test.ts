import { execFileSync } from "node:child_process";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { VERSION } from "@hatchmark/render/version.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  SUGGEST_PRIVACY_NOTICE,
  type SuggestPayload,
  suggest,
} from "../../src/cli/commands/suggest.js";
import type { CliIO } from "../../src/cli/io.js";
import { run } from "../../src/cli/main.js";

const TITLE = "Bubble maps for totals";
const BODY = "Show revenue by state as sized circles instead of shading.";

const cleanup: string[] = [];
afterEach(async () => {
  for (const file of cleanup.splice(0)) await rm(file, { force: true });
});

interface Call {
  url: string;
  init: RequestInit;
}

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: Call[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  }) as typeof globalThis.fetch;
  return { fetch, calls, sent: () => calls.map((c) => JSON.parse(String(c.init.body))) };
}

const created = () =>
  respond(201, { ok: true, id: "sg_01TEST", received_at: "2026-11-29T00:00:00Z" });

function failingFetch(): typeof globalThis.fetch {
  return (async () => {
    throw new Error("fetch must not be called");
  }) as typeof globalThis.fetch;
}

function io(opts: {
  terminal?: boolean;
  agent?: boolean;
  env?: Record<string, string>;
  lines?: string[];
  stdin?: string;
  stdinTTY?: boolean;
  fetch?: typeof globalThis.fetch;
}) {
  const out = { stdout: "", stderr: "", prompts: [] as string[] };
  const lines = [...(opts.lines ?? [])];
  const value: CliIO = {
    stdout: (t) => {
      out.stdout += t;
    },
    stderr: (t) => {
      out.stderr += t;
    },
    cwd: tmpdir(),
    env: opts.env ?? {},
    stdoutIsTTY: opts.terminal ?? false,
    stdinIsTTY: opts.stdinTTY ?? opts.terminal ?? false,
    isAgent: async () => opts.agent ?? false,
    readStdin: async () => opts.stdin ?? "",
    readLine: async (prompt) => {
      if (opts.lines === undefined) throw new Error(`prompted: ${prompt}`);
      out.prompts.push(prompt);
      return lines.shift();
    },
    fetch: opts.fetch ?? failingFetch(),
  };
  return { value, out };
}

async function cli(argv: string[], opts: Parameters<typeof io>[0] = {}) {
  const { value, out } = io(opts);
  const code = await run(argv, value);
  return { code, ...out, json: () => JSON.parse(out.stdout) };
}

function shellWords(command: string): string[] {
  const out = execFileSync("sh", ["-c", `set -- ${command}; printf '%s\\0' "$@"`], {
    encoding: "utf8",
  });
  return out.split("\0").slice(0, -1);
}

const payload = (extra: Partial<SuggestPayload> = {}): SuggestPayload => ({
  title: TITLE,
  body: BODY,
  email: null,
  context: { version: VERSION },
  ...extra,
});

const codes = (count: number) =>
  Array.from({ length: count }, (_, i) => ["--code", `HM50${String(i).padStart(2, "0")}`]).flat();

describe("hatchmark suggest without a person at a terminal", () => {
  it("prints the preview and the exact command that sends it, and sends nothing", async () => {
    const body = "- Sized circles, not shading.\n- It's what we'd use for totals by state.";
    const result = await cli(
      [
        "suggest",
        "--title",
        `  ${TITLE} `,
        `--body=${body}`,
        "--component",
        "map",
        "--code",
        "HM5040",
        "--code",
        "HM5040",
      ],
      { agent: true, terminal: true },
    );
    expect(result.code).toBe(0);
    const json = result.json();
    const expected = payload({
      body,
      context: { version: VERSION, component: "map", codes: ["HM5040"] },
    });
    expect(json).toEqual({
      format_version: "1",
      sent: false,
      endpoint: "https://api.hatchmark.dev/v1/suggest",
      payload: expected,
      privacy: SUGGEST_PRIVACY_NOTICE,
      send: json.send,
    });
    const words = shellWords(json.send);
    expect(words.slice(0, 3)).toEqual([
      "HATCHMARK_API_URL=https://api.hatchmark.dev",
      "hatchmark",
      "suggest",
    ]);
    expect(words.at(-1)).toBe("--yes");
    const server = created();
    const sent = await cli(words.slice(2), {
      agent: true,
      env: { HATCHMARK_API_URL: (words[0] as string).split("=")[1] as string },
      fetch: server.fetch,
    });
    expect(sent.code).toBe(0);
    expect(sent.json()).toEqual({
      format_version: "1",
      sent: true,
      id: "sg_01TEST",
      endpoint: "https://api.hatchmark.dev/v1/suggest",
    });
    expect(server.sent()).toEqual([expected]);
  });

  it("never prompts when stdout is not a terminal, and prints a human preview with --format human", async () => {
    const json = await cli(["suggest", "--title", TITLE, "--body", BODY]);
    expect(json.code).toBe(0);
    expect(json.json().sent).toBe(false);
    const human = await cli(["suggest", "--title", TITLE, "--body", BODY, "--format", "human"]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain(
      "This will be sent to Hatchmark (https://api.hatchmark.dev/v1/suggest):",
    );
    expect(human.stdout).toContain(SUGGEST_PRIVACY_NOTICE);
    expect(human.stdout).toContain(
      "Suggestion not sent. To send it, run:\n  HATCHMARK_API_URL=https://api.hatchmark.dev hatchmark suggest --title=",
    );
  });

  it("puts the email in the send command only when given", async () => {
    const result = await cli([
      "suggest",
      "--title",
      TITLE,
      "--body",
      BODY,
      "--email",
      "you@example.com",
    ]);
    expect(result.json().payload.email).toBe("you@example.com");
    expect(result.json().send).toContain("--email=you@example.com");
    expect((await cli(["suggest", "--title", TITLE, "--body", BODY])).json().send).not.toContain(
      "--email",
    );
  });

  it("reads --body - from stdin", async () => {
    const result = await cli(["suggest", "--title", TITLE, "--body", "-"], { stdin: `${BODY}\n` });
    expect(result.code).toBe(0);
    expect(result.json().payload.body).toBe(BODY);
  });

  it("reports missing title and body as a usage error", async () => {
    const result = await cli(["suggest"], { agent: true });
    expect(result.code).toBe(2);
    expect(result.json()).toMatchObject({ ok: false, sent: false, error_count: 2 });
    expect(
      result.json().diagnostics.map((d: { code: string; message: string }) => [d.code, d.message]),
    ).toEqual([
      ["HM0003", "missing --body"],
      ["HM0003", "missing --title"],
    ]);
  });

  it.each([
    [
      "a title under 3 characters",
      ["--title", " ab "],
      "the title must be 3 to 120 characters after trimming spaces (got 2)",
    ],
    ["a title over 120 characters", ["--title", "x".repeat(121)], "(got 121)"],
    ["a title on two lines", ["--title", "Bubble\nmaps"], "the title must be one line"],
    [
      "a body under 10 characters",
      ["--body", "too short"],
      "the description must be 10 to 5000 characters (got 9)",
    ],
    ["a body over 5000 characters", ["--body", "x".repeat(5001)], "(got 5001)"],
    [
      "an email that is not an address",
      ["--email", "you@example"],
      "the email must be one address",
    ],
    [
      "an email over 254 characters",
      ["--email", `${"a".repeat(243)}@example.com`],
      "the email must be one address",
    ],
    ["a component with a capital", ["--component", "Map"], 'the component "Map" must start'],
    [
      "a component over 32 characters",
      ["--component", "a".repeat(33)],
      "must start with a lowercase",
    ],
    [
      "a code that is not a diagnostic code",
      ["--code", "HM50400"],
      '"HM50400" is not a diagnostic code',
    ],
    ["more than 10 codes", codes(11), "at most 10 codes can be sent (got 11)"],
    ["a title of two emoji", ["--title", "🌍🌏"], "(got 2)"],
    ["a title of 121 emoji", ["--title", "🌍".repeat(121)], "(got 121)"],
    ["a body of 9 emoji", ["--body", "🌍".repeat(9)], "(got 9)"],
    ["a body of 5001 emoji", ["--body", "🌍".repeat(5001)], "(got 5001)"],
    [
      "a body with 6 links",
      [
        "--body",
        "See https://a.example http://b.example HTTPS://c.example https://d.example https://e.example https://f.example",
      ],
      "the description may hold at most 5 links (got 6)",
    ],
    ["an argument", ["extra"], 'unexpected argument "extra"'],
  ])("rejects %s before sending anything", async (_name, args, message) => {
    const base: Record<string, string> = { "--title": TITLE, "--body": BODY };
    for (const arg of args) delete base[arg];
    const argv = ["suggest", ...Object.entries(base).flat(), ...args, "--yes"];
    const result = await cli(argv, { agent: true });
    expect(result.code).toBe(2);
    expect(result.json().diagnostics[0]).toMatchObject({ code: "HM0002", severity: "error" });
    expect(result.json().diagnostics[0].message).toContain(message);
  });

  it("counts characters as code points and accepts 5 links", async () => {
    const result = await cli(
      ["suggest", "--title", "🌍".repeat(120), "--body", `${"🌍".repeat(3000)} https://a.example`],
      { agent: true },
    );
    expect(result.code).toBe(0);
    expect(result.json().payload.title).toBe("🌍".repeat(120));
    const links = await cli(
      [
        "suggest",
        "--title",
        TITLE,
        "--body",
        Array.from({ length: 5 }, (_, i) => `https://${i}.example`).join(" "),
      ],
      { agent: true },
    );
    expect(links.code).toBe(0);
  });

  it("refuses a request over the service's 16384-byte limit before showing or sending it", async () => {
    const result = await cli(["suggest", "--title", TITLE, "--body", "🌍".repeat(5000), "--yes"], {
      agent: true,
    });
    expect(result.code).toBe(2);
    expect(result.json().diagnostics[0].message).toMatch(
      /^the suggestion is \d+ bytes once encoded as JSON, and at most 16384 can be sent/,
    );
    const room = 16384 - JSON.stringify(payload({ body: "" })).length;
    const fits = `${"🌍".repeat(Math.floor(room / 4))}${"x".repeat(room % 4)}`;
    expect((await cli(["suggest", "--title", TITLE, "--body", fits], { agent: true })).code).toBe(
      0,
    );
    expect(
      (await cli(["suggest", "--title", TITLE, "--body", `${fits}x`], { agent: true })).code,
    ).toBe(2);
  });

  it("accepts the limits themselves", async () => {
    const result = await cli(
      [
        "suggest",
        "--title",
        "abc",
        "--body",
        "x".repeat(5000),
        "--email",
        `${"a".repeat(242)}@example.com`,
        "--component",
        `a${"_".repeat(31)}`,
        ...codes(10),
      ],
      { agent: true },
    );
    expect(result.code).toBe(0);
    expect(result.json().payload.context.codes).toHaveLength(10);
  });
});

describe("hatchmark suggest --yes", () => {
  it("posts the payload as JSON with the Hatchmark user agent", async () => {
    const server = created();
    const result = await cli(
      ["suggest", "--title", TITLE, "--body", BODY, "--component", "map", "-y"],
      { agent: true, fetch: server.fetch },
    );
    expect(result.code).toBe(0);
    expect(server.calls).toHaveLength(1);
    const call = server.calls[0] as Call;
    expect(call.url).toBe("https://api.hatchmark.dev/v1/suggest");
    expect(call.init.method).toBe("POST");
    expect(call.init.headers).toEqual({
      "content-type": "application/json",
      "user-agent": `hatchmark/${VERSION}`,
    });
    expect(server.sent()).toEqual([payload({ context: { version: VERSION, component: "map" } })]);
  });

  it("sends to HATCHMARK_API_URL when it is set", async () => {
    const server = created();
    await cli(["suggest", "--title", TITLE, "--body", BODY, "--yes"], {
      env: { HATCHMARK_API_URL: "http://127.0.0.1:8787/" },
      fetch: server.fetch,
    });
    expect(server.calls[0]?.url).toBe("http://127.0.0.1:8787/v1/suggest");
  });

  it("talks HTTP to a real server", async () => {
    let seen: {
      method?: string | undefined;
      url?: string | undefined;
      headers?: IncomingHttpHeaders;
      body?: string;
    } = {};
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        seen = { method: req.method, url: req.url, headers: req.headers, body };
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, id: "sg_REAL", received_at: "2026-11-29T00:00:00Z" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const { value, out } = io({ env: { HATCHMARK_API_URL: `http://127.0.0.1:${port}` } });
      delete value.fetch;
      const code = await run(["suggest", "--title", TITLE, "--body", BODY, "--yes"], value);
      expect(code).toBe(0);
      expect(JSON.parse(out.stdout)).toEqual({
        format_version: "1",
        sent: true,
        id: "sg_REAL",
        endpoint: `http://127.0.0.1:${port}/v1/suggest`,
      });
      expect(seen.method).toBe("POST");
      expect(seen.url).toBe("/v1/suggest");
      expect(seen.headers?.["content-type"]).toBe("application/json");
      expect(seen.headers?.["user-agent"]).toBe(`hatchmark/${VERSION}`);
      expect(JSON.parse(seen.body ?? "")).toEqual(payload());
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.each([
    [
      422,
      { error: "invalid", fields: { title: "Too short.", email: "Enter an email." } },
      {},
      2,
      "rejected by the service (422): title: Too short.",
    ],
    [
      429,
      { error: "rate_limited" },
      { "retry-after": "120" },
      3,
      "rejected by the service (429): too many suggestions",
    ],
    [
      503,
      { error: "unavailable" },
      {},
      3,
      "rejected by the service (503): the service is unavailable",
    ],
    [500, {}, {}, 3, "rejected by the service (500)"],
    [
      400,
      { error: "invalid_json" },
      {},
      4,
      "rejected by the service (400): the request is malformed",
    ],
    [413, { error: "too_large" }, {}, 4, "rejected by the service (413)"],
    [415, { error: "unsupported_media_type" }, {}, 4, "rejected by the service (415)"],
  ])("maps HTTP %i to its exit code", async (status, body, headers, exitCode, message) => {
    const server = respond(status, body, headers);
    const result = await cli(["suggest", "--title", TITLE, "--body", BODY, "--yes"], {
      agent: true,
      fetch: server.fetch,
    });
    expect(result.code).toBe(exitCode);
    const json = result.json();
    expect(json).toMatchObject({ ok: false, sent: false });
    expect(json.diagnostics[0].message).not.toContain("suggestion not sent");
    expect(json.draft).toBeUndefined();
    expect(json.diagnostics.map((d: { message: string }) => d.message).join("\n")).toContain(
      message,
    );
    expect(json.diagnostics[0].code).toBe(
      exitCode === 2 ? "HM0002" : exitCode === 3 ? "HM0012" : "HM9001",
    );
    if (status === 422) {
      expect(json.diagnostics.map((d: { message: string }) => d.message)).toEqual([
        "rejected by the service (422): email: Enter an email.",
        "rejected by the service (422): title: Too short.",
      ]);
    }
    if (status === 429) {
      expect(json.diagnostics[0].help).toMatch(/^try again in 120 seconds, after \d{4}-\d\d-\d\dT/);
    }
  });

  it("reads Retry-After as a date too", async () => {
    const at = new Date(Date.now() + 90_000).toUTCString();
    const server = respond(429, { error: "rate_limited" }, { "retry-after": at });
    const result = await cli(["suggest", "--title", TITLE, "--body", BODY, "--yes"], {
      fetch: server.fetch,
    });
    expect(result.json().diagnostics[0].help).toMatch(/^try again in (8\d|9\d) seconds/);
  });

  it("exits 3 when the network fails", async () => {
    const fetch = (async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.hatchmark.dev"), {
          code: "ENOTFOUND",
        }),
      });
    }) as typeof globalThis.fetch;
    const result = await cli(["suggest", "--title", TITLE, "--body", BODY, "--yes"], { fetch });
    expect(result.code).toBe(3);
    expect(result.json().diagnostics[0]).toMatchObject({
      code: "HM0012",
      message:
        "cannot reach https://api.hatchmark.dev/v1/suggest (getaddrinfo ENOTFOUND api.hatchmark.dev); suggestion not sent",
    });
  });

  it("gives up after the timeout and exits 3", async () => {
    const fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof globalThis.fetch;
    const { value } = io({ fetch });
    const result = await suggest(
      { io: value, root: tmpdir(), mode: "json", color: false, quiet: false },
      [],
      { title: TITLE, body: BODY, codes: [], yes: true },
      50,
    );
    expect(result.exitCode).toBe(3);
    expect((result.json as { diagnostics: { message: string }[] }).diagnostics[0]?.message).toBe(
      "delivery unconfirmed: no answer from https://api.hatchmark.dev/v1/suggest within 0.05 seconds",
    );
  });
});

describe("hatchmark suggest run by a person in a terminal", () => {
  const typed = [
    TITLE,
    "Show revenue by state as sized circles",
    "instead of shading.",
    "",
    "you@example.com",
  ];
  const typedBody = "Show revenue by state as sized circles\ninstead of shading.";

  it("asks for the missing fields, shows the request and sends on y", async () => {
    const server = created();
    const result = await cli(["suggest", "--component", "map"], {
      terminal: true,
      lines: [...typed, "y"],
      fetch: server.fetch,
    });
    expect(result.code).toBe(0);
    expect(result.prompts).toEqual([
      "Title: ",
      "> ",
      "> ",
      "> ",
      "Email for a reply (optional, press Enter to skip): ",
      "Send? [y/N] ",
    ]);
    expect(result.stdout).toContain("Describe what you want to do (end with an empty line):");
    expect(result.stdout).toContain(
      [
        "This will be sent to Hatchmark (https://api.hatchmark.dev/v1/suggest):",
        "",
        `  title      ${TITLE}`,
        "  body       Show revenue by state as sized circles",
        "             instead of shading.",
        "  email      you@example.com",
        `  version    ${VERSION}`,
        "  component  map",
        "",
        SUGGEST_PRIVACY_NOTICE,
      ].join("\n"),
    );
    expect(result.stdout.trim().split("\n").at(-1)).toBe("Sent. Thank you. Reference: sg_01TEST");
    expect(server.sent()).toEqual([
      payload({
        body: typedBody,
        email: "you@example.com",
        context: { version: VERSION, component: "map" },
      }),
    ]);
  });

  it.each([[""], ["n"], ["no"], ["sure"]])(
    "sends nothing when the answer is %j",
    async (answer) => {
      const result = await cli(["suggest"], { terminal: true, lines: [...typed, answer] });
      expect(result.code).toBe(0);
      expect(result.stdout.trim().split("\n").at(-1)).toBe("Not sent.");
    },
  );

  it("sends nothing when input ends at a prompt", async () => {
    const result = await cli(["suggest"], { terminal: true, lines: [TITLE] });
    expect(result.code).toBe(0);
    expect(result.prompts).toEqual(["Title: ", "> "]);
    expect(result.stdout.trim().split("\n").at(-1)).toBe("Not sent.");
  });

  it("asks again for a field that is not valid", async () => {
    const server = created();
    const result = await cli(["suggest"], {
      terminal: true,
      lines: ["ab", TITLE, "short", "", BODY, "", "nope", "", "Y"],
      fetch: server.fetch,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      "the title must be 3 to 120 characters after trimming spaces (got 2)\n",
    );
    expect(result.stdout).toContain("the description must be 10 to 5000 characters (got 5)\n");
    expect(result.stdout).toContain("the email must be one address");
    expect(server.sent()).toEqual([payload()]);
  });

  it("asks only for what the flags leave out, and --yes skips the question", async () => {
    const server = created();
    const result = await cli(["suggest", "--title", TITLE, "--body", BODY, "--yes"], {
      terminal: true,
      lines: [""],
      fetch: server.fetch,
    });
    expect(result.code).toBe(0);
    expect(result.prompts).toEqual(["Email for a reply (optional, press Enter to skip): "]);
    expect(server.sent()).toEqual([payload()]);
    const asked = await cli(
      ["suggest", "--title", TITLE, "--body", BODY, "--email", "you@example.com"],
      { terminal: true, lines: ["n"] },
    );
    expect(asked.prompts).toEqual(["Send? [y/N] "]);
  });

  it("checks flags before it asks anything", async () => {
    const result = await cli(["suggest", "--title", "ab"], { terminal: true, lines: [] });
    expect(result.code).toBe(2);
    expect(result.prompts).toEqual([]);
    expect(result.stdout).toContain("error[HM0002]: the title must be 3 to 120 characters");
  });

  it("saves what was typed when sending fails, and --from sends it", async () => {
    const result = await cli(["suggest", "--no-color"], {
      terminal: true,
      lines: [...typed, "y"],
      fetch: respond(429, { error: "rate_limited" }).fetch,
    });
    expect(result.code).toBe(3);
    expect(result.stdout).toContain(
      "error[HM0012]: rejected by the service (429): too many suggestions from this network for now",
    );
    const match = /To send it later, run:\n {2}hatchmark suggest --from (\S+)$/.exec(
      result.stdout.trim(),
    );
    const file = shellWords(match?.[1] ?? "")[0] as string;
    cleanup.push(file);
    expect(path.dirname(file)).toBe(tmpdir());
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    const expected = payload({ body: typedBody, email: "you@example.com" });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(expected);
    const server = created();
    const resent = await cli(["suggest", "--from", file, "--yes"], {
      terminal: true,
      lines: [],
      fetch: server.fetch,
    });
    expect(resent.code).toBe(0);
    expect(resent.prompts).toEqual([]);
    expect(server.sent()).toEqual([expected]);
  });

  it("saves no draft when every field came from flags", async () => {
    const result = await cli(
      ["suggest", "--title", TITLE, "--body", BODY, "--email", "you@example.com", "--yes"],
      { terminal: true, lines: [], fetch: respond(503, { error: "unavailable" }).fetch },
    );
    expect(result.code).toBe(3);
    expect(result.stdout).not.toContain("--from");
  });
});

describe("hatchmark suggest --from", () => {
  async function draftFile(value: unknown) {
    const file = path.join(
      tmpdir(),
      `hatchmark-suggest-test-${process.pid}-${Math.random().toString(36).slice(2)}.json`,
    );
    await writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
    cleanup.push(file);
    return file;
  }

  it("reads a preview payload and lets flags win", async () => {
    const file = await draftFile({
      title: "Old title",
      body: BODY,
      email: null,
      context: { version: "0.0.1", component: "map", codes: ["HM5040"] },
    });
    const result = await cli(["suggest", "--from", file, "--title", TITLE], { agent: true });
    expect(result.code).toBe(0);
    expect(result.json().payload).toEqual(
      payload({ context: { version: VERSION, component: "map", codes: ["HM5040"] } }),
    );
  });

  it.each([
    [
      "a field Hatchmark does not send",
      { title: TITLE, body: BODY, project: "sales" },
      "no field project",
    ],
    [
      "an unknown context field",
      { title: TITLE, body: BODY, context: { path: "/x" } },
      "no field context.path",
    ],
    ["a title that is not a string", { title: 4, body: BODY }, "title must be a string"],
    [
      "codes that are not a list",
      { title: TITLE, body: BODY, context: { codes: "HM5040" } },
      "context.codes must be a list of strings",
    ],
    ["something other than an object", [TITLE], "must hold an object"],
    ["text that is not JSON", "{", "cannot read it"],
  ])("rejects %s", async (_name, value, message) => {
    const file = await draftFile(value);
    const result = await cli(["suggest", "--from", file, "--yes"], { agent: true });
    expect(result.code).toBe(2);
    expect(result.json().diagnostics[0].message).toContain(message);
  });
});

describe("hatchmark suggest help", () => {
  it("documents the command and that only a person in a terminal is asked", async () => {
    const help = await cli(["suggest", "--help"]);
    expect(help.json()).toMatchObject({ command: "suggest" });
    expect(help.json().example.command).toContain("hatchmark suggest --title");
    const top = await cli(["--help", "--format", "human"]);
    expect(top.stdout).toContain(
      "Nothing prompts, except\nhatchmark suggest run by a person in a terminal.",
    );
    expect(top.stdout).toMatch(/^ {2}suggest +Suggest a feature/m);
  });
});

async function listen(
  handler: Parameters<typeof createServer>[1],
): Promise<{ base: string; close: () => Promise<void>; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    handler?.(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

describe("hatchmark suggest sends only where the preview said", () => {
  it("names the endpoint in the preview and pins an override in the send command", async () => {
    const result = await cli(["suggest", "--title", TITLE, "--body", BODY], {
      env: { HATCHMARK_API_URL: "http://127.0.0.1:8787/" },
    });
    expect(result.json().endpoint).toBe("http://127.0.0.1:8787/v1/suggest");
    const words = shellWords(result.json().send);
    expect(words[0]).toBe("HATCHMARK_API_URL=http://127.0.0.1:8787");
    expect(words[1]).toBe("hatchmark");
  });

  it.each([
    ["a query", "http://127.0.0.1:8787?mode=staging"],
    ["an empty query", "http://127.0.0.1:8787/?"],
    ["a fragment", "http://127.0.0.1:8787/#x"],
    ["a path", "http://127.0.0.1:8787/api"],
    ["credentials", "http://user:pass@127.0.0.1:8787"],
    ["another scheme", "ftp://127.0.0.1"],
    ["text that is not a URL", "staging"],
  ])("refuses a HATCHMARK_API_URL with %s before sending", async (_name, base) => {
    const result = await cli(["suggest", "--title", TITLE, "--body", BODY, "--yes"], {
      env: { HATCHMARK_API_URL: base },
    });
    expect(result.code).toBe(2);
    expect(result.json().diagnostics[0].message).toContain("HATCHMARK_API_URL must be");
  });

  it("does not follow a redirect", async () => {
    const server = await listen((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(307, { location: "/v1/suggest-elsewhere" });
        res.end();
      });
    });
    try {
      const { value, out } = io({ env: { HATCHMARK_API_URL: server.base } });
      delete value.fetch;
      const code = await run(["suggest", "--title", TITLE, "--body", BODY, "--yes"], value);
      expect(code).toBe(3);
      expect(server.requests).toEqual(["POST /v1/suggest"]);
      const json = JSON.parse(out.stdout);
      expect(json.sent).toBe(false);
      expect(json.diagnostics[0].message).toBe(
        "rejected by the service (307): it answered with a redirect, which Hatchmark does not follow",
      );
    } finally {
      await server.close();
    }
  });
});

describe("hatchmark suggest asks only a person at a terminal", () => {
  it.each([
    ["in CI", { terminal: true, env: { CI: "true" } }, []],
    [
      "when stdout is not a terminal, even with --format human",
      { stdinTTY: true },
      ["--format", "human"],
    ],
    [
      "when an agent runs it, even with --format human",
      { terminal: true, agent: true },
      ["--format", "human"],
    ],
  ])("never asks %s", async (_name, opts, extra) => {
    const result = await cli(["suggest", "--title", TITLE, "--body", BODY, ...extra], opts);
    expect(result.code).toBe(0);
    expect(result.prompts).toEqual([]);
    expect(result.stdout).toContain("Suggestion not sent.");
  });

  it("treats CI=false as no CI", async () => {
    const result = await cli(
      ["suggest", "--title", TITLE, "--body", BODY, "--email", "you@example.com"],
      {
        terminal: true,
        env: { CI: "false" },
        lines: ["n"],
      },
    );
    expect(result.prompts).toEqual(["Send? [y/N] "]);
  });
});

describe("hatchmark suggest says when delivery is unconfirmed", () => {
  it("does not claim the suggestion was not sent when the service took the request and never answered", async () => {
    const bodies: string[] = [];
    const server = await listen((req) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => bodies.push(body));
    });
    try {
      const { value } = io({ env: { HATCHMARK_API_URL: server.base } });
      delete value.fetch;
      const result = await suggest(
        { io: value, root: tmpdir(), mode: "json", color: false, quiet: false },
        [],
        { title: TITLE, body: BODY, codes: [], yes: true },
        300,
      );
      expect(bodies.map((b) => JSON.parse(b))).toEqual([payload()]);
      expect(result.exitCode).toBe(3);
      const json = result.json as {
        sent: unknown;
        diagnostics: { message: string; help: string }[];
      };
      expect(json.sent).toBeNull();
      expect(json.diagnostics[0]?.message).toMatch(/^delivery unconfirmed: no answer from /);
      expect(json.diagnostics[0]?.message).not.toContain("suggestion not sent");
      expect(json.diagnostics[0]?.help).toContain("may deliver it twice");
    } finally {
      await server.close();
    }
  });

  it("says the suggestion was not sent when the connection was refused", async () => {
    const server = await listen(() => {});
    await server.close();
    const { value, out } = io({ env: { HATCHMARK_API_URL: server.base } });
    delete value.fetch;
    const code = await run(["suggest", "--title", TITLE, "--body", BODY, "--yes"], value);
    expect(code).toBe(3);
    const json = JSON.parse(out.stdout);
    expect(json.sent).toBe(false);
    expect(json.diagnostics[0].message).toMatch(/^cannot reach .*; suggestion not sent$/);
  });

  it("offers the saved draft only for the case it did not arrive", async () => {
    const fetch = (async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      });
    }) as typeof globalThis.fetch;
    const result = await cli(["suggest", "--no-color", "--title", TITLE, "--body", BODY], {
      terminal: true,
      lines: ["", "y"],
      fetch,
    });
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("delivery unconfirmed: the connection to");
    const match =
      /To send it again if it did not arrive, run:\n {2}hatchmark suggest --from (\S+)$/.exec(
        result.stdout.trim(),
      );
    expect(match).not.toBeNull();
    cleanup.push(shellWords(match?.[1] ?? "")[0] as string);
  });
});

describe("hatchmark suggest keeps a typed suggestion that is too large", () => {
  it("saves it instead of sending", async () => {
    const result = await cli(["suggest", "--no-color", "--title", TITLE], {
      terminal: true,
      lines: ["🌍".repeat(4500), "", ""],
    });
    expect(result.code).toBe(2);
    expect(result.prompts).not.toContain("Send? [y/N] ");
    const match = /run:\n {2}hatchmark suggest --from (\S+)$/.exec(result.stdout.trim());
    expect(match).not.toBeNull();
    cleanup.push(shellWords(match?.[1] ?? "")[0] as string);
  });
});
