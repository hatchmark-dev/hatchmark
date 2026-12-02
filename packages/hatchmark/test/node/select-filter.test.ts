import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { SELECT_SEARCH_FROM, selectControl } from "@hatchmark/render/select.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type SegmentData, stateKey } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 120_000 });

afterAll(removeProjects);

const ROWS = [
  "ordered_at,channel,customer,amount,sku",
  ...Array.from(
    { length: 60 },
    (_, i) =>
      `2026-05-${String((i % 28) + 1).padStart(2, "0")}T12:00:00Z,${["Email", "Social", "Paid"][i % 3]},c${i % 20},${i + 1},s${i % 33}`,
  ),
].join("\n");

async function project(filters: unknown[]) {
  const base = { type: "aggregate", table: "orders", time: "ordered_at" };
  return writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "select",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": `${ROWS}\n`,
    "metrics/revenue.yaml": metric({ ...base, aggregate: "sum", column: "amount" }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-05-31", range: "last_30_days", compare: "none" },
      filters,
      blocks: [{ type: "kpi", id: "k", metric: "revenue" }],
    },
  });
}

const embedded = (html: string) =>
  readSegments(
    JSON.parse(
      html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s)?.[1] ??
        "null",
    ),
  ) as SegmentData | null;

describe("select filter build", () => {
  it("refuses more combinations than a page builds, naming each filter's choices", async () => {
    const { root } = await project([
      { type: "select", id: "customer", column: "customer", multiple: true },
      { type: "select", id: "sku", column: "sku" },
    ]);
    const built = await buildProject(root);
    expect(built.code).not.toBe(0);
    const report = built.report as {
      diagnostics: { code: string; message: string; pointer?: string }[];
    };
    const hit = report.diagnostics.find((d) => d.code === "HM4025");
    expect(hit?.message).toContain(
      'would build 714 filter combinations, more than 256 ("customer" 20 values (21 choices), "sku" 33 values (34 choices))',
    );
    expect(hit?.message).toContain(
      "filter on a column with fewer values, or split the page into dashboards with fewer filters",
    );
    expect(hit?.pointer).toBe("/filters/1");
  });

  it("builds a multiple select over 33 values as All and each value, warning at that filter", async () => {
    const { root } = await project([
      { type: "select", id: "channel", column: "channel" },
      { type: "select", id: "sku", column: "sku", multiple: true },
    ]);
    const built = await buildProject(root);
    expect(built.code).toBe(0);
    const report = built.report as {
      diagnostics: { code: string; message: string; pointer?: string }[];
    };
    const hit = report.diagnostics.find((d) => d.code === "HM4026");
    expect(hit?.message).toContain("builds 136 states");
    expect(hit?.message).toContain('"sku" 33 values (34 choices)');
    expect(hit?.pointer).toBe("/filters/1");
    const data = embedded(await readFile(path.join(root, "dist", "d", "index.html"), "utf8"));
    expect(Object.keys(data?.states ?? {})).toHaveLength(136);
    expect(data?.combine?.selects).toEqual(["sku"]);
  });

  it("builds a single select over the same column, with All and each value, and warns of the 21 states", async () => {
    const { root } = await project([{ type: "select", id: "customer", column: "customer" }]);
    const built = await buildProject(root);
    expect(built.code).toBe(0);
    const warnings = (
      built.report as { diagnostics: { code: string; message: string; severity: string }[] }
    ).diagnostics.filter((d) => d.code === "HM4026");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.severity).toBe("warning");
    expect(warnings[0]?.message).toContain('dashboard "d" builds 21 states, 21 times the work');
    expect(warnings[0]?.message).toContain(
      "filter on a column with fewer values, or split the page into dashboards with fewer filters",
    );
    const data = embedded(await readFile(path.join(root, "dist", "d", "index.html"), "utf8"));
    expect(Object.keys(data?.states ?? {})).toHaveLength(21);
    const html = await readFile(path.join(root, "dist", "d", "index.html"), "utf8");
    expect(html).toContain('class="hm-select-search"');
  });

  it("offers a default no row holds, showing no rows for it", async () => {
    const { root } = await project([
      { type: "select", id: "channel", column: "channel", default: "Print" },
    ]);
    const built = await buildProject(root);
    expect(built.code).toBe(0);
    expect(JSON.stringify(built.report)).not.toContain("HM4026");
    const html = await readFile(path.join(root, "dist", "d", "index.html"), "utf8");
    const data = embedded(html);
    expect(data?.selects?.[0]?.options.map((o) => o.key)).toEqual([
      "Email",
      "Paid",
      "Print",
      "Social",
    ]);
    const shown = data?.states[stateKey([["Print"]], "")];
    expect(shown?.data.blocks[0]).toMatchObject({ value: 0 });
    expect(html).toContain(
      'aria-checked="true" tabindex="0" data-hm-option="Print">Print</button>',
    );
  });

  it("draws no control for a select on a column no source has", async () => {
    const { root } = await project([
      { type: "select", id: "tier", column: "tier", default: "gold" },
    ]);
    expect((await buildProject(root)).code).toBe(0);
    const html = await readFile(path.join(root, "dist", "d", "index.html"), "utf8");
    expect(html).not.toContain("hm-select");
    expect(embedded(html)).toBeNull();
  });
});

describe("selectControl", () => {
  const filter = { id: "region", label: "Region", multiple: false, selected: ["West"] };
  const choices = (n: number) => ({
    id: "region",
    multiple: false,
    options: Array.from({ length: n }, (_, i) => ({
      key: i === 0 ? "West" : `R${i}`,
      value: `R${i}`,
    })),
  });

  it("opens with a search field only for long lists", () => {
    expect(selectControl(filter, choices(SELECT_SEARCH_FROM - 1))).not.toContain(
      "hm-select-search",
    );
    expect(selectControl(filter, choices(SELECT_SEARCH_FROM))).toContain("hm-select-search");
  });

  it("draws a single select whose choices fit a phone line as radio buttons", () => {
    const html = selectControl(filter, choices(3));
    expect(html).toContain('role="radiogroup" aria-label="Region"');
    expect(html).toContain('aria-checked="false" tabindex="-1" data-hm-all>All</button>');
    expect(html).toContain('aria-checked="true" tabindex="0" data-hm-option="West">West</button>');
    expect(html).not.toContain("listbox");
    const listed = selectControl(filter, { ...choices(3), listed: true });
    expect(listed).not.toContain("data-hm-all");
    expect(listed.match(/role="radio"/g)).toHaveLength(3);
  });

  it("draws six short listed choices as buttons and keeps a list past a 390 px line or seven choices", () => {
    const listed = (keys: string[]) => ({
      id: "club",
      multiple: false,
      listed: true as const,
      options: keys.map((key) => ({ key, value: key })),
    });
    const clubs = ["EU", "Euro area", "Schengen", "EEA", "EFTA", "NATO"];
    const club = { ...filter, id: "club", label: "Club", selected: ["EU"] };
    expect(selectControl(club, listed(clubs)).match(/role="radio"/g)).toHaveLength(6);
    expect(selectControl(club, listed([...clubs, "Council of Europe"]))).toContain(
      'aria-haspopup="listbox"',
    );
    expect(selectControl(club, listed([...clubs, "OSCE", "G7"]))).toContain(
      'aria-haspopup="listbox"',
    );
  });

  it("keeps a list for choices too wide for a phone line, without All when listed", () => {
    const wide = (n: number) => ({
      ...choices(n),
      options: choices(n).options.map((o) => ({ ...o, key: `${o.key} region of the store` })),
    });
    const html = selectControl({ ...filter, selected: ["West region of the store"] }, wide(3));
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain("data-hm-all");
    expect(
      selectControl(
        { ...filter, selected: ["West region of the store"] },
        { ...wide(3), listed: true },
      ),
    ).not.toContain("data-hm-all");
  });

  it("names the listbox and marks the chosen value", () => {
    const html = selectControl(filter, choices(8));
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('role="listbox" tabindex="-1" aria-label="Region"');
    expect(html).toMatch(/aria-selected="true" data-hm-option="West"/);
    expect(html).not.toContain("aria-multiselectable");
    expect(selectControl({ ...filter, multiple: true }, choices(3))).toContain(
      'aria-multiselectable="true"',
    );
  });

  it("states the value without a list when the page has no choices", () => {
    const html = selectControl({ ...filter, selected: [] }, undefined);
    expect(html).toContain("data-hm-select-value>All</span>");
    expect(html).not.toContain("<button");
  });

  it("escapes labels and keys", () => {
    const html = selectControl(
      { ...filter, label: "<b>", selected: ['"x"'] },
      { id: "region", multiple: false, options: [{ key: '"x"', value: '"x"' }] },
    );
    expect(html).not.toContain("<b>");
    expect(html).toContain("&quot;x&quot;");
  });
});
