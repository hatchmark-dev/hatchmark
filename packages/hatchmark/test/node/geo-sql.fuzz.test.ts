import { describe, expect, it } from "vitest";
import { matchRegion, regionAliases, regionKeySql } from "../../src/geo/aliases.js";
import { GEOGRAPHIES } from "../../src/spec/units.js";
import { Oracle } from "./fixture.js";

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
const rand = seeded(7);
const pick = <X>(l: readonly X[]) => l[Math.floor(rand() * l.length)] as X;
const SP = [
  "",
  " ",
  "\t",
  "\n",
  "\r\n",
  "\v",
  "\f",
  "\u0085",
  "\u00a0",
  "\u1680",
  "\u2000",
  "\u200a",
  "\u200b",
  "\u2028",
  "\u2029",
  "\u202f",
  "\u205f",
  "\u3000",
  "\ufeff",
  "\u180e",
  "\u00ad",
  "\u0300",
  " \u3000 ",
  "\u3000\t",
];
const CORE = [
  "北海道",
  "東京都",
  "京都",
  "大阪府",
  "愛知県",
  "沖縄県",
  "13",
  "01",
  "1",
  "47",
  "１３",
  "-6",
  "(13)",
  "13.0",
  "13.5",
  "9.0",
  "0",
  "00",
  "",
  "महाराष्ट्र",
  "東京都　東京",
  "Tokyo",
  "IDF",
  "FR-J",
  "J",
  "A",
  "GP",
  "FR-GP",
  "FR-A",
  "E92000001",
  "TLI",
  "IN-OR",
  "MX-DIF",
  "Bayern",
  "Île-de-France",
];
const SWEEP = process.env.HM_SWEEP === "full";

describe("regionKeySql against matchRegion on values padded with any kind of space", () => {
  it("JS matchRegion and SQL key agree on padded values for every geography", async () => {
    const db = await Oracle.open();
    const out: string[] = [];
    let n = 0;
    for (const geo of GEOGRAPHIES) {
      const aliases = regionAliases(geo)
        .map(([k]) => k)
        .filter((k) => !/^[a-z0-9 ]*$/.test(k))
        .slice(0, 40);
      const vals: string[] = [];
      for (let i = 0; i < (SWEEP ? 600 : 200); i++)
        vals.push(pick(SP) + pick([...CORE, ...aliases]) + pick(SP));
      const lit = vals.map((v, i) => `(${i}, '${v.replaceAll("'", "''")}')`).join(", ");
      const rows = await db.rows(
        `SELECT i, ${regionKeySql(geo, "v")} AS id FROM (VALUES ${lit}) t(i, v) ORDER BY i`,
      );
      vals.forEach((v, i) => {
        n++;
        const m = matchRegion(geo, v);
        const js = m.kind === "matched" || m.kind === "not_drawn" ? m.id : null;
        const sql = (rows[i]?.id as string | null) ?? null;
        if (js !== sql) out.push(`${geo} ${JSON.stringify(v)} js ${js} sql ${sql}`);
      });
    }
    db.close();
    expect(n).toBeGreaterThan(0);
    expect([...new Set(out)]).toEqual([]);
  }, 300000);
});
