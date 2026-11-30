import { describe, expect, it } from "vitest";
import { componentShapeError } from "./docs-shape.ts";

const page = (...parts: string[]) => ["# Line", "", "Intro.", "", ...parts].join("\n");

describe("componentShapeError", () => {
  it("accepts Options and Examples first and Checks last", () => {
    expect(
      componentShapeError("line.md", page("## Options", "", "## Examples", "", "## Checks")),
    ).toBeNull();
  });

  it("ignores headings inside backtick and tilde fences", () => {
    const valid = page(
      "```md",
      "## Example Markdown",
      "```",
      "## Options",
      "## Examples",
      "## Checks",
      "~~~md",
      "## Notes",
      "~~~",
    );
    expect(componentShapeError("line.md", valid)).toBeNull();
    const fencedChecks = page(
      "## Options",
      "## Examples",
      "## Missing checks",
      "~~~md",
      "## Checks",
      "~~~",
    );
    expect(componentShapeError("line.md", fencedChecks)).toMatch(/must open with/);
  });

  it("keeps a fence open until a matching marker closes it", () => {
    const text = page("## Options", "## Examples", "````md", "```", "## Checks", "````");
    expect(componentShapeError("line.md", text)).toMatch(/must open with/);
  });

  it("rejects a missing Examples section or a section after Checks", () => {
    expect(componentShapeError("line.md", page("## Options", "## Checks"))).toMatch(
      /must open with/,
    );
    expect(
      componentShapeError("line.md", page("## Options", "## Examples", "## Checks", "## Behavior")),
    ).toMatch(/must open with/);
  });
});
