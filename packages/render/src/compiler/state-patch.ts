import type { SelectValue } from "../render/spec-types.js";

/**
 * A JSON value written as its changes from a reference value: [value] replaces it, a patch with
 * "a" changes items of an array of the same length by index, and any other patch changes an
 * object: "k" by key, "d" the keys it drops, and "o" its key order when that differs from the
 * reference's kept keys followed by its new ones. A missing patch keeps the reference.
 */
export type JsonPatch =
  | [unknown]
  | { a: Record<string, JsonPatch> }
  | { k?: Record<string, JsonPatch>; d?: string[]; o?: string[] };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const keysOf = (value: Record<string, unknown>) =>
  Object.keys(value).filter((key) => value[key] !== undefined);

const size = (value: unknown) => JSON.stringify(value).length;

/** The patch that turns ref into value, both JSON values; undefined when they are equal. */
export function diffJson(ref: unknown, value: unknown): JsonPatch | undefined {
  if (Array.isArray(value)) {
    if (!Array.isArray(ref) || ref.length !== value.length) return [value];
    const changed: Record<string, JsonPatch> = {};
    value.forEach((item, i) => {
      const own = diffJson(ref[i], item);
      if (own !== undefined) changed[i] = own;
    });
    if (Object.keys(changed).length === 0) return undefined;
    const patch = { a: changed };
    return size(patch) < size([value]) ? patch : [value];
  }
  if (isObject(value)) {
    if (!isObject(ref)) return [value];
    const own = keysOf(value);
    const before = keysOf(ref);
    const changed: Record<string, JsonPatch> = {};
    for (const key of own) {
      const patch =
        Object.hasOwn(ref, key) && ref[key] !== undefined
          ? diffJson(ref[key], value[key])
          : [value[key]];
      if (patch !== undefined)
        Object.defineProperty(changed, key, {
          value: patch,
          enumerable: true,
          writable: true,
          configurable: true,
        });
    }
    const dropped = before.filter((key) => !Object.hasOwn(value, key) || value[key] === undefined);
    const order = [
      ...before.filter((key) => !dropped.includes(key)),
      ...own.filter((key) => !before.includes(key)),
    ];
    const reordered = order.some((key, i) => key !== own[i]);
    if (Object.keys(changed).length === 0 && dropped.length === 0 && !reordered) return undefined;
    const patch = {
      ...(Object.keys(changed).length > 0 ? { k: changed } : {}),
      ...(dropped.length > 0 ? { d: dropped } : {}),
      ...(reordered ? { o: own } : {}),
    };
    return size(patch) < size([value]) ? patch : [value];
  }
  return ref === value ? undefined : [value];
}

/** The value a patch from diffJson describes, sharing every unchanged part with ref. */
export function applyJson(ref: unknown, patch: JsonPatch | undefined): unknown {
  if (patch === undefined) return ref;
  if (Array.isArray(patch)) return patch[0];
  if ("a" in patch) {
    const items = ref as unknown[];
    return items.map((item, i) => (Object.hasOwn(patch.a, i) ? applyJson(item, patch.a[i]) : item));
  }
  const before = ref as Record<string, unknown>;
  const changed = patch.k ?? {};
  const dropped = patch.d ?? [];
  const kept = keysOf(before).filter((key) => !dropped.includes(key));
  const order = patch.o ?? [...kept, ...Object.keys(changed).filter((key) => !kept.includes(key))];
  return Object.fromEntries(
    order.map((key) => [
      key,
      Object.hasOwn(changed, key) ? applyJson(before[key], changed[key]) : before[key],
    ]),
  );
}

/** A combination of a page's filters: the segments on and the values bound to each select. */
export interface Selection {
  selected: string[];
  select?: Record<string, SelectValue[]>;
}

/** A page's built filter states and picks (SegmentData), as far as embedding reads them. */
export interface BuiltSegments {
  states: Record<string, Selection & { data: unknown }>;
  picks?: Record<string, Selection>;
}

/**
 * A pick as a page embeds it: whole, or as another pick of the same value whose blocks it shares,
 * with its own combination's segments and select values.
 */
export type EmbeddedPick = Selection | { like: string };

/** A built state as a page embeds it: whole, or as its patch from another state written whole. */
export type EmbeddedState = BuiltSegments["states"][string] | { from: string; patch: JsonPatch };

/** BuiltSegments as a page embeds them; their other fields are kept as they are. */
export interface EmbeddedSegments {
  states: Record<string, EmbeddedState>;
  picks?: Record<string, EmbeddedPick>;
}

function likePick(states: Record<string, Selection>, key: string, like: Selection): Selection {
  const [header = "", id = ""] = JSON.parse(key) as string[];
  const state = Object.hasOwn(states, header) ? states[header] : undefined;
  return {
    ...like,
    selected: state?.selected ?? [],
    select: { ...(state?.select ?? {}), [id]: like.select?.[id] ?? [] },
  };
}

function embedPicks(
  states: Record<string, Selection>,
  picks: Record<string, Selection>,
): Record<string, EmbeddedPick> {
  const whole = new Map<string, string[]>();
  return Object.fromEntries(
    Object.entries(picks).map(([key, pick]): [string, EmbeddedPick] => {
      const [, id, option] = JSON.parse(key) as string[];
      const value = JSON.stringify([id, option]);
      const text = JSON.stringify(pick);
      const like = (whole.get(value) ?? []).find(
        (other) => JSON.stringify(likePick(states, key, picks[other] as Selection)) === text,
      );
      if (like !== undefined) return [key, { like }];
      whole.set(value, [...(whole.get(value) ?? []), key]);
      return [key, pick];
    }),
  );
}

/**
 * SegmentData as a page embeds it: the state that shows data (the page's own, else the first) is
 * written whole and every other state as its patch from that one, so a block no filter changes is
 * written once. readSegments gives back states equal to the built ones.
 */
export function embedSegments(segments: BuiltSegments, data?: unknown): EmbeddedSegments {
  const entries = Object.entries(segments.states);
  const shown = data === undefined ? undefined : JSON.stringify(data);
  const from =
    entries.find(([, state]) => state.data === data || JSON.stringify(state.data) === shown)?.[0] ??
    entries[0]?.[0];
  if (from === undefined) return segments;
  const base = segments.states[from];
  const states = Object.fromEntries(
    entries.map(([key, state]): [string, EmbeddedState] => {
      if (key === from) return [key, state];
      const patch = diffJson(base, state);
      return [key, patch === undefined ? { from, patch: { k: {} } } : { from, patch }];
    }),
  );
  for (const [key, state] of Object.entries(states)) {
    if (!("from" in state)) continue;
    const target = Object.hasOwn(states, state.from) ? states[state.from] : undefined;
    if (target === undefined || "from" in target)
      throw new Error(
        `filter state ${key} is written from ${state.from}, which the page doesn't hold whole`,
      );
  }
  const picks = segments.picks ? embedPicks(segments.states, segments.picks) : undefined;
  for (const [key, pick] of Object.entries(picks ?? {})) {
    if (!("like" in pick)) continue;
    const target = picks && Object.hasOwn(picks, pick.like) ? picks[pick.like] : undefined;
    if (target === undefined || "like" in target)
      throw new Error(
        `pick ${key} is written like ${pick.like}, which the page doesn't hold whole`,
      );
  }
  return { ...segments, ...(picks ? { picks } : {}), states };
}

/**
 * The SegmentData a page embeds (embedSegments), with every state whole; other values as they are.
 * A state whose patch can't be applied is left out, so the page treats it as not built.
 */
export function readSegments<T>(embedded: T): T {
  if (!isObject(embedded) || !isObject(embedded.states)) return embedded;
  const embeddedStates = embedded.states;
  const whole = (key: string) => {
    const state = Object.hasOwn(embeddedStates, key) ? embeddedStates[key] : undefined;
    return isObject(state) && !Object.hasOwn(state, "from") ? state : undefined;
  };
  const states = Object.fromEntries(
    Object.entries(embeddedStates).flatMap(([key, state]) => {
      if (!isObject(state) || !Object.hasOwn(state, "from")) return [[key, state]];
      const from = typeof state.from === "string" ? whole(state.from) : undefined;
      if (from === undefined) return [];
      try {
        return [[key, applyJson(from, state.patch as JsonPatch)]];
      } catch {
        return [];
      }
    }),
  ) as Record<string, Selection>;
  const picks = isObject(embedded.picks) ? embedded.picks : undefined;
  return {
    ...embedded,
    states,
    ...(picks
      ? {
          picks: Object.fromEntries(
            Object.entries(picks).flatMap(([key, pick]) => {
              if (!isObject(pick) || !Object.hasOwn(pick, "like")) return [[key, pick]];
              const like =
                typeof pick.like === "string" && Object.hasOwn(picks, pick.like)
                  ? picks[pick.like]
                  : undefined;
              if (!isObject(like) || Object.hasOwn(like, "like")) return [];
              return [[key, likePick(states, key, like as unknown as Selection)]];
            }),
          ),
        }
      : {}),
  } as T;
}
