export function headings(markdown: string, level: number): string[] {
  const prefix = `${"#".repeat(level)} `;
  const found: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split("\n")) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker !== null) {
      const [, run = "", rest = ""] = marker;
      if (fence === null) {
        fence = run;
        continue;
      }
      if (run[0] === fence[0] && run.length >= fence.length && rest.trim() === "") {
        fence = null;
        continue;
      }
    }
    if (fence === null && line.startsWith(prefix)) found.push(line.slice(prefix.length).trim());
  }
  return found;
}

export function componentShapeError(source: string, markdown: string): string | null {
  const sections = headings(markdown, 2);
  if (sections[0] === "Options" && sections[1] === "Examples" && sections.at(-1) === "Checks") {
    return null;
  }
  return `${source} must open with ## Options and ## Examples and end with ## Checks`;
}
