import {
  DOT_FOCUS_MIN,
  focusFrame,
  focusGeography,
  mainBodyBox,
  projectWorld,
  remoteRegions,
} from "@hatchmark/render/geo/focus.js";
import { WORLD_COUNTRIES } from "@hatchmark/render/geo/world-countries.js";
import { describe, expect, it } from "vitest";
import { focusPresets, mapFocus, resolveFocus } from "../../src/geo/focus-presets.js";

const region = (id: string) => {
  const found = WORLD_COUNTRIES.regions.find((g) => g.id === id);
  if (found === undefined) throw new Error(id);
  return found;
};
const ids = (name: string) => [...(focusPresets().get(name)?.ids ?? [])];

describe("focus presets", () => {
  it("lists the UN M49 regions that draw a country, plus eu27 and mena", () => {
    expect([...focusPresets().keys()]).toEqual([
      "africa",
      "americas",
      "asia",
      "australia-and-new-zealand",
      "caribbean",
      "central-america",
      "central-asia",
      "eastern-africa",
      "eastern-asia",
      "eastern-europe",
      "eu27",
      "europe",
      "latin-america-and-the-caribbean",
      "melanesia",
      "mena",
      "middle-africa",
      "northern-africa",
      "northern-america",
      "northern-europe",
      "oceania",
      "south-america",
      "south-eastern-asia",
      "southern-africa",
      "southern-asia",
      "southern-europe",
      "sub-saharan-africa",
      "western-africa",
      "western-asia",
      "western-europe",
    ]);
  });

  it("holds the published memberships", () => {
    expect(ids("eu27").filter((id) => id !== "CYN")).toHaveLength(27);
    expect(ids("eu27")).not.toContain("GBR");
    expect(ids("mena").filter((id) => id !== "SOL")).toHaveLength(22);
    expect(ids("mena")).not.toContain("ISR");
    expect(ids("south-eastern-asia")).toEqual([
      "BRN",
      "IDN",
      "KHM",
      "LAO",
      "MMR",
      "MYS",
      "PHL",
      "SGP",
      "THA",
      "TLS",
      "VNM",
    ]);
    expect(ids("europe")).toEqual(expect.arrayContaining(["RUS", "UKR", "KOS", "GBR", "NOR"]));
    expect(ids("europe")).not.toContain("TUR");
    expect(ids("western-asia")).toEqual(expect.arrayContaining(["TUR", "CYP", "CYN", "SAU"]));
    expect(ids("eastern-asia")).toContain("TWN");
    expect(ids("eastern-africa")).toEqual(expect.arrayContaining(["SOM", "SOL"]));
    expect(ids("latin-america-and-the-caribbean")).toEqual(
      expect.arrayContaining(["MEX", "BRA", "CUB", "PRI"]),
    );
    expect(ids("latin-america-and-the-caribbean")).not.toContain("USA");
  });

  it("puts every drawn country in exactly one continent", () => {
    const continents = ["africa", "americas", "asia", "europe", "oceania"].map(ids);
    for (const g of WORLD_COUNTRIES.regions) {
      expect([g.id, continents.filter((c) => c.includes(g.id)).length]).toEqual([g.id, 1]);
    }
  });
});

describe("resolveFocus", () => {
  it("matches preset names ignoring case and punctuation", () => {
    expect(resolveFocus("South-eastern Asia")).toEqual({
      focus: { name: "South-eastern Asia", ids: ids("south-eastern-asia") },
    });
    expect(resolveFocus("EU27")).toMatchObject({ focus: { name: "EU27" } });
    expect(resolveFocus("  Latin America & the Caribbean ")).toMatchObject({
      focus: { name: "Latin America and the Caribbean" },
    });
  });

  it("takes Northern Cyprus with Cyprus and Somaliland with Somalia in every kind of focus", () => {
    for (const name of focusPresets().keys()) {
      const preset = ids(name);
      if (preset.includes("CYP")) expect(preset, name).toContain("CYN");
      if (preset.includes("SOM")) expect(preset, name).toContain("SOL");
    }
    expect(resolveFocus(["Cyprus", "Somalia", "FRA"])).toEqual({
      focus: { ids: ["CYN", "CYP", "FRA", "SOL", "SOM"] },
    });
    expect(resolveFocus(["Northern Cyprus"])).toEqual({ focus: { ids: ["CYN"] } });
  });

  it("matches countries the way rows match regions", () => {
    expect(resolveFocus(["Saudi Arabia", "eg", "784", "Côte d'Ivoire"])).toEqual({
      focus: { ids: ["ARE", "CIV", "EGY", "SAU"] },
    });
  });

  it("reports unknown presets, unknown and ambiguous countries and repeats", () => {
    expect(resolveFocus("asia-pacific")).toEqual({
      problems: [{ kind: "preset", value: "asia-pacific", suggestions: ["asia"] }],
    });
    expect(resolveFocus(["France", "Narnia", "Congo", "FR"])).toEqual({
      problems: [
        { kind: "country", index: 1, value: "Narnia", candidates: [], suggestions: [] },
        {
          kind: "country",
          index: 2,
          value: "Congo",
          candidates: ["COD", "COG"],
          suggestions: [],
        },
        { kind: "repeated", index: 3, value: "FR", id: "FRA" },
      ],
    });
  });

  it("gives a map block no focus on us-states, on tiles, or with problems", () => {
    expect(mapFocus({ geo: "us-states", focus: "europe" })).toBeUndefined();
    expect(mapFocus({ geo: "world-countries", shape: "tiles", focus: "europe" })).toBeUndefined();
    expect(mapFocus({ geo: "world-countries", focus: ["Narnia"] })).toBeUndefined();
    expect(mapFocus({ geo: "world-countries", focus: ["FR"] })).toEqual({ ids: ["FRA"] });
  });
});

describe("focus framing", () => {
  it("projects degrees as the world map is drawn", () => {
    const [x, y] = projectWorld(2.35, 48.85);
    expect(x).toBeCloseTo(492.789, 2);
    expect(y).toBeCloseTo(78.708, 2);
  });

  it("fits a country's main body and leaves its far-flung parts out", () => {
    const [x0, y0] = mainBodyBox(region("USA"));
    expect(x0).toBeGreaterThan(projectWorld(-135, 50)[0]);
    expect(y0).toBeGreaterThan(projectWorld(-100, 52)[1]);
    const [fx0, , fx1] = mainBodyBox(region("FRA"));
    expect(fx0).toBeGreaterThan(projectWorld(-6, 46)[0] - 3);
    expect(fx1).toBeLessThan(projectWorld(10, 46)[0]);
    const [ix0, , ix1] = mainBodyBox(region("IDN"));
    expect(ix1 - ix0).toBeGreaterThan(projectWorld(140, -3)[0] - projectWorld(96, -3)[0] - 3);
  });

  it("frames Europe on the continent, not on Siberia", () => {
    const europe = resolveFocus("europe");
    if (!("focus" in europe)) throw new Error("europe");
    const [x, , width] = focusFrame(WORLD_COUNTRIES, europe.focus);
    expect(x + width).toBeLessThan(projectWorld(60, 55)[0]);
    expect(x).toBeLessThan(projectWorld(-22, 64)[0]);
  });

  it("keeps every frame within the aspects a card can hold", () => {
    for (const [, preset] of focusPresets()) {
      const [, , w, h] = focusFrame(WORLD_COUNTRIES, {
        ids: [...preset.ids],
        ...(preset.frame ? { frame: preset.frame } : {}),
      });
      expect(w / h).toBeGreaterThanOrEqual(0.74);
      expect(w / h).toBeLessThanOrEqual(2.41);
    }
  });

  it("keeps every drawn focus country's main body inside a preset's own frame, except Russia's declared cut", () => {
    for (const [name, preset] of focusPresets()) {
      if (preset.frame === undefined) continue;
      const [x, y, w, h] = focusFrame(WORLD_COUNTRIES, {
        ids: [...preset.ids],
        frame: preset.frame,
      });
      const remote = remoteRegions(WORLD_COUNTRIES, { ids: [...preset.ids], frame: preset.frame });
      for (const id of preset.ids) {
        const g = WORLD_COUNTRIES.regions.find((r) => r.id === id);
        if (g === undefined || id === "RUS" || g.dot || remote.has(id)) continue;
        const [bx0, by0, bx1, by1] = mainBodyBox(g);
        expect([name, id, bx0 >= x && by0 >= y && bx1 <= x + w && by1 <= y + h]).toEqual([
          name,
          id,
          true,
        ]);
      }
    }
  });

  it("leaves dots far from a focus's shapes out of its frame, and keeps them as regions", () => {
    const remote = (name: string) => {
      const p = focusPresets().get(name);
      if (p === undefined) throw new Error(name);
      return [
        ...remoteRegions(WORLD_COUNTRIES, {
          ids: [...p.ids],
          ...(p.frame ? { frame: p.frame } : {}),
        }),
      ];
    };
    expect(remote("latin-america-and-the-caribbean")).toEqual(["BVT"]);
    expect(remote("western-africa")).toEqual(["SHN"]);
    expect(remote("australia-and-new-zealand")).toEqual(["CCK", "HMD"]);
    expect(remote("oceania")).toContain("PYF");
    expect(remote("caribbean")).toEqual([]);
    expect(remote("europe")).toEqual(["SJM"]);
    expect(remoteRegions(WORLD_COUNTRIES, { ids: ["GBR", "TUR", "BRA", "SGP", "KOR"] }).size).toBe(
      0,
    );
    expect(remoteRegions(WORLD_COUNTRIES, { ids: ["SGP", "PYF"] }).size).toBe(0);
    const latam = focusPresets().get("latin-america-and-the-caribbean");
    if (latam === undefined) throw new Error("latam");
    const g = focusGeography(WORLD_COUNTRIES, { ids: [...latam.ids] });
    expect(g.regions.find((r) => r.id === "BVT")).toMatchObject({ dot: true, remote: true });
    const [x, , w] = focusFrame(WORLD_COUNTRIES, { ids: [...latam.ids] });
    expect(x + w).toBeLessThan(region("BVT").label[0]);
  });

  it("draws French Guiana and Svalbard as shapes of their own, with no ring left in France or Norway", () => {
    const vertices = (d: string) => {
      const out: [number, number][] = [];
      let at: [number, number] = [0, 0];
      let start = at;
      for (const [, cmd, args] of d.matchAll(/([MmLlZz])([^MmLlZz]*)/g)) {
        if (cmd === "z" || cmd === "Z") {
          at = start;
          continue;
        }
        const n = (args?.match(/-?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
        for (let i = 0; i + 1 < n.length; i += 2) {
          const relative = cmd === "m" || cmd === "l";
          at = [(n[i] ?? 0) + (relative ? at[0] : 0), (n[i + 1] ?? 0) + (relative ? at[1] : 0)];
          if (i === 0 && (cmd === "M" || cmd === "m")) start = at;
          out.push(at);
        }
      }
      return out;
    };
    for (const [id, parent, [west, south, east, north]] of [
      ["GUF", "FRA", [-55, 1, -51, 6.5]],
      ["SJM", "NOR", [5, 76, 35, 82]],
    ] as const) {
      const g = region(id);
      expect([id, g.dot, g.area > 10]).toEqual([id, undefined, true]);
      const corners = [
        projectWorld(west, south),
        projectWorld(west, north),
        projectWorld(east, south),
        projectWorld(east, north),
        projectWorld((west + east) / 2, north),
        projectWorld((west + east) / 2, south),
      ];
      const xs = corners.map(([x]) => x);
      const ys = corners.map(([, y]) => y);
      const inBox = ([x, y]: [number, number]) =>
        x >= Math.min(...xs) &&
        x <= Math.max(...xs) &&
        y >= Math.min(...ys) &&
        y <= Math.max(...ys);
      expect([id, vertices(g.d).every(inBox)]).toEqual([id, true]);
      expect([parent, vertices(region(parent).d).filter(inBox)]).toEqual([parent, []]);
    }
  });

  it("frames France and French Guiana together when a list names both", () => {
    const [x, y, w, h] = focusFrame(WORLD_COUNTRIES, { ids: ["FRA", "GUF"] });
    for (const id of ["FRA", "GUF"]) {
      const [bx0, by0, bx1, by1] = mainBodyBox(region(id));
      expect([id, bx0 >= x && by0 >= y && bx1 <= x + w && by1 <= y + h]).toEqual([id, true]);
    }
  });

  it("leaves out a shape with no ring inside a preset's frame, though its box spans it", () => {
    const europe = focusPresets().get("europe");
    if (europe?.frame === undefined) throw new Error("europe");
    const spread = {
      id: "ZZZ",
      name: "Spread",
      d: "M0 0l5 0 0 5z M900 400l5 0 0 5z",
      label: [1, 1] as [number, number],
      area: 25,
    };
    const world = { ...WORLD_COUNTRIES, regions: [...WORLD_COUNTRIES.regions, spread] };
    expect([...remoteRegions(world, { ids: ["ZZZ", "FRA"], frame: europe.frame })]).toEqual([
      "ZZZ",
    ]);
  });

  it("names Svalbard in europe as wholly outside the preset's frame, though it is a shape", () => {
    const europe = focusPresets().get("europe");
    if (europe === undefined) throw new Error("europe");
    const g = focusGeography(WORLD_COUNTRIES, {
      ids: [...europe.ids],
      ...(europe.frame ? { frame: europe.frame } : {}),
    });
    expect(g.regions.find((r) => r.id === "SJM")).toMatchObject({ remote: true });
    expect(g.regions.find((r) => r.id === "SJM")?.dot).toBeUndefined();
    expect(g.regions.filter((r) => r.remote).map((r) => r.id)).toEqual(["SJM"]);
  });

  it("frames a focus of dots alone wide enough to show their neighbourhood", () => {
    for (const ids of [["SGP"], ["MLT"], ["KIR"], ["SGP", "BHR"]]) {
      const [, , w, h] = focusFrame(WORLD_COUNTRIES, { ids });
      expect([ids, w >= DOT_FOCUS_MIN && h >= DOT_FOCUS_MIN]).toEqual([ids, true]);
    }
    const [, , w] = focusFrame(WORLD_COUNTRIES, { ids: ["LUX"] });
    expect(w).toBeLessThan(DOT_FOCUS_MIN);
  });

  it("anchors every focus country's label inside the frame, on its own land", () => {
    for (const [name, preset] of focusPresets()) {
      const g = focusGeography(WORLD_COUNTRIES, {
        ids: [...preset.ids],
        ...(preset.frame ? { frame: preset.frame } : {}),
      });
      for (const r of g.regions.filter((r) => !r.remote)) {
        const [lx, ly] = r.label;
        expect([name, r.id, lx >= 0 && lx <= g.width && ly >= 0 && ly <= g.height]).toEqual([
          name,
          r.id,
          true,
        ]);
      }
    }
    const europe = resolveFocus("europe");
    if (!("focus" in europe)) throw new Error("europe");
    const g = focusGeography(WORLD_COUNTRIES, europe.focus);
    const rus = g.regions.find((r) => r.id === "RUS");
    const world = region("RUS");
    expect(rus?.label).not.toEqual(world.label);
    const [x] = focusFrame(WORLD_COUNTRIES, europe.focus);
    expect((rus?.label[0] ?? 0) + x).toBeGreaterThan(projectWorld(30, 58)[0]);
  });

  it.each([
    ["europe", ["DZA", "GEO", "GRL", "MAR", "SYR", "TUN", "TUR"], []],
    ["eu27", ["MAR", "NOR", "RUS", "TUN", "UKR"], ["SYR"]],
    ["eastern-europe", ["FIN", "KAZ", "SWE", "TUR"], ["ARM", "CHE"]],
  ])("keeps the land around %s and leaves out slivers the frame cuts thin", (name, kept, left) => {
    const preset = resolveFocus(name);
    if (!("focus" in preset)) throw new Error(name);
    const g = focusGeography(WORLD_COUNTRIES, preset.focus);
    const numbers = (d: string) => (d.match(/-?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number).join(",");
    const context = (g.context ?? []).map(numbers);
    const drawn = (id: string) =>
      region(id)
        .d.split(/[Mm]/)
        .slice(1)
        .map((ring) =>
          numbers(ring.slice(ring.search(/l/i) + 1))
            .split(",")
            .slice(0, 12)
            .join(","),
        )
        .some((steps) => context.some((d) => d.includes(steps)));
    for (const id of kept) expect(drawn(id), id).toBe(true);
    for (const id of left) expect(drawn(id), id).toBe(false);
  });

  it("draws the focus countries as regions and the land around them as context", () => {
    const list = resolveFocus(["DEU", "FRA", "SGP"]);
    if (!("focus" in list)) throw new Error("list");
    const g = focusGeography(WORLD_COUNTRIES, list.focus);
    expect(g.regions.map((r) => [r.id, r.dot ?? false])).toEqual([
      ["DEU", false],
      ["FRA", false],
      ["SGP", true],
    ]);
    expect(g.context?.length).toBeGreaterThan(3);
    expect(g.context?.length).toBeLessThan(WORLD_COUNTRIES.regions.length - 50);
    const [x, y] = focusFrame(WORLD_COUNTRIES, list.focus);
    const sgp = region("SGP");
    expect(g.regions.find((r) => r.id === "SGP")?.label).toEqual([
      Math.round((sgp.label[0] - x) * 10) / 10,
      Math.round((sgp.label[1] - y) * 10) / 10,
    ]);
    const deu = region("DEU");
    const shifted = g.regions.find((r) => r.id === "DEU");
    expect(shifted?.label[0]).toBeCloseTo(deu.label[0] - x, 1);
    expect(shifted?.label[1]).toBeCloseTo(deu.label[1] - y, 1);
    const start = (d: string) =>
      d
        .match(/^M(-?[\d.]+) (-?[\d.]+)/)
        ?.slice(1)
        .map(Number) ?? [];
    const [sx, sy] = start(shifted?.d ?? "");
    const [ox, oy] = start(deu.d);
    expect(sx).toBeCloseTo((ox as number) - x, 1);
    expect(sy).toBeCloseTo((oy as number) - y, 1);
    expect(focusGeography(WORLD_COUNTRIES, list.focus)).toBe(g);
  });
});
