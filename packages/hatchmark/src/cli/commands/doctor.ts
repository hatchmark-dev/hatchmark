import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sourceCredentials } from "../../node/credentials.js";
import { caBundle, networkSettings } from "../../node/network.js";
import { CONFIG_FILE, isRemoteSource, parseSpecFile, SCHEMA_FILES } from "../../spec/index.js";
import { VERSION } from "../../version.js";
import type { CommandHelp } from "../help.js";
import { type CommandContext, type CommandResult, EXIT } from "../io.js";
import { packageRoot } from "../package-root.js";
import {
  inspectMcpConfig,
  MCP_CONFIGS,
  type McpConfig,
  mcpSnippet,
  planMcpConfigs,
  unwritable,
} from "./mcp-config.js";
import {
  homeDir,
  inspectSkill,
  installCommand,
  planSkillInstall,
  type SkillAgent,
  shellQuote,
  skillLocations,
} from "./skills.js";

export const doctorHelp: CommandHelp = {
  name: "doctor",
  summary:
    "Check that this machine can run Hatchmark: Node.js, bundled docs and schemas, project config, agent skill version, the project's MCP client config, and the proxy and ambient credentials the project uses.",
  usage: "hatchmark doctor",
  options: [],
  example: {
    command: "hatchmark doctor --json",
    description: "Exits 3 when a check fails; each check says how to fix it.",
  },
};

type Status = "ok" | "warn" | "fail";
interface Check {
  name: string;
  status: Status;
  detail: string;
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function networkChecks(
  ctx: CommandContext,
  configText: string | undefined,
): Promise<Check[]> {
  const env = ctx.io.env;
  let network: ReturnType<typeof networkSettings>;
  try {
    network = networkSettings(env);
    await caBundle(network);
  } catch (error) {
    return [{ name: "network", status: "fail", detail: message(error) }];
  }
  const checks: Check[] = [];
  const { https, http } = network.proxies;
  for (const proxy of [https, http]) {
    if (proxy === undefined || !("problem" in proxy)) continue;
    checks.push({
      name: "network",
      status: "warn",
      detail: `${proxy.problem}, so requests that need it stop with HM2056; ${proxy.help}`,
    });
  }
  const noProxy = [env.no_proxy, env.NO_PROXY].map((value) => value?.trim()).find(Boolean);
  const routes = [
    https !== undefined && "label" in https
      ? `https:// requests go through ${https.label} (${https.variable})`
      : "",
    http !== undefined && "label" in http
      ? `http:// requests and extension downloads go through ${http.label} (${http.variable})`
      : "",
  ]
    .filter((route) => route !== "")
    .join(" and ");
  if (routes !== "" || network.caFile !== undefined) {
    checks.push({
      name: "network",
      status: "ok",
      detail: [
        routes !== ""
          ? `${routes}${noProxy !== undefined ? `, except NO_PROXY (${noProxy})` : ""}`
          : undefined,
        network.caFile !== undefined
          ? `certificates are checked against ${network.caFile}`
          : undefined,
      ]
        .filter((part) => part !== undefined)
        .join("; "),
    });
  }
  const sources =
    configText === undefined
      ? {}
      : (parseSpecFile("project", CONFIG_FILE, configText).spec?.sources ?? {});
  for (const [name, source] of Object.entries(sources)) {
    if (!isRemoteSource(source) || source.storage.credentials !== "ambient") continue;
    try {
      const found = await sourceCredentials(name, source, env, network);
      checks.push({
        name: "credentials",
        status: "ok",
        detail: `source "${name}" uses ${found.description}${found.expires !== undefined ? `, valid until ${found.expires.toISOString()}` : ""}`,
      });
    } catch (error) {
      checks.push({
        name: "credentials",
        status: network.ambientForbidden ? "warn" : "fail",
        detail: message(error),
      });
    }
  }
  return checks;
}

export async function doctor(ctx: CommandContext): Promise<CommandResult> {
  const root = await packageRoot(path.dirname(fileURLToPath(import.meta.url)));
  const checks: Check[] = [];
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const nodeOk = major >= 24 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
  checks.push({
    name: "node",
    status: nodeOk ? "ok" : "fail",
    detail: nodeOk
      ? `Node.js ${process.versions.node}`
      : `Node.js ${process.versions.node} is not supported; install 22.18 or later on the 22 line, or 23.6 or later`,
  });

  const docs = path.join(root, "docs", "diagnostics.md");
  checks.push({
    name: "docs",
    status: (await exists(docs)) ? "ok" : "fail",
    detail: (await exists(docs))
      ? `bundled docs for ${VERSION} at ${path.dirname(docs)}`
      : `bundled docs missing at ${path.dirname(docs)}; reinstall hatchmark`,
  });

  const missing: string[] = [];
  for (const file of Object.values(SCHEMA_FILES)) {
    if (!(await exists(path.join(root, "schema", file)))) missing.push(file);
  }
  checks.push({
    name: "schemas",
    status: missing.length === 0 ? "ok" : "fail",
    detail:
      missing.length === 0
        ? "JSON Schemas present"
        : `missing ${missing.join(", ")}; reinstall hatchmark`,
  });

  const configText = await readFile(path.join(ctx.root, CONFIG_FILE), "utf8").catch(
    () => undefined,
  );
  const config = configText !== undefined;
  checks.push({
    name: "project",
    status: config ? "ok" : "warn",
    detail: config
      ? `${CONFIG_FILE} found in ${ctx.root}`
      : `no ${CONFIG_FILE} in ${ctx.root}; run hatchmark init to create a project`,
  });

  checks.push(...(await networkChecks(ctx, configText)));

  const copies = [];
  for (const location of skillLocations(ctx.root, homeDir(ctx.io.env))) {
    copies.push(await inspectSkill(location));
  }
  const current = copies.filter((c) => c.status === "current");
  const drift = copies.flatMap((c) =>
    c.status === "stale"
      ? [
          `${c.dir} is the agent skill of hatchmark ${c.version}, not ${VERSION}; run ${installCommand(ctx, c.agent, c.scope)}`,
        ]
      : c.status === "modified"
        ? [
            `${c.dir} was changed since hatchmark ${c.version} installed it; keep it, or replace it with ${installCommand(ctx, c.agent, c.scope, true)}`,
          ]
        : [],
  );
  checks.push({
    name: "skills",
    status: drift.length === 0 ? "ok" : "warn",
    detail:
      drift.length > 0
        ? drift.join("; ")
        : current.length > 0
          ? `agent skill ${VERSION} at ${current.map((c) => c.dir).join(", ")}`
          : "no Hatchmark agent skill installed; hatchmark skills install adds one for coding agents",
  });

  if (config) {
    const runs = (version: string | undefined) =>
      version === undefined ? "the project's installed hatchmark" : `hatchmark ${version}`;
    const refusal = (result: CommandResult) =>
      (result.json as { diagnostics?: { expected?: string[] }[] }).diagnostics?.[0]?.expected?.join(
        "; ",
      ) ?? "it is refused";
    const blocker = async (agents: SkillAgent[], force: boolean): Promise<string | undefined> => {
      const locations = skillLocations(ctx.root, undefined, agents, ["project"]);
      const skills = await planSkillInstall(locations, false);
      if (!Array.isArray(skills)) return refusal(skills);
      for (const plan of skills) {
        if (plan.status === "unchanged") continue;
        const problem = await unwritable(path.dirname(plan.location.dir));
        if (problem !== undefined) return problem;
      }
      const mcp = await planMcpConfigs(ctx.root, agents, force);
      return Array.isArray(mcp) ? undefined : refusal(mcp);
    };
    const configs: McpConfig[] = [];
    for (const agent of Object.keys(MCP_CONFIGS) as SkillAgent[])
      configs.push(await inspectMcpConfig(ctx.root, agent));
    const problems: string[] = [];
    for (const c of configs) {
      const install = installCommand(ctx, c.agent, "project");
      if (c.status === "stale") {
        const blocked = await blocker([c.agent], false);
        problems.push(
          `${c.path} runs ${runs(c.version)}, not ${runs(c.expected.args[0] === "-y" ? VERSION : undefined)}; ${blocked === undefined ? `run ${install}` : `${install} would fail (${blocked}), so replace it by hand, ${mcpSnippet(c)}`}`,
        );
      } else if (c.status === "foreign") {
        const entry =
          c.agent === "claude"
            ? 'the "hatchmark" entry under "mcpServers"'
            : "the [mcp_servers.hatchmark] table";
        const blocked = await blocker([c.agent], true);
        problems.push(
          `${c.path} has a hatchmark server entry that Hatchmark did not write, so Hatchmark leaves it; ${blocked === undefined ? `to let Hatchmark manage it, delete ${entry} and run ${install}` : `to use Hatchmark's entry, replace it by hand, ${mcpSnippet(c)}`}`,
        );
      } else if (c.problem !== undefined) {
        problems.push(c.problem);
      }
    }
    const current = configs.filter((c) => c.status === "current");
    const missing = async () => {
      const command = `hatchmark skills install${ctx.root === ctx.io.cwd ? "" : ` --cwd ${shellQuote(ctx.root)}`}`;
      const blocked = await blocker(Object.keys(MCP_CONFIGS) as SkillAgent[], false);
      return blocked === undefined
        ? `run ${command} to add it`
        : `${command} would fail (${blocked}), so add it by hand: ${configs.map((c) => `${c.file}, ${mcpSnippet(c)}`).join("; ")}`;
    };
    checks.push({
      name: "mcp",
      status: problems.length === 0 && current.length > 0 ? "ok" : "warn",
      detail:
        problems.length > 0
          ? problems.join("; ")
          : current.length > 0
            ? `hatchmark MCP server in ${current.map((c) => c.path).join(", ")}`
            : `no hatchmark MCP server in ${configs.map((c) => c.file).join(" or ")}; ${await missing()}`,
    });
  }

  const ok = checks.every((c) => c.status !== "fail");
  return {
    exitCode: ok ? EXIT.ok : EXIT.environment,
    json: { format_version: "1", ok, version: VERSION, checks },
    human: checks.map((c) => `${c.status.padEnd(4)}  ${c.name.padEnd(8)}  ${c.detail}`).join("\n"),
  };
}
