import { ANNOTATIONS, FIRST_WEEK, PERIODS, type Period, PLANS, WEEKLY } from "./data.ts";

type Point = [number, number];

const DURATION = 450;
const WEEK = 7 * 86400000;
const start = Date.parse(`${FIRST_WEEK}T00:00:00Z`);
const reduced = matchMedia("(prefers-reduced-motion: reduce)");

const weekDate = (week: number) => new Date(start + week * WEEK);
const date = (d: Date, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...options }).format(d);
const usd = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;
const compact = (v: number) =>
  v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : `$${Math.round(v / 1e3)}K`;
const total = (week: number) => WEEKLY.reduce((sum, plan) => sum + (plan[week] ?? 0), 0);
const sum = (from: number, to: number) => {
  let s = 0;
  for (let w = from; w <= to; w++) s += total(w);
  return s;
};
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

const parsePath = (d: string): Point[] =>
  d
    .slice(1)
    .split("L")
    .map((p) => p.split(",").map(Number) as Point);
const pathOf = (points: Point[]) =>
  `M${points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join("L")}`;

const NUMBER = /\d[\d,]*(?:\.\d+)?/g;

function tweenText(from: string, to: string, t: number): string {
  const a = from.match(NUMBER) ?? [];
  const b = to.match(NUMBER) ?? [];
  if (t >= 1 || a.length !== b.length || from.replace(NUMBER, "#") !== to.replace(NUMBER, "#")) {
    return to;
  }
  let i = 0;
  return to.replace(NUMBER, (target) => {
    const decimals = target.split(".")[1]?.length ?? 0;
    const value = lerp(Number(a[i]?.replace(/,/g, "")), Number(target.replace(/,/g, "")), t);
    i++;
    const text = value.toFixed(decimals);
    return target.includes(",")
      ? Number(text).toLocaleString("en-US", { minimumFractionDigits: decimals })
      : text;
  });
}

function animate(step: (t: number) => void) {
  if (reduced.matches) {
    step(1);
    return;
  }
  const begin = performance.now();
  const frame = (now: number) => {
    const t = Math.min(1, (now - begin) / DURATION);
    step(ease(t));
    if (t < 1) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

const TIP_STYLE =
  "position:absolute;display:none;flex-direction:column;gap:6px;width:208px;padding:8px 10px;background:var(--color-card);border:1px solid var(--color-border-strong);border-radius:var(--radius-tooltip);box-shadow:#00000014 0px 4px 12px;pointer-events:none;z-index:1";
const ROW_STYLE = "display:flex;align-items:center;justify-content:space-between;gap:16px";
const LABEL_STYLE = "color:var(--color-text-muted);font:13px/18px var(--font-sans)";
const VALUE_STYLE =
  "color:var(--color-text);font:500 13px/18px var(--font-num);font-feature-settings:'tnum';white-space:pre";
const NOTE_STYLE =
  "display:none;padding-top:6px;border-top:1px solid var(--color-border);color:var(--color-text-muted);font:12px/16px var(--font-sans);white-space:normal";

function element(tag: string, style: string, text = ""): HTMLElement {
  const el = document.createElement(tag);
  el.setAttribute("style", style);
  el.textContent = text;
  return el;
}

function svgElement(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

interface Chart {
  render(period: Period, t: number, from: Snapshot): void;
  snapshot(): Snapshot;
}

type Snapshot = Record<string, number[]>;

function interactive(
  container: HTMLElement,
  label: string,
  weeks: () => number,
  show: (index: number | undefined) => string,
  x: (index: number) => number,
  live: HTMLElement,
) {
  let index: number | undefined;
  container.tabIndex = 0;
  container.setAttribute("role", "group");
  container.setAttribute(
    "aria-label",
    `${label}. Use the left and right arrow keys to read each week.`,
  );
  container.style.touchAction = "pan-y";
  container.style.cursor = "crosshair";
  const at = (clientX: number) => {
    const box = container.getBoundingClientRect();
    const local = ((clientX - box.left) / box.width) * container.offsetWidth;
    let best = 0;
    for (let i = 1; i < weeks(); i++)
      if (Math.abs(x(i) - local) < Math.abs(x(best) - local)) best = i;
    return best;
  };
  container.addEventListener("pointermove", (e) => {
    index = at(e.clientX);
    show(index);
  });
  container.addEventListener("pointerdown", (e) => {
    index = at(e.clientX);
    show(index);
  });
  container.addEventListener("pointerleave", (e) => {
    if (e.pointerType !== "mouse") return;
    index = undefined;
    show(undefined);
  });
  container.addEventListener("blur", () => {
    index = undefined;
    show(undefined);
  });
  container.addEventListener("keydown", (e) => {
    const last = weeks() - 1;
    const keys: Record<string, number> = {
      ArrowLeft: Math.max(0, (index ?? last + 1) - 1),
      ArrowRight: Math.min(last, (index ?? -1) + 1),
      Home: 0,
      End: last,
    };
    if (e.key === "Escape") {
      index = undefined;
      show(undefined);
      return;
    }
    const next = keys[e.key];
    if (next === undefined) return;
    e.preventDefault();
    index = next;
    live.textContent = show(index);
  });
}

function eightWeeks(container: HTMLElement, live: HTMLElement): Chart {
  const svg = container.querySelector("svg") as SVGSVGElement;
  const cur = container.querySelector('[data-s="cur"]') as SVGPathElement;
  const prev = container.querySelector('[data-s="prev"]') as SVGPathElement;
  const labels = [...container.querySelectorAll<HTMLElement>("[data-x]")];
  const x0 = 42.6;
  const xn = svg.viewBox.baseVal.width - 4;
  const x = (i: number) => x0 + (i * (xn - x0)) / 7;
  const y = (v: number) => 128 - ((v - 1.1e6) / 0.4e6) * 120;
  const every = 7 / (labels.length - 1) >= 2 ? 2 : 1;
  let period: Period = "oct";
  const weeksOf = (p: Period) => {
    const last = PERIODS[p].lastWeek;
    return { cur: last - 7, prev: last - 15 };
  };

  const cross = svgElement("g", { style: "display:none" });
  const rule = svgElement("line", { y1: "8", y2: "128", stroke: "var(--color-border-strong)" });
  const dotCur = svgElement("circle", {
    r: "3.5",
    fill: "var(--color-c1)",
    stroke: "var(--color-card)",
    "stroke-width": "2",
  });
  const dotPrev = svgElement("circle", {
    r: "3.5",
    fill: "var(--color-card)",
    stroke: "var(--color-c1)",
    "stroke-width": "1.5",
  });
  cross.append(rule, dotPrev, dotCur);
  svg.append(cross);
  const tip = element("div", TIP_STYLE);
  const title = element(
    "div",
    "color:var(--color-text);font:500 12px/16px var(--font-sans);white-space:pre",
  );
  const rows = ["This period", "Previous", "Change"].map((name) => {
    const row = element("div", ROW_STYLE);
    const value = element("div", VALUE_STYLE);
    row.append(element("div", LABEL_STYLE, name), value);
    tip.append(row);
    return value;
  });
  tip.prepend(title);
  container.append(tip);

  const show = (i: number | undefined) => {
    if (i === undefined) {
      cross.style.display = "none";
      tip.style.display = "none";
      return "";
    }
    const { cur: c, prev: p } = weeksOf(period);
    const a = total(c + i);
    const b = total(p + i);
    const cx = String(x(i));
    for (const el of [rule]) {
      el.setAttribute("x1", cx);
      el.setAttribute("x2", cx);
    }
    dotCur.setAttribute("cx", cx);
    dotCur.setAttribute("cy", String(y(a)));
    dotPrev.setAttribute("cx", cx);
    dotPrev.setAttribute("cy", String(y(b)));
    cross.style.display = "";
    const change = (a / b - 1) * 100;
    title.textContent = `Week of ${date(weekDate(c + i), { month: "short", day: "numeric", year: "numeric" })}`;
    rows[0].textContent = usd(a);
    rows[1].textContent = usd(b);
    rows[2].textContent = `${change >= 0 ? "▲ +" : "▼ −"}${Math.abs(change).toFixed(1)}%`;
    rows[2].style.color = change >= 0 ? "var(--color-good)" : "var(--color-bad)";
    tip.style.display = "flex";
    const width = container.offsetWidth;
    const left = x(i) + 14 + 208 > width ? x(i) - 14 - 208 : x(i) + 14;
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = "0px";
    return `${title.textContent}: ${rows[0].textContent}, previous ${rows[1].textContent}, ${rows[2].textContent}`;
  };
  interactive(
    container,
    "Weekly revenue, last 8 weeks against the 8 before",
    () => 8,
    show,
    x,
    live,
  );

  return {
    snapshot: () => ({
      cur: parsePath(cur.getAttribute("d") ?? "").map((p) => p[1]),
      prev: parsePath(prev.getAttribute("d") ?? "").map((p) => p[1]),
    }),
    render(next, t, from) {
      period = next;
      const { cur: c, prev: p } = weeksOf(next);
      const line = (first: number, old: number[] | undefined) =>
        pathOf(
          Array.from(
            { length: 8 },
            (_, i): Point => [x(i), lerp(old?.[i] ?? y(total(first + i)), y(total(first + i)), t)],
          ),
        );
      cur.setAttribute("d", line(c, from.cur));
      prev.setAttribute("d", line(p, from.prev));
      if (t === 0) {
        labels.forEach((el, k) => {
          el.textContent = date(weekDate(c + k * every), { month: "short", day: "numeric" });
        });
        show(undefined);
      }
    },
  };
}

function yearChart(container: HTMLElement, live: HTMLElement): Chart {
  const paths = [0, 1, 2].map((s) => container.querySelector(`[data-s="${s}"]`) as SVGPathElement);
  const lines = [...container.querySelectorAll<SVGLineElement>("[data-a]")];
  const notes = [...container.querySelectorAll<HTMLElement>("[data-al]")];
  const months = [...container.querySelectorAll<HTMLElement>("[data-m]")];
  const ends = [...container.querySelectorAll<HTMLElement>("[data-end]")];
  const cross = container.querySelector("[data-cross]") as SVGGElement;
  const rule = cross.querySelector("line") as SVGLineElement;
  const dots = [...cross.querySelectorAll("circle")];
  const tip = container.querySelector("[data-tip]") as HTMLElement;
  const title = tip.querySelector("[data-tt]") as HTMLElement;
  const values = [...tip.querySelectorAll<HTMLElement>("[data-tv]")];
  const note = element("div", NOTE_STYLE);
  tip.append(note);
  tip.style.pointerEvents = "none";
  const x = (i: number) => 44.4 + i * 14.2;
  const y = (v: number) => 256 - (v * 212) / 800000;
  const PIN = 44;
  let first = PERIODS.oct.lastWeek - 51;

  const mark = (active: number) => {
    ANNOTATIONS.forEach((a, k) => {
      const on = k === active;
      lines[k]?.setAttribute("stroke", on ? "var(--color-text-muted)" : "var(--color-text-subtle)");
      lines[k]?.setAttribute("stroke-dasharray", on ? "none" : "2 3");
      if (notes[k]) {
        notes[k].style.color = on ? "var(--color-text)" : "var(--color-text-muted)";
        notes[k].style.fontWeight = on ? "500" : "400";
      }
      if (on) note.textContent = a.note;
    });
    note.style.display = active >= 0 ? "block" : "none";
  };

  const show = (i: number | undefined) => {
    const week = i === undefined ? PIN : first + i;
    const index = week - first;
    const cx = String(x(index));
    rule.setAttribute("x1", cx);
    rule.setAttribute("x2", cx);
    dots.forEach((dot, s) => {
      dot.setAttribute("cx", cx);
      dot.setAttribute("cy", String(y(WEEKLY[s]?.[week] ?? 0)));
    });
    title.textContent = `Week of ${date(weekDate(week), { month: "short", day: "numeric", year: "numeric" })}`;
    values.forEach((el, s) => {
      el.textContent = usd(s < 3 ? (WEEKLY[s]?.[week] ?? 0) : total(week));
    });
    const left = x(index) - 14 - 208 < 44 ? x(index) + 14 : x(index) - 14 - 208;
    tip.style.left = `${left}px`;
    mark(i === undefined ? -1 : ANNOTATIONS.findIndex((a) => Math.abs(a.week - week) <= 1));
    return `${title.textContent}: ${PLANS.map((p, s) => `${p.name} ${values[s]?.textContent}`).join(", ")}, total ${values[3]?.textContent}${note.style.display === "block" ? `. ${note.textContent}` : ""}`;
  };
  interactive(
    container,
    "Weekly revenue by plan, last 52 weeks, with annotations",
    () => 52,
    show,
    x,
    live,
  );
  for (const [k, label] of notes.entries()) {
    label.style.pointerEvents = "auto";
    label.addEventListener("pointerenter", () => show((ANNOTATIONS[k]?.week ?? 0) - first));
  }

  const monthStarts = (from: number) => {
    const out: { x: number; text: string }[] = [];
    const begin = weekDate(from);
    for (let m = 0; m < 14; m++) {
      const d = new Date(Date.UTC(begin.getUTCFullYear(), begin.getUTCMonth() + m, 1));
      const pos = 44.4 + ((d.getTime() - begin.getTime()) / WEEK) * 14.2;
      if (pos < 64 || pos > x(51)) continue;
      const text = date(
        d,
        out.length === 0 || d.getUTCMonth() === 0
          ? { month: "short", year: "numeric" }
          : { month: "short" },
      );
      out.push({ x: pos, text });
    }
    return out;
  };

  return {
    snapshot: () => ({
      ...Object.fromEntries(
        paths.map((p, s) => [`s${s}`, parsePath(p.getAttribute("d") ?? "").map((q) => q[1])]),
      ),
      notes: lines.map((l) => Number(l.getAttribute("x1"))),
      months: months.map((m) => Number.parseFloat(m.style.left)),
      ends: ends.map((e) => Number.parseFloat(e.style.top)),
    }),
    render(next, t, from) {
      first = PERIODS[next].lastWeek - 51;
      paths.forEach((path, s) => {
        const old = from[`s${s}`];
        path.setAttribute(
          "d",
          pathOf(
            Array.from(
              { length: 52 },
              (_, i): Point => [x(i), lerp(old?.[i] ?? 0, y(WEEKLY[s]?.[first + i] ?? 0), t)],
            ),
          ),
        );
      });
      ANNOTATIONS.forEach((a, k) => {
        const to = x(a.week - first);
        const at = lerp(from.notes?.[k] ?? to, to, t);
        lines[k]?.setAttribute("x1", String(at));
        lines[k]?.setAttribute("x2", String(at));
        if (notes[k]) notes[k].style.left = `${at + 4}px`;
      });
      const starts = monthStarts(first);
      months.forEach((m, k) => {
        const target = starts[k];
        m.style.visibility = target ? "" : "hidden";
        if (!target) return;
        m.style.left = `${lerp(from.months?.[k] ?? target.x - 45, target.x - 45, t)}px`;
        if (t === 0) m.textContent = target.text;
      });
      const tops = PLANS.map((_, s) => y(WEEKLY[s]?.[first + 51] ?? 0) - 8);
      const order = tops.map((_, s) => s).sort((a, b) => (tops[a] ?? 0) - (tops[b] ?? 0));
      for (let k = 1; k < order.length; k++) {
        const above = tops[order[k - 1] ?? 0] ?? 0;
        const s = order[k] ?? 0;
        tops[s] = Math.max(tops[s] ?? 0, above + 16);
      }
      ends.forEach((end, s) => {
        end.style.top = `${lerp(from.ends?.[s] ?? 0, tops[s] ?? 0, t)}px`;
        const value = end.querySelectorAll("span")[2];
        if (value && t === 1) value.textContent = compact(WEEKLY[s]?.[first + 51] ?? 0);
      });
      if (t === 0 || t === 1) show(undefined);
    },
  };
}

function setup(root: HTMLElement) {
  const live = element(
    "div",
    "position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap",
  );
  live.setAttribute("aria-live", "polite");
  root.append(live);
  const field = (key: string) => root.querySelector<HTMLElement>(`[data-h="${key}"]`);
  const buttons = [...root.querySelectorAll<HTMLButtonElement>("[data-period]")];
  const charts: Chart[] = [];
  const w8 = root.querySelector<HTMLElement>('[data-chart="w8"]');
  if (w8) charts.push(eightWeeks(w8, live));
  const y52 = root.querySelector<HTMLElement>('[data-chart="y52"]');
  if (y52) charts.push(yearChart(y52, live));
  let period: Period = "oct";

  const texts = (p: Period): Record<string, string> => {
    const data = PERIODS[p];
    const last = data.lastWeek;
    const change = (sum(last - 7, last) / sum(last - 15, last - 8) - 1) * 100;
    const max = (list: number[]) => Math.max(...list);
    const out: Record<string, string> = {
      subtitle: data.subtitle,
      updated: data.updated,
      w8t: `Revenue is ${change.toFixed(1)}% above the previous eight weeks`,
      w8c: data.current,
      w8b: data.before,
      it: `Apparel leads with ${data.shares[0]}% of ${data.label} revenue`,
      is: `Revenue by merchant industry, ${data.label} 2026`,
      h0v: data.kpis[1]?.value ?? "",
      h0d: data.kpis[1]?.delta ?? "",
      h1v: data.kpis[3]?.value ?? "",
      h1d: data.kpis[3]?.delta ?? "",
    };
    data.kpis.forEach((k, i) => {
      out[`k${i}v`] = k.value;
      out[`k${i}d`] = k.delta;
      out[`k${i}s`] = k.sub;
    });
    data.months.forEach((m, r) => {
      out[`h0m${r}`] = m;
      out[`h1m${r}`] = m;
      out[`h0r${r}`] = (data.merchants[r] ?? 0).toLocaleString("en-US");
      out[`h1r${r}`] = `${(data.churn[r] ?? 0).toFixed(1)}%`;
      out[`h0b${r}`] = `${((data.merchants[r] ?? 0) / max(data.merchants)) * 100}%`;
      out[`h1b${r}`] = `${((data.churn[r] ?? 0) / max(data.churn)) * 100}%`;
    });
    data.industries.forEach((v, r) => {
      out[`iv${r}`] = compact(v);
      out[`ip${r}`] = `${data.shares[r]?.toFixed(1)}%`;
      out[`ib${r}`] = `${(v / max(data.industries)) * 100}%`;
    });
    return out;
  };

  const goodness = (p: Period): Record<string, boolean> => {
    const k = PERIODS[p].kpis;
    return {
      k0d: !!k[0]?.good,
      k1d: !!k[1]?.good,
      k2d: !!k[2]?.good,
      k3d: !!k[3]?.good,
      h0d: !!k[1]?.good,
      h1d: !!k[3]?.good,
    };
  };

  const select = (next: Period) => {
    if (next === period) return;
    const before = texts(period);
    const after = texts(next);
    const colors = goodness(next);
    period = next;
    for (const button of buttons) {
      const on = button.dataset.period === next;
      button.setAttribute("aria-pressed", String(on));
      button.style.backgroundColor = on ? "var(--color-accent)" : "transparent";
      const pill = button.querySelector<HTMLElement>("[data-pill]");
      if (pill) pill.style.color = on ? "var(--color-accent-contrast)" : "var(--color-text-muted)";
    }
    for (const [key, good] of Object.entries(colors)) {
      const el = field(key);
      if (el) el.style.color = good ? "var(--color-good)" : "var(--color-bad)";
    }
    for (const key of Object.keys(after)) {
      const el = field(key);
      if (!el || !/[bB]\d$/.test(key)) continue;
      el.style.transition = reduced.matches ? "" : `width ${DURATION}ms ease-in-out`;
      el.style.width = after[key] ?? "";
    }
    const snapshots = charts.map((c) => c.snapshot());
    charts.forEach((c, i) => {
      c.render(next, 0, snapshots[i] ?? {});
    });
    animate((t) => {
      for (const [key, to] of Object.entries(after)) {
        const el = field(key);
        if (!el || /b\d$/.test(key)) continue;
        el.textContent = tweenText(before[key] ?? to, to, t);
      }
      charts.forEach((c, i) => {
        c.render(next, t, snapshots[i] ?? {});
      });
    });
  };

  for (const button of buttons)
    button.addEventListener("click", () => select(button.dataset.period as Period));
}

for (const root of document.querySelectorAll<HTMLElement>("[data-hero]")) setup(root);
