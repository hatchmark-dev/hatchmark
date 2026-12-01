/** A preset key, "first..last" with inclusive days, or the same days as an object. */
export type Period = string | { start: string; end: string };

/** Filter values by the page URL's filter ids. */
export type Filters = Record<string, string | readonly string[] | undefined>;

export interface BlockQuery {
  period?: Period | undefined;
  filters?: Filters | undefined;
  /** The pick applied, by its filter id. */
  picks?: Record<string, string> | undefined;
}

/** The API address of one block, "<dashboard>.<block id>", in a filter state; undefined for a malformed block. */
export function blockUrl(
  endpoint: string,
  block: string,
  query: BlockQuery = {},
): string | undefined {
  const dot = block.indexOf(".");
  if (!endpoint || dot < 1 || dot === block.length - 1) return undefined;
  const params = new URLSearchParams();
  const { period, filters = {}, picks = {} } = query;
  if (typeof period === "string") params.set("period", period);
  else if (period !== undefined) params.set("period", `${period.start}..${period.end}`);
  for (const [id, value] of Object.entries(filters)) {
    if (value === undefined) continue;
    for (const one of typeof value === "string" ? [value] : value) params.append(id, one);
  }
  for (const [id, key] of Object.entries(picks)) params.set(id, key);
  const search = params.toString();
  const path = `dashboards/${encodeURIComponent(block.slice(0, dot))}/blocks/${encodeURIComponent(block.slice(dot + 1))}`;
  return `${endpoint.replace(/\/+$/, "")}/${path}${search ? `?${search}` : ""}`;
}

/** The first diagnostic of a failed API answer, or the HTTP status when it carries none. */
export function problemOf(body: unknown, status: number): { code: string; message: string } {
  const first = (body as { diagnostics?: { code?: string; message?: string }[] } | null)
    ?.diagnostics?.[0];
  return {
    code: first?.code ?? `HTTP ${status}`,
    message: first?.message ?? "the server did not return a block",
  };
}
