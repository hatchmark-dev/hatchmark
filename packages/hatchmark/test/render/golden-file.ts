import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect } from "vitest";

const GOLDENS = new URL("./goldens/", import.meta.url);
const UPDATE = process.env.HATCHMARK_UPDATE_GOLDENS === "1";

export function golden(name: string, actual: string): void {
  const file = new URL(name, GOLDENS);
  if (UPDATE || !existsSync(file)) {
    if (!UPDATE) throw new Error(`missing golden ${name}; run pnpm test:update-goldens`);
    mkdirSync(new URL(".", file), { recursive: true });
    writeFileSync(file, actual);
    return;
  }
  const expected = readFileSync(file, "utf8");
  if (actual === expected) return;
  let at = 0;
  while (actual[at] === expected[at]) at++;
  const around = (text: string) => text.slice(Math.max(0, at - 120), at + 120);
  expect(around(actual), `${name} differs from its golden at offset ${at}`).toBe(around(expected));
}

export function goldenNames(dir: string): string[] {
  const url = new URL(dir, GOLDENS);
  return existsSync(url) ? readdirSync(url).sort() : [];
}

export function goldenPage(name: string, html: string): void {
  golden(
    name,
    `${html
      .split(/(?=<)|(?<=\})/)
      .map((part) => JSON.stringify(part))
      .join("\n")}\n`,
  );
}
