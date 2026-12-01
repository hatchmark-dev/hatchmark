"use client";
import "@hatchmark/elements";
import {
  type BlockPayload,
  blockUrl,
  type HatchmarkChart as ChartElement,
  type ChartState,
  type Filters,
  type Period,
  type PickDetail,
  type Picks,
  problemOf,
  type HatchmarkScope as ScopeElement,
} from "@hatchmark/elements";
import { chartShadowHtml, payloadShadowHtml } from "@hatchmark/elements/server";
import {
  type CSSProperties,
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

export type { BlockPayload, ChartState, Filters, Period, PickDetail, Picks };

type Theme = "auto" | "light" | "dark";

const useBeforePaint = typeof document === "undefined" ? useEffect : useLayoutEffect;

const Scope = createContext<{ endpoint?: string; picks?: Picks; theme?: Theme }>({});

export interface HatchmarkProviderProps {
  /** serve's API, such as https://bi.example.com/api/v1. */
  endpoint: string;
  theme?: Theme;
  /** The picks on screen. Passing them makes the provider controlled: a pick then only calls onPick. */
  picks?: Picks;
  onPick?: (detail: PickDetail) => void;
  children?: ReactNode;
  className?: string;
  style?: CSSProperties;
}

/** Charts inside share an endpoint and a theme, filter each other with picks and show one build. */
export function HatchmarkProvider({
  endpoint,
  theme = "auto",
  picks,
  onPick,
  children,
  className,
  style,
}: HatchmarkProviderProps) {
  const ref = useRef<ScopeElement>(null);
  const report = useRef(onPick);
  report.current = onPick;
  const picksKey = picks === undefined ? undefined : JSON.stringify(picks);
  useBeforePaint(() => {
    const scope = ref.current;
    if (scope && picksKey !== undefined) scope.picks = JSON.parse(picksKey) as Picks;
  }, [picksKey]);
  useEffect(() => {
    const scope = ref.current;
    if (!scope) return;
    const listener = (event: Event) => report.current?.((event as CustomEvent<PickDetail>).detail);
    scope.addEventListener("hatchmark-pick", listener);
    return () => scope.removeEventListener("hatchmark-pick", listener);
  }, []);
  return (
    <Scope.Provider value={{ endpoint, theme, ...(picks ? { picks } : {}) }}>
      <hatchmark-scope ref={ref} endpoint={endpoint} theme={theme} class={className} style={style}>
        {children}
      </hatchmark-scope>
    </Scope.Provider>
  );
}

export interface HatchmarkChartProps {
  /** "<dashboard>.<block id>". */
  block: string;
  period?: Period;
  filters?: Filters;
  /**
   * A payload fetched elsewhere, such as with fetchBlock on the server: the chart draws it and does
   * not fetch, and server rendering draws it before any script runs.
   */
  payload?: BlockPayload;
  /** serve's API, for a chart outside a HatchmarkProvider. */
  endpoint?: string;
  theme?: "light" | "dark";
  onState?: (state: ChartState) => void;
  className?: string;
  style?: CSSProperties;
}

const drawnOnServer = (payload: BlockPayload) =>
  payload.block.type !== "map" || payload.block.shape === "tiles";

/** One Hatchmark block, drawn at the width its container gives it. */
export function HatchmarkChart({
  block,
  period,
  filters,
  payload,
  endpoint,
  theme,
  onState,
  className,
  style,
}: HatchmarkChartProps) {
  const ref = useRef<ChartElement>(null);
  const report = useRef(onState);
  report.current = onState;
  const periodKey = period === undefined ? undefined : JSON.stringify(period);
  const filtersKey = JSON.stringify(filters ?? {});
  const supplied = useRef(false);
  useBeforePaint(() => {
    const chart = ref.current;
    if (!chart) return;
    chart.period = periodKey === undefined ? undefined : (JSON.parse(periodKey) as Period);
  }, [periodKey]);
  useBeforePaint(() => {
    const chart = ref.current;
    if (chart) chart.filters = JSON.parse(filtersKey) as Filters;
  }, [filtersKey]);
  useBeforePaint(() => {
    const chart = ref.current;
    if (!chart || (payload === undefined && !supplied.current)) return;
    supplied.current = payload !== undefined;
    chart.payload = payload;
  }, [payload]);
  useEffect(() => {
    const chart = ref.current;
    if (!chart) return;
    const listener = (event: Event) => report.current?.((event as CustomEvent<ChartState>).detail);
    chart.addEventListener("hatchmark-state", listener);
    return () => chart.removeEventListener("hatchmark-state", listener);
  }, []);
  const scope = useContext(Scope);
  const shown = theme ?? (scope.theme === "auto" ? undefined : scope.theme);
  const server =
    typeof document === "undefined" && payload !== undefined
      ? {
          ...(shown ? { "data-theme": shown } : {}),
          dangerouslySetInnerHTML: {
            __html: `<template shadowrootmode="open">${drawnOnServer(payload) ? chartShadowHtml(payload) : payloadShadowHtml(payload)}</template>`,
          },
        }
      : {};
  return (
    <hatchmark-chart
      ref={ref}
      block={block}
      endpoint={endpoint}
      theme={theme}
      class={className}
      style={style}
      suppressHydrationWarning
      {...server}
    />
  );
}

export interface BlockResult {
  payload: BlockPayload | undefined;
  status: ChartState["status"];
  error: ChartState["error"];
}

/** A block's payload for an app's own UI, such as its heading, as of date or freshness. */
export function useHatchmarkBlock(
  block: string,
  options: { period?: Period; filters?: Filters; endpoint?: string } = {},
): BlockResult {
  const scope = useContext(Scope);
  const endpoint = options.endpoint ?? scope.endpoint ?? "";
  const dashboard = block.slice(0, Math.max(0, block.indexOf(".")));
  const url = blockUrl(endpoint, block, {
    period: options.period,
    filters: options.filters,
    picks: scope.picks?.[dashboard],
  });
  const [result, setResult] = useState<BlockResult>({
    payload: undefined,
    status: "loading",
    error: undefined,
  });
  useEffect(() => {
    if (url === undefined) return;
    const request = new AbortController();
    setResult((before) => ({ ...before, status: "loading", error: undefined }));
    fetch(url, { credentials: "include", signal: request.signal })
      .then(async (response) => {
        const body: unknown = await response.json().catch(() => null);
        if (request.signal.aborted) return;
        setResult(
          response.ok
            ? { payload: body as BlockPayload, status: "ready", error: undefined }
            : { payload: undefined, status: "error", error: problemOf(body, response.status) },
        );
      })
      .catch((error: unknown) => {
        if (request.signal.aborted) return;
        setResult({
          payload: undefined,
          status: "error",
          error: { code: "network", message: String((error as Error).message ?? error) },
        });
      });
    return () => request.abort();
  }, [url]);
  return result;
}

type ElementProps<E> = {
  ref?: React.Ref<E>;
  class?: string | undefined;
  style?: CSSProperties | undefined;
  children?: ReactNode;
  suppressHydrationWarning?: boolean;
  dangerouslySetInnerHTML?: { __html: string };
};

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "hatchmark-scope": ElementProps<ScopeElement> & { endpoint: string; theme: Theme };
      "hatchmark-chart": ElementProps<ChartElement> & {
        block: string;
        endpoint?: string | undefined;
        theme?: "light" | "dark" | undefined;
      };
    }
  }
}
