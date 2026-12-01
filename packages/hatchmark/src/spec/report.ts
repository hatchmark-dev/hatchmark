import {
  type Diagnostic,
  docsCommand,
  SpecDocument,
  type SpecMember,
  type SpecNode,
  syntaxDiagnostics,
} from "../diagnostics/index.js";

export const REPORT_EXTENSION = ".md";

const FENCE_OPEN = /^```hatchmark[ \t]*$/;
const FENCE_CLOSE = /^```[ \t]*$/;
const FRONTMATTER = /^---[ \t]*$/;
const PAGE_BREAK = /^ {0,3}---+[ \t]*$/;
const FENCE_HELP = "write one block, such as type: line, metrics: [revenue] and grain: month";

interface Line {
  start: number;
  end: number;
  text: string;
}

function lines(text: string): Line[] {
  const out: Line[] = [];
  const pattern = /\r\n|\r|\n/g;
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    out.push({ start, end: match.index, text: text.slice(start, match.index) });
    start = match.index + match[0].length;
  }
  if (start < text.length) out.push({ start, end: text.length, text: text.slice(start) });
  return out;
}

function shift(node: SpecNode, by: number): void {
  node.start += by;
  node.end += by;
  if (node.tag !== undefined) node.tag = { start: node.tag.start + by, end: node.tag.end + by };
  if (node.kind === "object") {
    for (const member of node.members) {
      member.keyStart += by;
      member.keyEnd += by;
      if (member.keyTag !== undefined) {
        member.keyTag = { start: member.keyTag.start + by, end: member.keyTag.end + by };
      }
      shift(member.value, by);
    }
  } else if (node.kind === "array") {
    for (const item of node.items) shift(item, by);
  }
}

export interface ReportParts {
  document: SpecDocument;
  diagnostics: Diagnostic[];
  /** Indices of the top-level blocks that start a new printed page. */
  breaks: number[];
}

/**
 * Reads a Markdown report: YAML frontmatter between --- lines, then prose and ```hatchmark fences
 * that each hold one dashboard block. Prose between fences becomes a text block, and a --- line
 * between them starts a new page. The parts are assembled into one document whose nodes point into
 * the Markdown, so every diagnostic names a line of the report.
 */
export function readReport(file: string, text: string): ReportParts {
  const diagnostics: Diagnostic[] = [];
  const all = lines(text);
  let whole: SpecDocument | undefined;
  const comments: string[] = [];
  const at = () => {
    whole ??= new SpecDocument(file, text, { root: undefined, value: undefined });
    return whole;
  };
  const structure = (start: number, end: number, message: string, help: string) => {
    diagnostics.push({
      code: "HM1010",
      severity: "error",
      message,
      file,
      ...at().location(start, end),
      help,
      docs: docsCommand("HM1010"),
    });
  };
  const parse = (start: number, end: number) => {
    const part = new SpecDocument(file, text.slice(start, end));
    const errors = part.errors.map((error) => ({
      ...error,
      start: error.start + start,
      end: error.end + start,
      ...(error.related === undefined ? {} : { related: error.related + start }),
    }));
    diagnostics.push(...syntaxDiagnostics(at(), errors));
    if (part.root !== undefined) shift(part.root, start);
    comments.push(...part.comments);
    return { root: part.root, value: part.value, errors };
  };

  let index = 0;
  let front: ReturnType<typeof parse> | undefined;
  if (all[0] !== undefined && FRONTMATTER.test(all[0].text)) {
    const close = all.findIndex((line, i) => i > 0 && FRONTMATTER.test(line.text));
    if (close === -1) {
      structure(
        all[0].start,
        all[0].end,
        "the frontmatter is not closed",
        "end it with a --- line",
      );
      index = all.length;
    } else {
      front = parse(all[1]?.start ?? all[0].end, all[close]?.start ?? text.length);
      if (front.root !== undefined && front.root.kind !== "object") {
        structure(
          front.root.start,
          front.root.end,
          "the frontmatter is not a mapping",
          "write keys such as title: and period:",
        );
        front = undefined;
      }
      index = close + 1;
    }
  }

  const bodyStart = all[index]?.start ?? text.length;
  const nodes: SpecNode[] = [];
  const values: unknown[] = [];
  const breaks: number[] = [];
  let breakNext = false;
  let prose: { start: number; end: number } | undefined;
  const push = (node: SpecNode, value: unknown) => {
    if (breakNext && nodes.length > 0) breaks.push(nodes.length);
    breakNext = false;
    nodes.push(node);
    values.push(value);
  };
  const flush = () => {
    if (prose === undefined) return;
    const { start, end } = prose;
    prose = undefined;
    const markdown = text.slice(start, end);
    const key = (name: string, value: SpecNode): SpecMember => ({
      key: name,
      keyStart: start,
      keyEnd: start,
      value,
    });
    push(
      {
        kind: "object",
        flow: false,
        start,
        end,
        members: [
          key("type", { kind: "string", value: "text", style: "raw", start, end: start }),
          key("markdown", { kind: "string", value: markdown, style: "raw", start, end }),
        ],
      },
      { type: "text", markdown },
    );
  };

  for (; index < all.length; index++) {
    const line = all[index] as Line;
    if (FENCE_OPEN.test(line.text)) {
      flush();
      let close = index + 1;
      while (close < all.length && !FENCE_CLOSE.test((all[close] as Line).text)) close++;
      if (close === all.length) {
        structure(
          line.start,
          line.end,
          "this ```hatchmark fence is not closed",
          "end it with a ``` line",
        );
      }
      const from = Math.min(all[index + 1]?.start ?? line.end, all[close]?.start ?? text.length);
      const to = all[close]?.start ?? text.length;
      if (text.slice(from, to).trim() === "") {
        structure(line.start, line.end, "this ```hatchmark fence holds no block", FENCE_HELP);
        index = close;
        continue;
      }
      const block = parse(from, to);
      if (block.root?.kind === "object") push(block.root, block.value);
      else if (block.errors.length === 0) {
        structure(
          line.start,
          line.end,
          "a ```hatchmark fence holds one block, written as a mapping",
          FENCE_HELP,
        );
      }
      index = close;
      continue;
    }
    if (PAGE_BREAK.test(line.text)) {
      flush();
      breakNext = true;
      continue;
    }
    if (line.text.trim() === "") continue;
    prose = { start: prose?.start ?? line.start, end: line.end };
  }
  flush();

  const members: SpecMember[] = [
    ...(front?.root?.kind === "object" ? front.root.members : []),
    {
      key: "blocks",
      keyStart: bodyStart,
      keyEnd: bodyStart,
      value: { kind: "array", flow: false, start: bodyStart, end: text.length, items: nodes },
    },
  ];
  const head = (front?.value ?? {}) as Record<string, unknown>;
  const document = new SpecDocument(file, text, {
    root: { kind: "object", flow: false, start: 0, end: text.length, members },
    value: { ...head, blocks: values },
    comments,
    reread: (edited) => {
      const read = readReport(file, edited);
      return {
        value: read.document.value,
        errors: read.diagnostics.filter((d) => d.severity === "error"),
        comments: read.document.comments,
      };
    },
  });
  return { document, diagnostics, breaks };
}
