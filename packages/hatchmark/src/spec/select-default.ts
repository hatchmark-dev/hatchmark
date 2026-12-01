import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import type { SpecFile } from "./project.js";

/**
 * HM4098 for the first number in the default of the select filter at index whose written text
 * differs from the text it reads as, such as 1.0 read as "1", on a column that holds text.
 */
export function misreadDefault(
  file: SpecFile<"dashboard">,
  index: number,
  filter: { id: string; column: string },
): Diagnostic | undefined {
  const pointer = `/filters/${index}/default`;
  const found = file.document.locate(pointer);
  if (!found?.exact) return undefined;
  const written =
    found.node.kind === "array"
      ? found.node.items.map((node, k) => ({ node, at: `${pointer}/${k}` }))
      : [{ node: found.node, at: pointer }];
  for (const { node, at } of written) {
    if (node.kind !== "number") continue;
    const text = file.document.text.slice(node.start, node.end);
    if (text === String(node.value)) continue;
    return {
      code: "HM4098",
      severity: "error",
      message: `default ${text} of filter "${filter.id}" reads as "${node.value}" on text column "${filter.column}"`,
      file: file.file,
      pointer: at,
      ...file.document.locationOf(at),
      help: `quote it to keep it as written, such as default: "${text}"`,
      docs: docsCommand("HM4098"),
    };
  }
  return undefined;
}
