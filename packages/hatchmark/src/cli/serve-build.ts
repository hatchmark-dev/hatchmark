import "../geo/counties.js";
import { build } from "./commands/build.js";
import { EXIT } from "./io.js";

const [root, out] = process.argv.slice(2);
if (root === undefined || out === undefined) {
  process.stderr.write("usage: serve-build <project> <out>\n");
  process.exit(EXIT.usage);
}
const result = await build(
  {
    io: {
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
      cwd: process.cwd(),
      env: process.env,
      stdoutIsTTY: false,
      isAgent: async () => false,
    },
    root,
    mode: "json",
    color: false,
    quiet: true,
  },
  { out, freshness: true },
);
process.stdout.write(`${JSON.stringify(result.json)}\n`);
process.exitCode = result.exitCode;
