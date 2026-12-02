import { DEFAULT_THEME } from "@hatchmark/render/index.js";
import { symbolDotLimit, symbolKeyLabel } from "@hatchmark/render/map.js";
import { describe, expect, it } from "vitest";

function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const roundUp2 = (t: number) => {
  const p = 10 ** (Math.floor(Math.log10(t)) - 1);
  let u = Math.ceil(t / p) * p;
  if (u - p >= t * (1 + 1e-15)) u -= p;
  if (u < t * (1 - 1e-15)) u += p;
  return Number(u.toPrecision(2));
};
const parse = (t: string, locale: string) => {
  let s = t
    .replace(/[$€\s\u00a0\u202f]/g, "")
    .replace(/\u2212/g, "-")
    .replace(/Tsd\./, "K")
    .replace(/Mio\./, "M")
    .replace(/Mrd\./, "B")
    .replace(/Bio\./, "T");
  s = locale === "de-DE" ? s.replace(/\./g, "").replace(/,/g, ".") : s.replace(/,/g, "");
  const m = /^(-?[\d.]+(?:E[-+]?\d+)?)([KMBT]?)(%?)$/i.exec(s);
  if (!m) return Number.NaN;
  const mult = ({ "": 1, K: 1e3, M: 1e6, B: 1e9, T: 1e12 } as Record<string, number>)[
    (m[2] as string).toUpperCase()
  ] as number;
  return (Number(m[1]) * mult) / (m[3] ? 100 : 1);
};

const FULL = process.env.HM_SWEEP === "full";

describe("symbol dot cutoff and key label against an independent round-up (HM_SWEEP=full for more random peaks)", () => {
  it("labels parse to exactly the cutoff the marks use, for every format and locale", () => {
    const formats: Record<string, unknown>[] = [
      { type: "number" },
      { type: "currency", currency: "USD" },
      { type: "currency", currency: "EUR", compact: true },
      { type: "percent" },
    ];
    for (let d = 0; d <= 6; d++)
      formats.push(
        { type: "number", decimals: d },
        { type: "percent", decimals: d },
        { type: "currency", currency: "USD", decimals: d },
      );
    const bad: string[] = [];
    const rnd = seeded(91);
    for (let i = 0; i < (FULL ? 5000 : 500); i++) {
      const peak = 10 ** (rnd() * 600 - 300) * (1 + rnd() * 9);
      for (const w of [900, 300])
        for (const f of formats) {
          const step =
            f.type === "percent"
              ? 10 ** -((f.decimals as number | undefined) ?? 1) / 100
              : 10 ** -((f.decimals as number | undefined) ?? 2);
          const raw = peak * (2 / (w < 400 ? 16 : 26)) ** 2;
          let U: number;
          try {
            U = symbolDotLimit(peak, DEFAULT_THEME, w, f as never);
          } catch (e) {
            bad.push("throw limit " + peak + " " + e);
            continue;
          }
          const want = Math.max(Number(step.toPrecision(1)), roundUp2(raw));
          if (Math.abs(U - want) > 1e-12 * want)
            bad.push(JSON.stringify(f) + " peak=" + peak + " U=" + U + " want=" + want);
          if (U < raw) bad.push("U under raw " + U + " " + raw);
          for (const locale of ["en-US", "de-DE"]) {
            let label = "";
            try {
              label = symbolKeyLabel(U, f as never, locale);
            } catch (e) {
              bad.push("throw label " + U + " " + JSON.stringify(f) + " " + e);
              continue;
            }
            const p = parse(label, locale);
            if (!(Math.abs(p - U) <= 1e-9 * U))
              bad.push(
                JSON.stringify(f) + " " + locale + " U=" + U + " label=" + label + " parsed=" + p,
              );
          }
        }
    }
    expect(bad.length).toBe(0);
  }, 120_000);
});
