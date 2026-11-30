import { describe, expect, test } from "vitest";
import eastCoast from "../../src/render/themes/east-coast.json" with { type: "json" };
import palettes from "../../src/render/themes/palettes.json" with { type: "json" };
import tokens from "../../src/render/themes/west-coast.json" with { type: "json" };

type Rgb = [number, number, number];
type Matrix = [Rgb, Rgb, Rgb];
type Mode = "light" | "dark";

const MACHADO: Record<string, Matrix> = {
  deutan: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
  protan: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  tritan: [
    [1.255528, -0.076749, -0.178779],
    [-0.078411, 0.930809, 0.147602],
    [0.004733, 0.691367, 0.3039],
  ],
};

const linear = (hex: string): Rgb => {
  const channel = (i: number) => {
    const v = Number.parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return [channel(0), channel(1), channel(2)];
};

const apply = (m: Matrix, [r, g, b]: Rgb): Rgb =>
  m.map(([x, y, z]) => x * r + y * g + z * b) as Rgb;

const luminance = (hex: string) =>
  apply(
    [
      [0.2126, 0.7152, 0.0722],
      [0, 0, 0],
      [0, 0, 0],
    ],
    linear(hex),
  )[0];

const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

const XYZ_D65: Matrix = [
  [0.4123907992659595, 0.357584339383878, 0.1804807884018343],
  [0.21263900587151036, 0.715168678767756, 0.07219231536073371],
  [0.01933081871559185, 0.11919477979462598, 0.9505321522496606],
];
const D65: Rgb = [0.3127 / 0.329, 1, (1 - 0.3127 - 0.329) / 0.329];

const lab = (rgb: Rgb): Rgb => {
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116);
  const [x, y, z] = apply(XYZ_D65, rgb).map((v, i) => f(v / (D65[i] as number))) as Rgb;
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
};

const ciede2000 = ([L1, a1, b1]: Rgb, [L2, a2, b2]: Rgb) => {
  const rad = Math.PI / 180;
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cm = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cm ** 7 / (Cm ** 7 + 25 ** 7)));
  const ap1 = a1 * (1 + G);
  const ap2 = a2 * (1 + G);
  const Cp1 = Math.hypot(ap1, b1);
  const Cp2 = Math.hypot(ap2, b2);
  const hue = (b: number, a: number) => {
    const h = Math.atan2(b, a) / rad;
    return h < 0 ? h + 360 : h;
  };
  const hp1 = Cp1 === 0 ? 0 : hue(b1, ap1);
  const hp2 = Cp2 === 0 ? 0 : hue(b2, ap2);
  const dL = L2 - L1;
  const dC = Cp2 - Cp1;
  let dh = 0;
  if (Cp1 * Cp2 !== 0) {
    dh = hp2 - hp1;
    if (dh > 180) dh -= 360;
    else if (dh < -180) dh += 360;
  }
  const dH = 2 * Math.sqrt(Cp1 * Cp2) * Math.sin((dh / 2) * rad);
  const Lm = (L1 + L2) / 2;
  const Cpm = (Cp1 + Cp2) / 2;
  let hm = hp1 + hp2;
  if (Cp1 * Cp2 !== 0) {
    if (Math.abs(hp1 - hp2) > 180) hm += hp1 + hp2 < 360 ? 360 : -360;
    hm /= 2;
  }
  const T =
    1 -
    0.17 * Math.cos((hm - 30) * rad) +
    0.24 * Math.cos(2 * hm * rad) +
    0.32 * Math.cos((3 * hm + 6) * rad) -
    0.2 * Math.cos((4 * hm - 63) * rad);
  const SL = 1 + (0.015 * (Lm - 50) ** 2) / Math.sqrt(20 + (Lm - 50) ** 2);
  const SC = 1 + 0.045 * Cpm;
  const SH = 1 + 0.015 * Cpm * T;
  const RT =
    -2 *
    Math.sqrt(Cpm ** 7 / (Cpm ** 7 + 25 ** 7)) *
    Math.sin(60 * Math.exp(-(((hm - 275) / 25) ** 2)) * rad);
  return Math.sqrt((dL / SL) ** 2 + (dC / SC) ** 2 + (dH / SH) ** 2 + RT * (dC / SC) * (dH / SH));
};

const oklab = ([r, g, b]: Rgb): Rgb => {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};
const oklchHue = (hex: string) => {
  const [, a, b] = oklab(linear(hex));
  return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
};

const simulate = (m: Matrix) => (rgb: Rgb) =>
  apply(m, rgb).map((v) => Math.min(1, Math.max(0, v))) as Rgb;

const SIMULATIONS: Record<string, (rgb: Rgb) => Rgb> = {
  normal: (rgb) => rgb,
  deutan: simulate(MACHADO.deutan as Matrix),
  protan: simulate(MACHADO.protan as Matrix),
  tritan: simulate(MACHADO.tritan as Matrix),
};

type Pairs = Record<string, { min: number; pair: string }>;

function closest(hexes: string[], pairs: [number, number][]): Pairs {
  return Object.fromEntries(
    Object.entries(SIMULATIONS).map(([name, simulate]) => {
      const labs = hexes.map((h) => lab(simulate(linear(h))));
      let best = { min: Number.POSITIVE_INFINITY, pair: "" };
      for (const [i, j] of pairs) {
        const d = ciede2000(labs[i] as Rgb, labs[j] as Rgb);
        if (d < best.min) best = { min: d, pair: `c${i + 1}/c${j + 1}` };
      }
      return [name, { min: Math.round(best.min * 10) / 10, pair: best.pair }];
    }),
  );
}

const within = (n: number): [number, number][] =>
  Array.from({ length: n }, (_, i) =>
    Array.from({ length: n - i - 1 }, (_, k) => [i, i + k + 1] as [number, number]),
  ).flat();
const adjacent = (n: number): [number, number][] =>
  Array.from({ length: n - 1 }, (_, i) => [i, i + 1] as [number, number]);

type Tokens = Omit<typeof tokens, "changelog" | "finalized">;
const defaultTokens = tokens;
const MODES = ["light", "dark"] as const;
const PALETTES = Object.values(palettes.palettes);

const withPalette = (p: (typeof PALETTES)[number]): Tokens => ({
  ...tokens,
  name: p.name,
  color: {
    light: { ...tokens.color.light, ...p.color.light },
    dark: { ...tokens.color.dark, ...p.color.dark },
  },
  data: {
    ...tokens.data,
    light: { ...tokens.data.light, ...p.data.light },
    dark: { ...tokens.data.dark, ...p.data.dark },
    categoricalNames: p.data.categoricalNames,
    categoricalFillNames: p.data.categoricalFillNames,
    groups: p.data.groups,
  },
  checks: {
    light: { ...tokens.checks.light, ...p.checks.light },
    dark: { ...tokens.checks.dark, ...p.checks.dark },
  },
});

const THEMES: [string, Tokens][] = [
  ["West Coast theme", tokens],
  ["East Coast theme", eastCoast],
  ...PALETTES.map((p): [string, Tokens] => [`${p.name} palette`, withPalette(p)]),
];
const CASES = THEMES.flatMap(([label, t]) => MODES.map((mode) => [label, mode, t] as const));

const BAR = { first3: 12, first6: 8, all8: 8, adjacent: 8 } as const;

const SETS = [
  ["categorical", "seriesContrastVsCard", "categoricalCVD"],
  ["categoricalFill", "seriesFillContrastVsCard", "categoricalFillCVD"],
] as const;

describe.each(CASES)("%s tokens, %s", (_, mode: Mode, tokens) => {
  const card = tokens.color[mode].card;
  const checks = tokens.checks[mode];

  describe.each(SETS)("%s", (set, contrastKey, cvdKey) => {
    const hexes = tokens.data[mode][set];

    test("has eight slots, one name each", () => {
      expect(hexes).toHaveLength(8);
      const names =
        set === "categorical" ? tokens.data.categoricalNames : tokens.data.categoricalFillNames;
      expect(names).toHaveLength(8);
    });

    test("every slot is at least 3:1 against the card, as recorded", () => {
      const measured = Object.fromEntries(
        hexes.map((h, i) => [`c${i + 1}`, Math.round(contrast(h, card) * 100) / 100]),
      );
      expect(measured).toEqual(checks[contrastKey]);
      for (const value of Object.values(measured)) expect(value).toBeGreaterThanOrEqual(3);
    });

    test("every slot is at least 3:1 against the page (light) and cardAlt (dark)", () => {
      const surface = tokens.color[mode][mode === "light" ? "page" : "cardAlt"];
      for (const [i, h] of hexes.entries())
        expect(contrast(h, surface), `c${i + 1}`).toBeGreaterThanOrEqual(3);
    });

    test("pairs stay apart under every colour-vision simulation, as recorded", () => {
      const measured = {
        first3: closest(hexes, within(3)),
        first6: closest(hexes, within(6)),
        all8: closest(hexes, within(8)),
        adjacent: closest(hexes, adjacent(8)),
      };
      expect(measured).toEqual(checks[cvdKey]);
      for (const [group, bar] of Object.entries(BAR))
        for (const { min } of Object.values(measured[group as keyof typeof measured]))
          expect(min, group).toBeGreaterThanOrEqual(bar);
    });
  });
});

type Family = (typeof tokens.data.groups.families)[number];
type Part = "stroke" | "fill";
const GROUP_BARS = { within: 10, across: 8, ungrouped: 8, context: 8 } as const;

function closestLabelled(
  hexes: { hex: string; label: string }[],
  pairs: [number, number][],
): Pairs {
  return Object.fromEntries(
    Object.entries(SIMULATIONS).map(([name, simulate]) => {
      const labs = hexes.map((h) => lab(simulate(linear(h.hex))));
      let best = { min: Number.POSITIVE_INFINITY, pair: "" };
      for (const [i, j] of pairs) {
        const d = ciede2000(labs[i] as Rgb, labs[j] as Rgb);
        if (d < best.min) best = { min: d, pair: `${hexes[i]?.label}/${hexes[j]?.label}` };
      }
      return [name, { min: Math.round(best.min * 10) / 10, pair: best.pair }];
    }),
  );
}

const cross = (a: number, b: number): [number, number][] =>
  Array.from({ length: a }, (_, i) =>
    Array.from({ length: b }, (_, j) => [i, a + j] as [number, number]),
  ).flat();

describe.each(CASES)("%s group tokens, %s", (_, mode: Mode, tokens) => {
  const { families, steps } = tokens.data.groups;
  const checks = tokens.checks[mode];
  const surfaces = (mode === "light" ? ["card", "page"] : ["card", "cardAlt"]) as (
    | "card"
    | "page"
    | "cardAlt"
  )[];
  const labelled = (f: Family, part: Part) =>
    f[mode][part].map((hex, i) => ({ hex, label: `${f.id}${i + 1}` }));

  test("every family has the same number of steps and its own slots", () => {
    for (const f of families) {
      for (const part of ["stroke", "fill"] as const) expect(f[mode][part]).toHaveLength(steps);
    }
    expect(new Set(families.flatMap((f) => f.slots)).size).toBe(
      families.flatMap((f) => f.slots).length,
    );
  });

  test("each lead's distance from its family's base slot is as recorded", () => {
    const measured = Object.fromEntries(
      (["stroke", "fill"] as const).map((part) => [
        part,
        Object.fromEntries(
          families.map((f) => {
            const base = tokens.data[mode][part === "stroke" ? "categorical" : "categoricalFill"][
              (f.slots[0] as number) - 1
            ] as string;
            const lead = f[mode][part][0] as string;
            return [
              f.id,
              {
                base,
                lead,
                ...Object.fromEntries(
                  Object.entries(SIMULATIONS).map(([name, simulate]) => [
                    name,
                    Math.round(
                      ciede2000(lab(simulate(linear(base))), lab(simulate(linear(lead)))) * 10,
                    ) / 10,
                  ]),
                ),
              },
            ];
          }),
        ),
      ]),
    );
    expect(measured).toEqual(checks.groupCVD.leadVsBase);
  });

  test("every step is at least 3:1 against the surfaces, as recorded", () => {
    const measured = Object.fromEntries(
      surfaces.map((s) => [
        s,
        Object.fromEntries(
          families.map((f) => [
            f.id,
            Object.fromEntries(
              (["stroke", "fill"] as const).map((part) => [
                part,
                f[mode][part].map(
                  (h) => Math.round(contrast(h, tokens.color[mode][s]) * 100) / 100,
                ),
              ]),
            ),
          ]),
        ),
      ]),
    );
    expect(measured).toEqual(checks.groupContrastVsCard);
    for (const v of Object.values(measured).flatMap((s) =>
      Object.values(s).flatMap((f) => Object.values(f).flat()),
    ))
      expect(v).toBeGreaterThanOrEqual(3);
  });

  test("steps stay apart within a family, across families, from ungrouped slots and from context, as recorded", () => {
    const parts = ["stroke", "fill"] as const;
    const slotHexes = (part: Part) =>
      tokens.data[mode][part === "stroke" ? "categorical" : "categoricalFill"];
    const measured = {
      bars: checks.groupCVD.bars,
      leadVsBase: checks.groupCVD.leadVsBase,
      withinFamily: Object.fromEntries(
        parts.map((part) => [
          part,
          Object.fromEntries(
            families.map((f) => [
              f.id,
              {
                adjacent: closestLabelled(labelled(f, part), adjacent(steps)),
                all: closestLabelled(labelled(f, part), within(steps)),
              },
            ]),
          ),
        ]),
      ),
      acrossFamilies: Object.fromEntries(
        parts.map((part) => {
          const all = families.flatMap((f) => labelled(f, part));
          const pairs = within(all.length).filter(
            ([i, j]) => Math.floor(i / steps) !== Math.floor(j / steps),
          );
          return [part, closestLabelled(all, pairs)];
        }),
      ),
      vsUngrouped: Object.fromEntries(
        parts.map((part) => [
          part,
          Object.fromEntries(
            families.map((f) => {
              const others = slotHexes(part)
                .map((hex, i) => ({ hex, label: `c${i + 1}` }))
                .filter((_, i) => !f.slots.includes(i + 1));
              return [
                f.id,
                closestLabelled([...labelled(f, part), ...others], cross(steps, others.length)),
              ];
            }),
          ),
        ]),
      ),
      vsContext: Object.fromEntries(
        parts.map((part) => [
          part,
          Object.fromEntries(
            families.map((f) => [
              f.id,
              closestLabelled(
                [...labelled(f, part), { hex: tokens.color[mode].context, label: "context" }],
                cross(steps, 1),
              ),
            ]),
          ),
        ]),
      ),
    };
    expect(measured).toEqual(checks.groupCVD);
    const mins = (o: unknown): number[] =>
      typeof o === "object" && o !== null
        ? "min" in o
          ? [(o as { min: number }).min]
          : Object.values(o).flatMap(mins)
        : [];
    for (const v of mins(measured.withinFamily))
      expect(v).toBeGreaterThanOrEqual(GROUP_BARS.within);
    for (const v of mins(measured.acrossFamilies))
      expect(v).toBeGreaterThanOrEqual(GROUP_BARS.across);
    for (const v of mins(measured.vsUngrouped))
      expect(v).toBeGreaterThanOrEqual(GROUP_BARS.ungrouped);
    for (const v of mins(measured.vsContext)) expect(v).toBeGreaterThanOrEqual(GROUP_BARS.context);
  });
});

const MAP_FLOOR = { adjacent: 8, lowestVsLand: 10, lowestVsNoData: 10, topVsCard: 3 } as const;

const hex = (rgb: Rgb) =>
  `#${rgb
    .map((v) => {
      const s = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
      return Math.round(Math.min(1, Math.max(0, s)) * 255)
        .toString(16)
        .padStart(2, "0");
    })
    .join("")}`;

const noDataMean = (mode: Mode) => {
  const { spacing, strokeWidth, opacity } = tokens.map.noData[mode];
  const line = (strokeWidth * Math.SQRT2) / spacing;
  const alpha = (2 * line - line * line) * opacity;
  const land = linear(tokens.color[mode].land);
  const ink = linear(tokens.color[mode][tokens.map.noData[mode].line as "textSubtle"]);
  return hex(land.map((v, i) => v * (1 - alpha) + (ink[i] as number) * alpha) as Rgb);
};

const floorOf = (pairs: Pairs) => Math.min(...Object.values(pairs).map((p) => p.min));

describe.each(
  CASES.map(([label, mode, t]) => [
    label === "West Coast theme" ? "Map class" : `${label} map class`,
    mode,
    t,
  ]) as [string, Mode, Tokens][],
)("%s tokens, %s", (_, mode: Mode, tokens) => {
  const { card, land } = tokens.color[mode];
  const sequential = Object.entries(tokens.data[mode].sequentialClasses);
  const diverging = Object.entries(tokens.data[mode].divergingClasses);

  test("offers 3 to 7 sequential and 4 to 7 diverging classes", () => {
    expect(sequential.map(([n, h]) => [n, h.length])).toEqual(
      [3, 4, 5, 6, 7].map((n) => [String(n), n]),
    );
    expect(diverging.map(([n, h]) => [n, h.length])).toEqual(
      [4, 5, 6, 7].map((n) => [String(n), n]),
    );
  });

  test.each(sequential)(
    "%s sequential classes: each class darkens (light) or lightens (dark), and the top is 3:1 on cardAlt or the page",
    (n, hexes) => {
      const lightness = hexes.map((h) => oklab(linear(h))[0]);
      for (let i = 1; i < lightness.length; i++)
        expect(
          mode === "light"
            ? (lightness[i] as number) < (lightness[i - 1] as number)
            : (lightness[i] as number) > (lightness[i - 1] as number),
          `${n} classes, class ${i + 1}`,
        ).toBe(true);
      const surface = tokens.color[mode][mode === "light" ? "page" : "cardAlt"];
      expect(contrast(hexes.at(-1) as string, surface)).toBeGreaterThanOrEqual(MAP_FLOOR.topVsCard);
    },
  );

  test("the 7-step sequential ramp the classes are sampled from darkens (light) or lightens (dark), with steps at least as far apart as Bluebell's and the top 3:1 on the card and page or cardAlt", () => {
    const ramp = tokens.data[mode].sequential;
    expect(ramp).toHaveLength(7);
    const lightness = ramp.map((h) => oklab(linear(h))[0] as number);
    for (let i = 1; i < lightness.length; i++)
      expect(
        mode === "light"
          ? (lightness[i] as number) < (lightness[i - 1] as number)
          : (lightness[i] as number) > (lightness[i - 1] as number),
        `step ${i + 1}`,
      ).toBe(true);
    expect(floorOf(closest(ramp, adjacent(7)))).toBeGreaterThanOrEqual(
      floorOf(closest(defaultTokens.data[mode].sequential, adjacent(7))),
    );
    const top = ramp.at(-1) as string;
    expect(contrast(top, card)).toBeGreaterThanOrEqual(MAP_FLOOR.topVsCard);
    expect(
      contrast(top, tokens.color[mode][mode === "light" ? "page" : "cardAlt"]),
    ).toBeGreaterThanOrEqual(MAP_FLOOR.topVsCard);
  });

  test("7 sequential classes stay at least as far apart as Bluebell's", () => {
    const floor = floorOf(closest(defaultTokens.data[mode].sequentialClasses["7"], adjacent(7)));
    expect(
      floorOf(closest(tokens.data[mode].sequentialClasses["7"], adjacent(7))),
    ).toBeGreaterThanOrEqual(floor);
  });

  test.each([...sequential, ...diverging])(
    "%s classes: adjacent classes stay apart under every simulation",
    (n, hexes) => {
      expect(floorOf(closest(hexes, adjacent(hexes.length))), n).toBeGreaterThanOrEqual(
        MAP_FLOOR.adjacent,
      );
    },
  );

  test.each(sequential)(
    "%s sequential classes: the lowest stands off land and no-data",
    (_, hexes) => {
      const lowest = hexes[0] as string;
      expect(floorOf(closest([lowest, land], [[0, 1]]))).toBeGreaterThanOrEqual(
        MAP_FLOOR.lowestVsLand,
      );
      expect(floorOf(closest([lowest, noDataMean(mode)], [[0, 1]]))).toBeGreaterThanOrEqual(
        MAP_FLOOR.lowestVsNoData,
      );
    },
  );

  test.each(sequential)(
    "%s sequential classes: the top is at least 3:1 on the card",
    (_, hexes) => {
      expect(contrast(hexes.at(-1) as string, card)).toBeGreaterThanOrEqual(MAP_FLOOR.topVsCard);
    },
  );

  test("diverging classes put the neutral in the middle of odd counts", () => {
    for (const [n, hexes] of diverging)
      if (hexes.length % 2 === 1)
        expect(hexes[(hexes.length - 1) / 2], n).toBe(tokens.data[mode].divergingNeutral);
  });
});

const LEAD_BARS = {
  otherSlots: 15,
  otherSlotsSameHue: 20,
  sameHue: 30,
  semantic: 8,
  accentText: 4.5,
  accentOnCard: 3,
} as const;

describe.each(PALETTES.flatMap((p) => MODES.map((mode) => [p.name, mode, p] as const)))(
  "%s palette lead, %s",
  (_, mode: Mode, p) => {
    const stroke = p.data[mode].categorical;
    const fill = p.data[mode].categoricalFill;
    const lead = stroke[0] as string;
    const names = p.data.categoricalNames;

    test("the palette carries only accent, series, group and map tokens", () => {
      expect(Object.keys(p).sort()).toEqual(["checks", "color", "data", "id", "name"]);
      expect(palettes.palettes[p.id as keyof typeof palettes.palettes]).toBe(p);
      expect(Object.keys(p.color[mode]).sort()).toEqual(["accent", "accentContrast"]);
      expect(Object.keys(p.data).sort()).toEqual([
        "categoricalFillNames",
        "categoricalNames",
        "dark",
        "groups",
        "light",
      ]);
      expect(Object.keys(p.data[mode]).sort()).toEqual([
        "categorical",
        "categoricalFill",
        "sequential",
        "sequentialClasses",
      ]);
    });

    test("the lead is slot 1 of both sets and the accent", () => {
      expect(fill[0]).toBe(lead);
      expect(p.color[mode].accent).toBe(lead);
      expect(p.data.categoricalFillNames[0]).toBe(names[0]);
    });

    test("slots 2 to 8 are Bluebell colours, the same hue in light and dark", () => {
      const rest = names.slice(1);
      expect(new Set(rest).size).toBe(7);
      expect(names[0]).not.toBeOneOf(tokens.data.categoricalNames);
      rest.forEach((name, i) => {
        const k = tokens.data.categoricalNames.indexOf(name);
        expect(k, name).toBeGreaterThanOrEqual(0);
        expect(stroke[i + 1], name).toBe(tokens.data[mode].categorical[k]);
        expect(fill[i + 1], name).toBe(tokens.data[mode].categoricalFill[k]);
        expect(p.data.categoricalFillNames[i + 1], name).toBe(tokens.data.categoricalFillNames[k]);
      });
    });

    test("the lead stays off every other slot's hue family", () => {
      for (const [i, hex] of stroke.slice(1).entries()) {
        const turn = Math.abs(((oklchHue(lead) - oklchHue(hex) + 540) % 360) - 180);
        const bar = turn < LEAD_BARS.sameHue ? LEAD_BARS.otherSlotsSameHue : LEAD_BARS.otherSlots;
        expect(ciede2000(lab(linear(lead)), lab(linear(hex))), names[i + 1]).toBeGreaterThanOrEqual(
          bar,
        );
      }
    });

    test("the lead does not read as good, bad, context, no-data or text under any simulation", () => {
      const colors = tokens.color[mode];
      const others = {
        good: colors.good,
        bad: colors.bad,
        context: colors.context,
        noData: noDataMean(mode),
        text: colors.text,
        textMuted: colors.textMuted,
      };
      for (const [key, hex] of Object.entries(others))
        expect(floorOf(closest([lead, hex], [[0, 1]])), key).toBeGreaterThanOrEqual(
          LEAD_BARS.semantic,
        );
    });

    test("the accent holds its text and stands off the card", () => {
      const { accent, accentContrast } = p.color[mode];
      expect(contrast(accentContrast, accent)).toBeGreaterThanOrEqual(LEAD_BARS.accentText);
      expect(contrast(accent, tokens.color[mode].card)).toBeGreaterThanOrEqual(
        LEAD_BARS.accentOnCard,
      );
    });
  },
);
