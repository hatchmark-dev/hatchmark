import {
  applyJson,
  diffJson,
  embedSegments,
  readSegments,
} from "@hatchmark/render/compiler/state-patch.js";
import { describe, expect, it } from "vitest";
import type { SegmentData } from "../../src/compiler/segment-build.js";

function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KEYS = ["a", "b", "c", "k", "d", "o", "__proto__", "constructor", "0", "1", ""];

function value(next: () => number, depth: number): unknown {
  const r = next();
  if (depth <= 0 || r < 0.35) {
    const p = next();
    if (p < 0.2) return null;
    if (p < 0.4) return next() < 0.5;
    if (p < 0.7) return Math.round(next() * 10) - 3;
    return KEYS[Math.floor(next() * KEYS.length)];
  }
  if (r < 0.65) return Array.from({ length: Math.floor(next() * 4) }, () => value(next, depth - 1));
  return Object.fromEntries(
    Array.from({ length: Math.floor(next() * 5) }, () => [
      KEYS[Math.floor(next() * KEYS.length)] as string,
      value(next, depth - 1),
    ]),
  );
}

function mutate(next: () => number, v: unknown, depth: number): unknown {
  if (next() < 0.3) return v;
  if (Array.isArray(v)) {
    const items = v.map((item) => mutate(next, item, depth - 1));
    if (next() < 0.15) items.push(value(next, depth));
    if (next() < 0.15) items.pop();
    return items;
  }
  if (typeof v === "object" && v !== null) {
    const entries = Object.entries(v).flatMap(([k, item]): [string, unknown][] =>
      next() < 0.1 ? [] : [[k, mutate(next, item, depth - 1)]],
    );
    if (next() < 0.2)
      entries.push([KEYS[Math.floor(next() * KEYS.length)] as string, value(next, depth)]);
    if (next() < 0.15) entries.reverse();
    return Object.fromEntries(entries);
  }
  return next() < 0.5 ? v : value(next, depth);
}

const text = (v: unknown) => JSON.stringify(v);

describe("JSON patches between filter states", () => {
  it("gives back every value byte for byte, key order included", () => {
    const next = random(2059);
    for (let i = 0; i < 5000; i++) {
      const ref = value(next, 5);
      const own = mutate(next, ref, 5);
      const patch = diffJson(ref, own);
      const back = applyJson(
        JSON.parse(text(ref)),
        patch === undefined ? undefined : JSON.parse(text(patch)),
      );
      expect(text(back), `case ${i}: ${text(ref)} -> ${text(own)}`).toBe(text(own));
    }
  });

  it("writes no patch for equal values and leaves out unchanged parts", () => {
    const shared = { id: "trend", series: Array.from({ length: 50 }, (_, i) => i) };
    const ref = { blocks: [shared, { id: "kpi", value: 1 }], name: "d" };
    const own = { blocks: [{ ...shared }, { id: "kpi", value: 2 }], name: "d" };
    expect(diffJson(ref, structuredClone(ref))).toBeUndefined();
    const patch = diffJson(ref, own);
    expect(text(patch)).not.toContain("series");
    const back = applyJson(ref, patch) as typeof own;
    expect(back.blocks[0]).toBe(shared);
    expect(back).toEqual(own);
  });

  it("treats a key holding undefined as absent, as the embedded JSON does", () => {
    const ref = { a: 1, b: undefined };
    const own = { a: 1, c: undefined };
    expect(diffJson(ref, own)).toBeUndefined();
    expect(text(applyJson({ a: 1 }, diffJson({ a: 1, b: 2 }, { a: 1, b: undefined })))).toBe(
      text({ a: 1 }),
    );
  });

  it("embeds the page's state whole and reads every state back as built", () => {
    const next = random(42);
    const block = (id: string, n: number) => ({
      id,
      type: "kpi",
      value: n,
      spark: Array.from({ length: 30 }, () => next()),
    });
    const data = {
      name: "d",
      blocks: [block("a", 1), block("b", 2), block("c", 3)],
      selectFilters: [{ id: "club", selected: [] as string[] }],
    };
    const states: SegmentData["states"] = {};
    for (const club of ["", "EU", "NATO", "EEA"]) {
      const own = structuredClone(data);
      if (club !== "") {
        own.blocks[0] = block("a", club.length);
        own.selectFilters[0] = { id: "club", selected: [club] };
      }
      states[JSON.stringify([club === "" ? [] : [club], ""])] = {
        selected: [],
        select: { club: club === "" ? [] : [club] },
        data: (club === "" ? data : own) as unknown as SegmentData["states"][string]["data"],
      };
    }
    const segments = { version: 1, states } as SegmentData;
    const embedded = embedSegments(segments, data);
    const whole = Object.entries(embedded.states).filter(([, s]) => !("from" in s));
    expect(whole.map(([key]) => key)).toEqual([JSON.stringify([[], ""])]);
    expect(text(embedded).length).toBeLessThan(text(segments).length * 0.6);
    const back = readSegments(JSON.parse(text(embedded)));
    expect(text(back)).toBe(text(segments));

    const broken = JSON.parse(text(embedded));
    const [missing, unreadable] = Object.keys(broken.states).filter(
      (key) => "from" in broken.states[key],
    );
    broken.states[missing as string].from = "nowhere";
    broken.states[unreadable as string].patch = { a: { 0: [1] } };
    const read = readSegments(broken) as SegmentData;
    expect(Object.keys(read.states)).toEqual(
      Object.keys(segments.states).filter((key) => key !== missing && key !== unreadable),
    );
    const inherited = readSegments(
      JSON.parse('{"states":{"bad":{"from":"__proto__","patch":{"k":{"selected":[["x"]]}}}}}'),
    ) as SegmentData;
    expect(Object.keys(inherited.states)).toEqual([]);
    for (const key of Object.keys(read.states))
      expect(text(read.states[key])).toBe(text(segments.states[key]));
  });

  it("writes a pick once per value when its blocks are the same under every combination", () => {
    const blocks = { "": [{ id: "trend", type: "kpi", value: 7 }] };
    const state = (club: string) => ({
      selected: [],
      select: { club: club === "" ? [] : [club] },
      data: { blocks: [] } as unknown as SegmentData["states"][string]["data"],
    });
    const headers = ["", "EU", "NATO"].map(
      (club) => [JSON.stringify([club === "" ? [] : [club], ""]), state(club)] as const,
    );
    const picks: NonNullable<SegmentData["picks"]> = {};
    for (const [header, own] of headers)
      for (const country of ["France", "Norway"])
        picks[JSON.stringify([header, "country", country])] = {
          selected: own.selected,
          select: { ...own.select, country: [country] },
          blocks:
            country === "Norway" && header.includes("EU")
              ? ({ "": [{ id: "trend", type: "kpi", value: 9 }] } as never)
              : (blocks as never),
        };
    const segments = { version: 1, states: Object.fromEntries(headers), picks } as SegmentData;
    const embedded = embedSegments(segments, headers[0]?.[1].data);
    const likes = Object.values(embedded.picks ?? {}).filter((p) => "like" in p);
    expect(likes).toHaveLength(3);
    expect(text(readSegments(JSON.parse(text(embedded))))).toBe(text(segments));

    const broken = JSON.parse(text(embedded));
    const [key] = Object.entries(broken.picks).find(([, p]) => "like" in (p as object)) ?? [];
    broken.picks[key as string].like = "nowhere";
    const read = readSegments(broken) as SegmentData;
    expect(Object.keys(read.picks ?? {})).toEqual(Object.keys(picks).filter((k) => k !== key));
  });
});
