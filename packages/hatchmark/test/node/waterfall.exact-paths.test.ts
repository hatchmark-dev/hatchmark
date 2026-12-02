import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, expect, it } from "vitest";
import {
  combinedState,
  customRangeDashboard,
  type DashboardData,
  type SegmentData,
  stateKey,
  type WaterfallData,
} from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import {
  buildProject,
  loadAt,
  metric,
  Oracle,
  removeProjects,
  run,
  writeProject,
} from "./fixture.js";

afterAll(removeProjects);

const VARIANTS: [string, string, string, string][] = [
  ["dec2_13", "DECIMAL(38,2)", "1234567890123.47", "-987654321098.13"],
  ["dec2_17", "DECIMAL(38,2)", "123456789012345.67", "-98765432109876.53"],
  ["dec6", "DECIMAL(38,6)", "123456789.123457", "-98765432.987653"],
  ["dec2_small", "DECIMAL(18,2)", "0.01", "-0.01"],
  ["double", "DOUBLE", "0.1", "-0.07"],
];

it("adds late-opening bridges exactly on DECIMAL and DOUBLE sources, in every path", async () => {
  const oracle = await Oracle.open();
  const out: unknown[] = [];
  for (const [kind, type, gain, loss] of VARIANTS) {
    const mk = (label: string, k: string) =>
      metric({
        label,
        type: "aggregate",
        table: "c",
        time: "day",
        aggregate: "sum",
        column: "amt",
        filters: [{ column: "kind", op: "eq", value: k }],
      });
    const blocks = [{ type: "waterfall", id: "bridge", metric: "bal", steps: ["gain", "loss"] }];
    const p = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "E",
        timezone: "UTC",
        sources: {
          c: { type: "parquet", path: "data/c.parquet" },
          s: { type: "parquet", path: "data/s.parquet" },
        },
      },
      "metrics/bal.yaml": metric({
        label: "Bal",
        type: "aggregate",
        table: "s",
        time: "day",
        aggregate: "sum",
        column: "bal",
        over_time: "last",
      }),
      "metrics/gain.yaml": mk("Gain", "g"),
      "metrics/loss.yaml": mk("Loss", "l"),
      "dashboards/late.yaml": {
        title: "L",
        period: {
          asOf: "2025-03-31",
          range: { start: "2024-12-01", end: "2025-04-01" },
          compare: "none",
        },
        blocks,
      },
      "dashboards/nonlate.yaml": {
        title: "N",
        period: {
          asOf: "2025-03-31",
          range: { start: "2025-02-01", end: "2025-04-01" },
          compare: "none",
        },
        blocks,
      },
      "dashboards/pick.yaml": {
        title: "P",
        period: { asOf: "2025-03-31", range: "year_to_date", compare: "none" },
        filters: [
          {
            type: "period",
            id: "period",
            options: ["year_to_date", "month_to_date"],
            default: "year_to_date",
          },
          { type: "select", id: "region", column: "region", multiple: true },
        ],
        blocks,
      },
    });
    await mkdir(path.join(p.root, "data"), { recursive: true });
    await oracle.run(
      "CREATE OR REPLACE TABLE cc AS SELECT * FROM (SELECT DATE '2025-01-05' + CAST(i / 6 AS INTEGER) + CASE WHEN i % 3 = 1 THEN 15 ELSE 0 END AS day, ['A','B','C'][1 + i % 3] AS region, CASE WHEN i % 5 = 4 THEN 'l' ELSE 'g' END AS kind, CASE WHEN i % 5 = 4 THEN CAST('" +
        loss +
        "' AS " +
        type +
        ") ELSE CAST('" +
        gain +
        "' AS " +
        type +
        ") * (1 + i % 4) END AS amt FROM range(0, 480) t(i)) WHERE day < DATE '2025-04-01'",
    );
    await oracle.run(
      "CREATE OR REPLACE TABLE ss AS SELECT d.day, r.region, (SELECT sum(amt) FROM cc WHERE cc.day <= d.day AND cc.region = r.region) AS bal FROM (SELECT DISTINCT day FROM cc) d, (SELECT DISTINCT region FROM cc) r WHERE EXISTS (SELECT 1 FROM cc WHERE cc.region = r.region AND cc.day <= d.day)",
    );
    await oracle.run(`COPY cc TO '${path.join(p.root, "data/c.parquet")}' (FORMAT parquet)`);
    await oracle.run(`COPY ss TO '${path.join(p.root, "data/s.parquet")}' (FORMAT parquet)`);
    p.project = (await loadAt(p.root)).project;
    const sql = async (lo: string, hi: string, where: string) => {
      const before = (
        await oracle.rows(`SELECT count(*) n FROM ss WHERE ${where} AND day < DATE '${lo}'`)
      )[0]?.n as number;
      const prevDay = (
        await oracle.rows(`SELECT strftime(max(day),'%Y-%m-%d') d FROM ss WHERE day < DATE '${lo}'`)
      )[0]?.d as string | null;
      const f =
        before > 0
          ? null
          : ((
              await oracle.rows(
                "SELECT strftime(min(day),'%Y-%m-%d') d FROM ss WHERE " +
                  where +
                  " AND day >= DATE '" +
                  lo +
                  "' AND day < DATE '" +
                  hi +
                  "'",
              )
            )[0]?.d as string);
      const last = (
        await oracle.rows(
          "SELECT strftime(max(day),'%Y-%m-%d') d FROM ss WHERE day >= DATE '" +
            lo +
            "' AND day < DATE '" +
            hi +
            "'",
        )
      )[0]?.d as string;
      const at = async (d: string | null) =>
        d === null
          ? null
          : ((
              await oracle.rows(
                "SELECT CAST(coalesce(sum(bal), 0) AS VARCHAR) v FROM ss WHERE " +
                  where +
                  " AND day = DATE '" +
                  d +
                  "'",
              )
            )[0]?.v as string);
      const from = f ?? lo;
      const op = f === null ? ">=" : ">";
      const st = async (k: string) =>
        (
          await oracle.rows(
            `SELECT CAST(coalesce(${type === "DOUBLE" ? "fsum" : "sum"}(amt), 0) AS VARCHAR) v FROM cc WHERE ` +
              where +
              " AND kind = '" +
              k +
              "' AND day " +
              op +
              " DATE '" +
              from +
              "' AND day < DATE '" +
              hi +
              "'",
          )
        )[0]?.v as string;
      return {
        f,
        opening: await at(f ?? prevDay),
        closing: await at(last),
        steps: [await st("g"), await st("l")],
      };
    };
    const eq = (v: number | null | undefined, s: string | null) => {
      if (s === null) return v === null || v === undefined;
      if (v === null || v === undefined) return false;
      return type === "DOUBLE"
        ? Math.abs(v - Number(s)) <= 1e-12 * Math.max(1, Math.abs(Number(s)))
        : v === Number(s);
    };
    const check = (
      label: string,
      d: DashboardData | undefined,
      e: Awaited<ReturnType<typeof sql>>,
    ) => {
      const b = d?.blocks.find((x) => x.id === "bridge") as WaterfallData;
      const bad: string[] = [];
      if (!eq(b.opening, e.opening)) bad.push(`opening ${b.opening} vs ${e.opening}`);
      if (!eq(b.closing, e.closing)) bad.push(`closing ${b.closing} vs ${e.closing}`);
      b.steps.forEach((s, i) => {
        if (!eq(s.value, e.steps[i] ?? null)) bad.push(`step${i} ${s.value} vs ${e.steps[i]}`);
      });
      if (b.unexplained !== undefined) bad.push(`UNEXPLAINED ${b.unexplained}`);
      out.push({ kind, label, window: b.window, f: e.f, bad });
    };
    for (const k of ["late", "nonlate"]) {
      const o = await run(p.root, p.project, k);
      const [lo, hi] = k === "late" ? ["2024-12-01", "2025-04-01"] : ["2025-02-01", "2025-04-01"];
      check(`build/${k}`, o.data, await sql(lo as string, hi as string, "TRUE"));
      if (o.diagnostics.some((x) => x.code === "HM4092"))
        out.push({ kind, label: `build/${k}`, hm4092: true });
    }
    const pr = await run(p.root, p.project, "pick");
    const base = pr.data as DashboardData;
    if (base === undefined) {
      out.push({
        kind,
        pickErrors: pr.diagnostics
          .filter((x) => x.severity === "error")
          .map((x) => `${x.code} ${x.message}`),
        loadDiags: p.diagnostics.map((x) => `${x.code} ${x.message}`),
      });
      continue;
    }
    const ex = await createDuckDbExecutor({ root: p.root, config: p.project.config.spec as never });
    const pd = (await runPeriodData(p.project, "pick", ex, base)).data;
    await ex.close();
    if (pd?.custom === undefined) throw new Error("no custom range data");
    check("build/ytd-all", base, await sql("2025-01-01", "2025-04-01", "TRUE"));
    for (const r of [
      { start: pd.custom.span.start, end: "2025-03-15" },
      { start: "2025-02-03", end: "2025-03-15" },
    ]) {
      const cd = customRangeDashboard(pd.custom, pd.filter, r);
      check(`custom/${r.start}`, cd, await sql(r.start, r.end, "TRUE"));
    }
    const built = await buildProject(p.root);
    if (built.code !== 0) {
      out.push({ kind, buildFailed: JSON.stringify(built.report).slice(0, 500) });
      continue;
    }
    const html = await readFile(path.join(p.root, "dist", "pick", "index.html"), "utf8");
    const pj = JSON.parse(
      /<script type="application\/json" data-hm-periods>([\s\S]*?)<\/script>/.exec(html)?.[1] ??
        "{}",
    );
    if (pj.custom)
      check(
        "page-custom/late",
        customRangeDashboard(pj.custom, pj.filter, {
          start: pj.custom.span.start,
          end: "2025-03-15",
        }),
        await sql(pj.custom.span.start, "2025-03-15", "TRUE"),
      );
    const m = html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s);
    const data = readSegments(JSON.parse(m?.[1] ?? "null")) as SegmentData;
    const options = data.selects?.find((s) => s.id === "region")?.options ?? [];
    for (const set of [
      ["B", "C"],
      ["A", "B"],
    ]) {
      const keys = options.filter((o) => set.includes(String(o.value))).map((o) => o.key);
      const st = combinedState(
        data.combine as NonNullable<SegmentData["combine"]>,
        stateKey([[]], ""),
        { region: keys },
        { region: options.filter((o) => keys.includes(o.key)).map((o) => o.value) },
      );
      const where = `region IN (${set.map((s) => `'${s}'`).join(",")})`;
      check(
        `multi/${set.join("")}/ytd`,
        st?.periods?.presets.year_to_date ?? st?.data,
        await sql("2025-01-01", "2025-04-01", where),
      );
      check(
        `multi/${set.join("")}/mtd`,
        st?.periods?.presets.month_to_date,
        await sql("2025-03-01", "2025-04-01", where),
      );
      if (st?.periods?.custom) {
        check(
          `multi/${set.join("")}/custom-late`,
          customRangeDashboard(st.periods.custom, st.periods.filter, {
            start: st.periods.custom.span.start,
            end: "2025-03-15",
          }),
          await sql(st.periods.custom.span.start, "2025-03-15", where),
        );
        check(
          `multi/${set.join("")}/custom-nonlate`,
          customRangeDashboard(st.periods.custom, st.periods.filter, {
            start: "2025-02-03",
            end: "2025-03-15",
          }),
          await sql("2025-02-03", "2025-03-15", where),
        );
      }
    }
  }
  oracle.close();
  expect(
    out.filter(
      (o) =>
        Object.keys(o as object).some(
          (k) => k !== "bad" && !["kind", "label", "window", "f"].includes(k),
        ) || (o as { bad?: string[] }).bad?.length,
    ),
  ).toEqual([]);
}, 600_000);
