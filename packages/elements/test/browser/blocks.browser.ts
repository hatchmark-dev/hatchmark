/// <reference lib="dom" />
import { type Browser, type BrowserType, chromium, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { page as html, type Payments, servePayments } from "./payments-server.js";

const BLOCKS: Record<string, string[]> = {
  global_payments: ["daily_volume", "decline_reasons", "auth_by_region", "by_region"],
  regions: ["volume", "top_countries", "auth_by_region", "region_map"],
};

let served: Payments;

beforeAll(async () => {
  served = await servePayments();
  served.pages.set(
    "/embed",
    html('<div id="host"></div>', "<style>body{font-family:system-ui}</style>"),
  );
}, 180_000);

afterAll(async () => {
  await served?.close();
});

function measure(root: Document | ShadowRoot, id: string) {
  const card =
    root.querySelector(`[aria-labelledby="hm-${id}-t"]`) ??
    root.querySelector(`[aria-controls="hm-${id}-about"]`)?.closest(".hm-kpi") ??
    root.querySelector(`[data-hm-chart="${id}"]`)?.closest(".hm-kpi, .hm-card") ??
    root.querySelector(`[data-hm-chart="${id}"]`);
  if (!card) return null;
  const style = getComputedStyle(card);
  const box = card.getBoundingClientRect();
  const title = card.querySelector("h2");
  const value = card.querySelector(".hm-kpi-value");
  const svgs = [...card.querySelectorAll("svg")].filter(
    (s) => s.getBoundingClientRect().width > 0 && !s.closest("button"),
  );
  const strip = card.closest(".hm-strip");
  const edges = strip ? getComputedStyle(strip) : null;
  const phoneNote = card.querySelector<HTMLElement>(".hm-kpi-note-m");
  const notes =
    phoneNote && phoneNote.offsetParent !== null
      ? [...phoneNote.querySelectorAll(":scope > span > span")].map((part) => part.textContent)
      : [];
  if (phoneNote) phoneNote.style.display = "none";
  const text = (card as HTMLElement).innerText.replace(/\s+/g, " ").trim();
  if (phoneNote) phoneNote.style.display = "";
  return {
    host: edges
      ? Math.round(
          box.width + parseFloat(edges.borderLeftWidth) + parseFloat(edges.borderRightWidth),
        )
      : Math.round(box.width),
    width: Math.round(box.width),
    padding: style.padding,
    title: title ? getComputedStyle(title).fontSize : null,
    value: value ? getComputedStyle(value).fontSize : null,
    svgs: svgs.map((s) => {
      const r = s.getBoundingClientRect();
      return `${Math.round(r.width)}x${Math.round(r.height)}:${s.querySelectorAll("text").length}`;
    }),
    text,
    notes,
  };
}

describe.each([
  ["Chromium", chromium],
  ["WebKit", webkit],
] as [string, BrowserType][])(
  "payments blocks on their dashboard and embedded, in %s",
  (_, type) => {
    let browser: Browser;
    beforeAll(async () => {
      browser = await type.launch();
    });
    afterAll(async () => {
      await browser?.close();
    });

    for (const [dashboardName, blocks] of Object.entries(BLOCKS))
      for (const width of [1280, 605, 390])
        it(`draws every block of ${dashboardName} that sits outside a group alike at the width its dashboard gives it, on a ${width} px screen`, async () => {
          const context = await browser.newContext({
            viewport: { width, height: 900 },
            colorScheme: "light",
          });
          const dashboard = await context.newPage();
          await dashboard.goto(`${served.origin}/${dashboardName}/`, { waitUntil: "networkidle" });
          await dashboard.evaluate(() => document.fonts.ready);
          const fn = measure.toString();
          const onPage = await dashboard.evaluate(
            ({ ids, fn }) => {
              const m = new Function(`return (${fn})`)() as typeof measure;
              return Object.fromEntries(ids.map((id) => [id, m(document, id)]));
            },
            { ids: blocks, fn },
          );
          const embed = await context.newPage();
          await embed.goto(`${served.origin}/embed`);
          await embed.waitForFunction(() => customElements.get("hatchmark-chart") !== undefined);
          const diffs: Record<string, unknown> = {};
          for (const id of blocks) {
            const own = onPage[id];
            expect(own, id).not.toBeNull();
            const embedded = await embed.evaluate(
              async ({ id, dashboard, width, fn }) => {
                const host = document.getElementById("host") as HTMLElement;
                host.innerHTML = "";
                host.style.width = `${width}px`;
                const chart = document.createElement("hatchmark-chart") as HTMLElement & {
                  payload?: unknown;
                };
                chart.setAttribute("block", `${dashboard}.${id}`);
                chart.setAttribute("endpoint", "/api/v1");
                host.append(chart);
                for (let i = 0; i < 100 && !chart.shadowRoot?.querySelector(".hm-root"); i++)
                  await new Promise((r) => setTimeout(r, 50));
                await document.fonts.ready;
                await new Promise((r) => setTimeout(r, 300));
                const m = new Function(`return (${fn})`)() as typeof measure;
                return m(chart.shadowRoot as ShadowRoot, id);
              },
              { id, dashboard: dashboardName, width: own?.host as number, fn },
            );
            expect(embedded, id).not.toBeNull();
            const pageLook = own as NonNullable<typeof own>;
            const embedLook = embedded as NonNullable<typeof embedded>;
            const diff = Object.fromEntries(
              Object.entries(pageLook)
                .filter(
                  ([k, v]) =>
                    k !== "notes" &&
                    JSON.stringify(v) !== JSON.stringify(embedLook[k as keyof typeof embedLook]),
                )
                .map(([k, v]) => [k, [v, embedLook[k as keyof typeof embedLook]]]),
            );
            let matched = 0;
            for (const part of embedLook.notes) if (part === pageLook.notes[matched]) matched++;
            if (matched < pageLook.notes.length) diff.notes = [pageLook.notes, embedLook.notes];
            if (Object.keys(diff).length > 0) diffs[id] = diff;
          }
          expect(diffs).toEqual({});
          await context.close();
        });
  },
);
