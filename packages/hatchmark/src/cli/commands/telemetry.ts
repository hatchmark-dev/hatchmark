import { randomUUID } from "node:crypto";
import type { CommandHelp } from "../help.js";
import { type CommandContext, type CommandResult, EXIT } from "../io.js";
import {
  stateFile,
  type TelemetryStatus,
  telemetryStatus,
  withStateLock,
  writeState,
} from "../telemetry.js";
import { usageError } from "../usage.js";

export const telemetryHelp: CommandHelp = {
  name: "telemetry",
  summary:
    "Show whether Hatchmark sends anonymous usage data, or turn it on or off on this machine.",
  usage: "hatchmark telemetry [status|enable|disable]",
  options: [
    {
      flag: "status",
      description: "Show whether events are sent, and which switch turned them off. The default.",
    },
    {
      flag: "enable",
      description: "Send anonymous usage events from this machine again, with a new random ID.",
    },
    {
      flag: "disable",
      description: "Stop sending from this machine and delete the random ID and any queued events.",
    },
  ],
  example: {
    command: "hatchmark telemetry disable",
    description:
      "Turns telemetry off for every project on this machine. hatchmark docs telemetry lists what is sent.",
  },
};

const ACTIONS = ["status", "enable", "disable"] as const;

const OFF_TEXT: Record<NonNullable<TelemetryStatus["off"]>, string> = {
  DO_NOT_TRACK: "off: DO_NOT_TRACK is set",
  HATCHMARK_TELEMETRY_DISABLED: "off: HATCHMARK_TELEMETRY_DISABLED is set",
  "hatchmark.yaml": "off: this project's hatchmark.yaml sets telemetry: false",
  "hatchmark telemetry disable": "off: turned off with hatchmark telemetry disable",
  "unreadable setting":
    "off: the setting file can't be read; hatchmark telemetry enable or disable rewrites it",
};

function describe(status: TelemetryStatus, action: string): CommandResult {
  const lines = [
    status.off === null ? "Telemetry is on." : `Telemetry is ${OFF_TEXT[status.off]}.`,
    ...(status.id !== null ? [`Anonymous ID: ${status.id}`] : []),
    ...(status.enabled ? [`Events waiting to be sent: ${status.queued}`] : []),
    ...(status.file !== null ? [`Setting stored in ${status.file}`] : []),
    "What is sent: hatchmark docs telemetry",
  ];
  return {
    exitCode: EXIT.ok,
    json: {
      format_version: "1",
      action,
      enabled: status.enabled,
      off: status.off,
      id: status.id,
      queued: status.queued,
      file: status.file,
    },
    human: lines.join("\n"),
  };
}

export async function telemetry(
  ctx: CommandContext,
  positionals: string[],
): Promise<CommandResult> {
  const [action = "status", extra] = positionals;
  if (!(ACTIONS as readonly string[]).includes(action)) {
    return usageError("HM0002", `unknown telemetry action "${action}"`, {
      expected: [...ACTIONS],
      input: action,
    });
  }
  if (extra !== undefined) {
    return usageError("HM0002", `unexpected argument "${extra}"`, {
      help: "run hatchmark telemetry --help",
    });
  }
  if (action !== "status") {
    const file = stateFile(ctx.io.env);
    if (file === undefined) {
      return usageError("HM0002", "no home directory to store the telemetry setting in", {
        help: "set HOME, or turn telemetry off with HATCHMARK_TELEMETRY_DISABLED=1",
      });
    }
    const state =
      action === "enable"
        ? { enabled: true, id: randomUUID(), sent_at: Date.now(), queue: [] }
        : { enabled: false };
    const written = await withStateLock(file, true, () =>
      writeState(file, state).then(() => true),
    ).catch(() => undefined);
    if (written === undefined) await writeState(file, state);
  }
  return describe(await telemetryStatus(ctx.io.env, ctx.root), action);
}
