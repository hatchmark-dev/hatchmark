import {
  type BlockName,
  type BlockPayload,
  blockUrl,
  type FiltersOf,
  type PeriodOf,
  problemOf,
} from "@hatchmark/elements";

/** A block the API answered with an error, with its HM code. */
export class HatchmarkError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(`${code}: ${message}`);
    this.name = "HatchmarkError";
  }
}

export interface FetchBlockOptions<B extends BlockName = BlockName> {
  period?: PeriodOf<B>;
  filters?: FiltersOf<B>;
  /** The pick applied, by its filter id. */
  picks?: Record<string, string>;
  /** serve's API; defaults to the HATCHMARK_URL environment variable. */
  endpoint?: string;
  /** Extra request headers, such as what the operator's gateway asks for. */
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** Fetches a block's payload on the server, for HatchmarkChart's payload prop. */
export async function fetchBlock<B extends BlockName>(
  block: B,
  { endpoint, headers, signal, ...query }: FetchBlockOptions<B> = {},
): Promise<BlockPayload> {
  const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process
    ?.env;
  const base = endpoint ?? env?.HATCHMARK_URL;
  if (!base) throw new Error("fetchBlock needs an endpoint, or HATCHMARK_URL set to serve's API");
  const url = blockUrl(base, block, query);
  if (url === undefined) throw new Error(`${block} is not "<dashboard>.<block id>"`);
  const response = await fetch(url, {
    ...(headers ? { headers } : {}),
    ...(signal ? { signal } : {}),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const problem = problemOf(body, response.status);
    throw new HatchmarkError(problem.code, problem.message, response.status);
  }
  return body as BlockPayload;
}
