import type { NavConfig } from "../spec-types.js";

export interface NavPage {
  name: string;
  title: string;
  report: boolean;
}

export interface NavLink {
  name: string;
  label: string;
}

/** A run of links, under a heading when label is set. */
export interface NavGroup {
  label?: string;
  links: NavLink[];
}

type NavEntry = NavConfig[number];
type NavPageEntry = Exclude<NavEntry, { group: string }>;

/** The relative URL from a page back to the site root, such as ../../ for finance/close. */
export function pageRoot(name: string): string {
  return "../".repeat(name.split("/").length);
}

/** A page's URL relative to the site root, each folder encoded on its own, such as finance/close/. */
export function pageHref(name: string): string {
  return `${name.split("/").map(encodeURIComponent).join("/")}/`;
}

export function navEntryPage(entry: string | { page: string }): string {
  return typeof entry === "string" ? entry : entry.page;
}

/**
 * The navigation of a project's pages: every dashboard, then every report, by default; with nav
 * from hatchmark.yaml, its order, groups and labels first, and the pages it leaves out after them,
 * under Other when nav has groups.
 * Names nav lists that are no page, or that it lists again, are skipped (check reports them).
 */
export function projectNav(config: NavConfig | undefined, pages: readonly NavPage[]): NavGroup[] {
  const byName = new Map(pages.map((p) => [p.name, p]));
  const placed = new Set<string>();
  const groups: NavGroup[] = [];
  const add = (links: NavLink[], label?: string) => {
    if (links.length === 0) return;
    const last = groups.at(-1);
    if (label === undefined && last !== undefined && last.label === undefined)
      last.links.push(...links);
    else groups.push(label === undefined ? { links } : { label, links });
  };
  const link = (entry: NavPageEntry): NavLink[] => {
    const name = navEntryPage(entry);
    const page = byName.get(name);
    if (page === undefined || placed.has(name)) return [];
    placed.add(name);
    return [{ name, label: typeof entry === "string" ? page.title : (entry.label ?? page.title) }];
  };
  for (const entry of config ?? []) {
    if (typeof entry === "object" && "group" in entry) add(entry.pages.flatMap(link), entry.group);
    else add(link(entry));
  }
  const rest = pages.filter((p) => !placed.has(p.name));
  const dashboards = rest.filter((p) => !p.report).map((p) => ({ name: p.name, label: p.title }));
  const reports = rest.filter((p) => p.report).map((p) => ({ name: p.name, label: p.title }));
  if (config === undefined && dashboards.length > 0 && reports.length > 0) {
    return [{ links: dashboards }, { label: "Reports", links: reports }];
  }
  add([...dashboards, ...reports], groups.some((g) => g.label !== undefined) ? "Other" : undefined);
  return groups;
}

/** Whether the project's pages carry the navigation: when it has two or more pages. */
export function hasNav(project: { dashboards: { size: number } }): boolean {
  return project.dashboards.size > 1;
}
