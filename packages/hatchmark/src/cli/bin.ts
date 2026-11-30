#!/usr/bin/env node
import path from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { determineAgent } from "@vercel/detect-agent";
import { run } from "./main.js";
import { sendInBackground } from "./telemetry.js";

const self = fileURLToPath(import.meta.url);
let terminal: Interface | undefined;
let ended = false;

function readLine(prompt: string): Promise<string | undefined> {
  if (ended) return Promise.resolve(undefined);
  if (terminal === undefined) {
    terminal = createInterface({ input: process.stdin, output: process.stdout });
    terminal.on("SIGINT", () => terminal?.close());
    terminal.on("close", () => {
      ended = true;
    });
  }
  const current = terminal;
  return new Promise((resolve) => {
    const onClose = () => resolve(undefined);
    current.once("close", onClose);
    current.question(prompt).then(
      (answer) => {
        current.off("close", onClose);
        resolve(answer);
      },
      () => resolve(undefined),
    );
  });
}

process.exitCode = await run(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  cwd: process.cwd(),
  env: process.env,
  stdoutIsTTY: process.stdout.isTTY === true,
  isAgent: async () => (await determineAgent()).isAgent,
  sendTelemetry: sendInBackground,
  stdinIsTTY: process.stdin.isTTY === true,
  readStdin: () => text(process.stdin),
  readLine,
  ...(self.split(path.sep).includes("node_modules") ? {} : { localCli: self }),
});
terminal?.close();
