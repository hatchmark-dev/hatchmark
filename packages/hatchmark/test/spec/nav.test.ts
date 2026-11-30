import { describe, expect, it } from "vitest";
import {
  checkReferences,
  type NavConfig,
  type NavPage,
  parseSpecFile,
  projectNav,
} from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { CONFIG, DASHBOARD, projectFrom } from "./helpers.js";

const PAGES: NavPage[] = [
  { name: "2026-10", title: "October review", report: true },
  { name: "customers", title: "Customers", report: false },
  { name: "refunds", title: "Refunds", report: false },
  { name: "sales", title: "Global sales", report: false },
];

describe("projectNav", () => {
  it("lists every dashboard, then every report, by default", () => {
    expect(projectNav(undefined, PAGES)).toEqual([
      {
        links: [
          { name: "customers", label: "Customers" },
          { name: "refunds", label: "Refunds" },
          { name: "sales", label: "Global sales" },
        ],
      },
      { label: "Reports", links: [{ name: "2026-10", label: "October review" }] },
    ]);
  });

  it("draws one list without headings when there are no reports", () => {
    expect(projectNav(undefined, PAGES.slice(1))).toEqual([
      {
        links: [
          { name: "customers", label: "Customers" },
          { name: "refunds", label: "Refunds" },
          { name: "sales", label: "Global sales" },
        ],
      },
    ]);
  });

  it("follows nav's order, groups and labels, and lists the pages it leaves out under Other", () => {
    const nav: NavConfig = [
      { page: "sales", label: "Overview" },
      { group: "Finance", pages: ["refunds", "2026-10"] },
    ];
    expect(projectNav(nav, PAGES)).toEqual([
      { links: [{ name: "sales", label: "Overview" }] },
      {
        label: "Finance",
        links: [
          { name: "refunds", label: "Refunds" },
          { name: "2026-10", label: "October review" },
        ],
      },
      { label: "Other", links: [{ name: "customers", label: "Customers" }] },
    ]);
  });

  it("lists the pages nav leaves out at the end when it has no groups", () => {
    expect(projectNav(["refunds", "sales"], PAGES)).toEqual([
      {
        links: [
          { name: "refunds", label: "Refunds" },
          { name: "sales", label: "Global sales" },
          { name: "customers", label: "Customers" },
          { name: "2026-10", label: "October review" },
        ],
      },
    ]);
  });

  it("skips names that are no page and names listed again", () => {
    expect(projectNav(["sales", "salse", { group: "Again", pages: ["sales"] }], PAGES)).toEqual([
      {
        links: [
          { name: "sales", label: "Global sales" },
          { name: "customers", label: "Customers" },
          { name: "refunds", label: "Refunds" },
          { name: "2026-10", label: "October review" },
        ],
      },
    ]);
  });
});

function check(nav: unknown) {
  const project = projectFrom({
    config: { ...CONFIG, nav },
    dashboards: { sales: DASHBOARD, refunds: { ...DASHBOARD, title: "Refunds" } },
  });
  return [...project.config.diagnostics, ...checkReferences(project)];
}

describe("nav in hatchmark.yaml", () => {
  it("accepts page names, labels and groups", () => {
    expect(
      check(["sales", { group: "Finance", pages: [{ page: "refunds", label: "Refunds" }] }]),
    ).toEqual([]);
  });

  it("reports an unknown page with the closest name (HM2062)", () => {
    const found = check([
      "sales",
      { group: "Finance", pages: [{ page: "refund", label: "R" }] },
      { group: "Later", pages: ["refunds"] },
    ]);
    expect(found).toMatchObject([
      {
        code: "HM2062",
        pointer: "/nav/1/pages/0/page",
        message: 'unknown page "refund"',
        help: 'did you mean "refunds"?',
        expected: ["sales", "refunds"],
      },
    ]);
  });

  it("reports a page listed twice (HM2063)", () => {
    expect(check(["sales", "refunds", { group: "Again", pages: ["sales"] }])).toMatchObject([
      {
        code: "HM2063",
        pointer: "/nav/2/pages/0",
        message: 'page "sales" is already listed at /nav/0',
      },
    ]);
  });

  it("reports an ungrouped page after a group (HM2064)", () => {
    expect(check([{ group: "Sales", pages: ["sales"] }, "refunds"])).toMatchObject([
      { code: "HM2064", pointer: "/nav/1", message: 'page "refunds" comes after a group' },
    ]);
  });

  it("warns about a page nav leaves out (HM2065)", () => {
    expect(check([{ group: "Sales", pages: ["sales"] }])).toMatchObject([
      {
        code: "HM2065",
        severity: "warning",
        pointer: "/nav",
        message: 'page "refunds" is not in nav',
        help: "it is listed under Other; add it to nav where it belongs",
      },
    ]);
  });

  it("rejects an empty group and unknown keys", () => {
    const config = parseSpecFile(
      "project",
      "hatchmark.yaml",
      toYaml({
        ...CONFIG,
        nav: [
          { group: "Empty", pages: [] },
          { page: "sales", title: "x" },
        ],
      }),
    );
    expect(config.diagnostics.map((d) => [d.code, d.pointer])).toEqual([
      ["HM3005", "/nav/0/pages"],
      ["HM3002", "/nav/1/title"],
    ]);
  });

  it("takes the page title when an entry has no label, and an empty nav as an order", () => {
    expect(
      projectNav([{ page: "sales" }, { group: "More", pages: [{ page: "refunds" }] }], PAGES),
    ).toEqual([
      { links: [{ name: "sales", label: "Global sales" }] },
      { label: "More", links: [{ name: "refunds", label: "Refunds" }] },
      {
        label: "Other",
        links: [
          { name: "customers", label: "Customers" },
          { name: "2026-10", label: "October review" },
        ],
      },
    ]);
    const config = parseSpecFile(
      "project",
      "hatchmark.yaml",
      toYaml({ ...CONFIG, nav: [{ page: "sales" }] }),
    );
    expect(config.diagnostics).toEqual([]);
    expect(
      parseSpecFile("project", "hatchmark.yaml", toYaml({ ...CONFIG, nav: [] })).diagnostics,
    ).toEqual([]);
  });
});

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const line = (span: number) => ({ type: "line", metrics: ["revenue"], grain: "month", span });

function layoutChecks(blocks: unknown[], nav: boolean, code: string) {
  const project = projectFrom({
    dashboards: {
      sales: { title: "Sales", period: PERIOD, blocks },
      ...(nav ? { refunds: { ...DASHBOARD, title: "Refunds" } } : {}),
    },
  });
  return checkReferences(project).filter(
    (d) => d.code === code && d.file === "dashboards/sales.yaml",
  );
}

describe("layout checks on pages beside the navigation", () => {
  it("checks row groups at the width a 1440 px window leaves beside the sidebar (HM2035)", () => {
    const blocks = [
      { type: "group", span: 6, blocks: [{ type: "kpi", metric: "revenue" }, line(9)] },
    ];
    expect(layoutChecks(blocks, false, "HM2035")).toEqual([]);
    expect(layoutChecks(blocks, true, "HM2035")).toMatchObject([
      {
        pointer: "/blocks/0",
        message:
          "at 1440 px beside the navigation this row group is too narrow to give each of its blocks its minimum width, so they are drawn one above the other",
      },
    ]);
  });

  it("measures text cards at the 1160 tier beside the sidebar (HM5051)", () => {
    const markdown = Array.from({ length: 140 }, (_, i) => `word${i % 7}`).join(" ");
    const blocks = [line(8), { type: "text", markdown, span: 4, title: "Notes" }];
    expect(layoutChecks(blocks, false, "HM5051")).toEqual([]);
    const found = layoutChecks(blocks, true, "HM5051");
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toMatch(
      /^this text card is about \d+ px tall at 1440 px beside the navigation, taller than the 366 px charts in its row/,
    );
  });
});
