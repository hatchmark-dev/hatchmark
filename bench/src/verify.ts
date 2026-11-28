import { existsSync, statSync } from "node:fs";
import type { BenchContext } from "./target.ts";
import { sha256File } from "./util.ts";

export async function verifyStaticBuild(
  ctx: BenchContext,
  csv: string,
  output: string,
): Promise<void> {
  if (!existsSync(csv) || (await sha256File(csv)) !== ctx.dataset.sha256) {
    throw new Error(`${csv} is not the current dataset; run setup again`);
  }
  if (!existsSync(output) || statSync(output).mtimeMs < statSync(csv).mtimeMs) {
    throw new Error(`${output} is older than its data; run setup again`);
  }
}
