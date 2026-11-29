export type VisualKind = "number" | "line" | "bars" | "table";

export interface Visual {
  name: string;
  kind: VisualKind;
  selector: string;
  index?: number;
  canvas?: boolean;
  area?: boolean;
  legendHeight?: number;
  rows?: string;
}

export interface Expectation {
  number?: number;
  firstRow?: { label: string; numbers: number[] };
  bars?: number[];
  series?: number[][];
  stacked?: number[][];
}

export interface VisualTiming {
  name: string;
  readyAt: number | null;
  visibleAt: number | null;
  changedAt: number | null;
}

export interface ProbeResult {
  fcp: number | null;
  lcp: number | null;
  longTaskMs: number;
  visuals: VisualTiming[];
  interaction: {
    startedAt: number | null;
    settledAt: number | null;
    maxEventDuration: number | null;
    longTaskMs: number;
  };
  inlineScripts: string;
}

export interface ProbeInput {
  visuals: Visual[];
  load: Record<string, Expectation>;
  filtered: Record<string, Expectation>;
  monthStarts: number[];
}

declare global {
  interface Window {
    __bench: {
      result(): ProbeResult;
      arm(): void;
      allReady(): boolean;
      settled(quietMs: number): boolean;
    };
  }
}

export function installProbe(input: ProbeInput): void {
  const { visuals } = input;
  const LINE_POINTS = 8;
  const TABLE_ROWS = 5;
  const BAR_TOLERANCE = 0.04;
  const LINE_TOLERANCE = 0.06;
  const X_UNCERTAINTY = 1.5;
  const STROKE_UNCERTAINTY = 3;
  const DATA_CHROMA = 40;
  type Point = [number, number];
  type Rect = { left: number; top: number; right: number; bottom: number };
  type Reading = {
    signature: string;
    matches: boolean;
    visible: boolean;
    since?: number | undefined;
  };
  type State = {
    visual: Visual;
    readySince: number | null;
    visibleSince: number | null;
    signature: string;
    element: Element | null;
    mutations: number;
    observer: MutationObserver | null;
    lastChange: number;
    changedAt: number | null;
  };
  const states: State[] = visuals.map((visual) => ({
    visual,
    readySince: null,
    visibleSince: null,
    signature: "",
    element: null,
    mutations: 0,
    observer: null,
    lastChange: 0,
    changedAt: null,
  }));
  let phase: "load" | "filtered" = "load";
  let fcp: number | null = null;
  let lcp: number | null = null;
  let longTaskMs = 0;
  let armedAt: number | null = null;
  let startedAt: number | null = null;
  let interactionLongTaskMs = 0;
  let maxEventDuration: number | null = null;
  const sample = document.createElement("canvas");
  sample.width = 32;
  sample.height = 32;
  const sampleContext = sample.getContext("2d", { willReadFrequently: true });

  const parse = (text: string) => {
    const match = /(-?)\$?\s*(\d[\d,]*(?:\.\d+)?|\.\d+)\s*([KMB%])?/i.exec(text);
    if (!match) return null;
    const [, sign = "", digits = "", suffix = ""] = match;
    const scale =
      ({ K: 1e3, M: 1e6, B: 1e9, "%": 0.01 } as Record<string, number>)[suffix.toUpperCase()] ?? 1;
    const decimals = digits.includes(".") ? (digits.split(".")[1]?.length ?? 0) : 0;
    const value = Number(digits.replaceAll(",", "")) * scale * (sign === "-" ? -1 : 1);
    return { value, tolerance: (10 ** -decimals * scale) / 2 + 1e-9 + Math.abs(value) * 1e-9 };
  };

  const observe = (type: string, callback: (entry: PerformanceEntry) => void) => {
    try {
      new PerformanceObserver((list) => list.getEntries().forEach(callback)).observe({
        type,
        buffered: true,
      });
    } catch {}
  };
  observe("paint", (entry) => {
    if (entry.name === "first-contentful-paint") fcp = entry.startTime;
  });
  observe("largest-contentful-paint", (entry) => {
    lcp = entry.startTime;
  });
  observe("longtask", (entry) => {
    const blocking = Math.max(0, entry.duration - 50);
    longTaskMs += blocking;
    if (startedAt !== null && entry.startTime >= startedAt) interactionLongTaskMs += blocking;
  });
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (startedAt === null || entry.startTime < startedAt - 1) continue;
        maxEventDuration = Math.max(maxEventDuration ?? 0, entry.duration);
      }
    }).observe({ type: "event", durationThreshold: 16, buffered: true } as PerformanceObserverInit);
  } catch {}
  for (const type of ["pointerdown", "mousedown", "click", "keydown"]) {
    window.addEventListener(
      type,
      (event) => {
        if (armedAt !== null && startedAt === null && event.isTrusted) startedAt = event.timeStamp;
      },
      true,
    );
  }

  const inViewport = (rect: Rect) =>
    rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
  const laidOut = (element: Element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    return element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const pick = (selector: string, index = 0) => {
    let seen = 0;
    for (const element of document.querySelectorAll(selector)) {
      if (!laidOut(element)) continue;
      if (seen === index) return element;
      seen++;
    }
    return null;
  };
  const chroma = (r: number, g: number, b: number) => Math.max(r, g, b) - Math.min(r, g, b);
  const rgb = (paint: string) => {
    const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(paint);
    if (!match) return null;
    return {
      r: Number(match[1]),
      g: Number(match[2]),
      b: Number(match[3]),
      a: Number(match[4] ?? 1),
    };
  };
  const painted = (mark: Element, paint: "fill" | "stroke") => {
    if (mark.closest("defs, clipPath, mask, marker, pattern, symbol")) return false;
    if (!mark.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const style = getComputedStyle(mark);
    if (paint === "stroke" && (style.strokeOpacity === "0" || style.strokeWidth === "0px"))
      return false;
    if (paint === "fill" && style.fillOpacity === "0") return false;
    const colour = rgb(paint === "fill" ? style.fill : style.stroke);
    return colour !== null && colour.a > 0 && chroma(colour.r, colour.g, colour.b) >= DATA_CHROMA;
  };
  const hits = (mark: Element, box: DOMRect) => {
    const rect = mark.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return null;
    const inside =
      rect.right > box.left &&
      rect.left < box.right &&
      rect.bottom > box.top &&
      rect.top < box.bottom;
    return inside ? rect : null;
  };
  const SAMPLES = 23;
  const origin = input.monthStarts[0] ?? 0;
  const span = (input.monthStarts.at(-1) ?? origin) - origin;
  const spacings = [
    Array.from({ length: SAMPLES }, (_, k) => k / (SAMPLES - 1)),
    input.monthStarts.flatMap((start, m) => {
      const next = input.monthStarts[m + 1];
      const at = (start - origin) / span;
      return next === undefined ? [at] : [at, ((start + next) / 2 - origin) / span];
    }),
  ];
  const resample = (points: Point[], extent?: [number, number]): number[] => {
    const sorted = [...points].sort((a, b) => a[0] - b[0]);
    const [left, right] = extent ?? [sorted[0]?.[0] ?? 0, sorted.at(-1)?.[0] ?? 0];
    if (sorted.length < 2 || right - left < 1) return [];
    const out: number[] = [];
    for (const fractions of spacings) {
      let j = 0;
      for (const fraction of fractions) {
        const x = left + (right - left) * fraction;
        while (j < sorted.length - 2 && (sorted[j + 1] as Point)[0] < x) j++;
        const [x0, y0] = sorted[j] as Point;
        const [x1, y1] = sorted[j + 1] ?? (sorted[j] as Point);
        out.push(x1 === x0 ? y0 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0));
      }
    }
    out.push(right - left);
    return out;
  };
  const permutations = (n: number): number[][] =>
    n <= 1
      ? [[0].slice(0, n)]
      : permutations(n - 1).flatMap((p) =>
          Array.from({ length: n }, (_, i) => [...p.slice(0, i), n - 1, ...p.slice(i)]),
        );
  const seriesMatch = (sampled: number[][], vertices: number[][]) => {
    if (
      sampled.length !== vertices.length ||
      sampled.some((s) => s.length !== SAMPLES * spacings.length + 1)
    )
      return false;
    const months = (SAMPLES + 1) / 2;
    const middles = vertices.map((s) => s.slice(1).map((v, m) => ((s[m] as number) + v) / 2));
    return spacings.some((fractions, i) => {
      const readings = sampled.map((s) => {
        const width = s.at(-1) as number;
        const ys = s.slice(i * SAMPLES, (i + 1) * SAMPLES);
        const slopes = Array.from({ length: months - 1 }, (_, m) => {
          const rise = Math.abs((ys[2 * m + 2] as number) - (ys[2 * m] as number));
          return rise / (width * ((fractions[2 * m + 2] as number) - (fractions[2 * m] as number)));
        });
        return {
          middles: slopes.map((slope, m) => ({
            y: ys[2 * m + 1] as number,
            slack: slope * X_UNCERTAINTY,
          })),
          months: Array.from({ length: months }, (_, m) => ({
            y: ys[2 * m] as number,
            slack:
              Math.max(slopes[m - 1] ?? 0, slopes[m] ?? 0) * X_UNCERTAINTY + STROKE_UNCERTAINTY,
          })),
        };
      });
      const ys = readings.flatMap((r) => r.middles.map(({ y }) => y));
      const range = Math.max(...ys) - Math.min(...ys);
      if (range < 4) return false;
      return permutations(vertices.length).some((order) => {
        const pairs = readings.flatMap((r, s) =>
          r.middles.map(({ y }, m) => [(middles[order[s] as number] as number[])[m] as number, y]),
        ) as Point[];
        const n = pairs.length;
        const mx = pairs.reduce((t, [v]) => t + v, 0) / n;
        const my = pairs.reduce((t, [, y]) => t + y, 0) / n;
        const sxx = pairs.reduce((t, [v]) => t + (v - mx) ** 2, 0);
        if (sxx === 0) return false;
        const a = pairs.reduce((t, [v, y]) => t + (v - mx) * (y - my), 0) / sxx;
        const b = my - a * mx;
        const within = (expected: number[], shown: { y: number; slack: number }[]) =>
          shown.every(
            ({ y, slack }, m) =>
              Math.abs(a * (expected[m] as number) + b - y) <= LINE_TOLERANCE * range + slack,
          );
        return (
          a < 0 &&
          readings.every(
            (r, s) =>
              within(middles[order[s] as number] as number[], r.middles) &&
              within(vertices[order[s] as number] as number[], r.months),
          )
        );
      });
    });
  };
  const stackedMatch = (shown: number[][], expected: number[][]) =>
    permutations(expected.length).some((order) => {
      const running = new Array<number>(12).fill(0);
      return seriesMatch(
        shown,
        order.map((i) => {
          (expected[i] as number[]).forEach((v, m) => {
            running[m] = (running[m] as number) + v;
          });
          return [...running];
        }),
      );
    });
  const barsMatch = (lengths: number[], expected: number[]) => {
    if (lengths.length < expected.length || expected.length === 0) return false;
    const top = [...lengths].sort((a, b) => b - a).slice(0, expected.length);
    const longest = top[0] as number;
    const largest = expected[0] as number;
    return (
      longest > 0 &&
      top.every(
        (length, i) =>
          Math.abs(length / longest - (expected[i] as number) / largest) <= BAR_TOLERANCE,
      )
    );
  };

  const svgChart = (element: Element, kind: "line" | "bars") => {
    const box = element.getBoundingClientRect();
    if (kind === "line") {
      const series: number[][] = [];
      let visible = false;
      for (const mark of element.querySelectorAll("path, polyline")) {
        if (!(mark instanceof SVGGeometryElement) || !painted(mark, "stroke")) continue;
        if (getComputedStyle(mark).fill !== "none" && painted(mark, "fill")) continue;
        const rect = hits(mark, box);
        if (!rect) continue;
        const length = mark.getTotalLength();
        const matrix = mark.getScreenCTM();
        if (!matrix || length < 1) continue;
        const vertices =
          mark instanceof SVGPolylineElement
            ? mark.points.numberOfItems
            : ((mark.getAttribute("d") ?? "").match(/[LlCcQqSsTtHhVv]/g)?.length ?? 0);
        if (vertices < LINE_POINTS) continue;
        const points: Point[] = [];
        for (let i = 0; i <= 120; i++) {
          const p = mark.getPointAtLength((length * i) / 120).matrixTransform(matrix);
          points.push([p.x, p.y]);
        }
        series.push(resample(points));
        visible ||= inViewport(rect);
      }
      return { values: series, visible };
    }
    const lengths: number[] = [];
    let visible = false;
    for (const mark of element.querySelectorAll("rect, path")) {
      if (!painted(mark, "fill")) continue;
      const rect = hits(mark, box);
      if (!rect || rect.width < 1 || rect.height < 1) continue;
      if (rect.width * rect.height >= (box.width * box.height) / 2) continue;
      lengths.push(rect.width);
      visible ||= inViewport(rect);
    }
    return { values: lengths, visible };
  };

  const canvasCache = new WeakMap<
    HTMLCanvasElement,
    { hash: string; since: number; values: number[] | number[][] | null; plot: Rect }
  >();
  const canvasHash = (canvas: HTMLCanvasElement) => {
    if (!sampleContext || canvas.width === 0 || canvas.height === 0) return "";
    sampleContext.clearRect(0, 0, 32, 32);
    try {
      sampleContext.drawImage(canvas, 0, 0, 32, 32);
    } catch {
      return "";
    }
    const pixels = sampleContext.getImageData(0, 0, 32, 32).data;
    let hash = 0;
    for (let i = 0; i < pixels.length; i++) hash = (Math.imul(hash, 31) + (pixels[i] ?? 0)) | 0;
    return `${canvas.width}x${canvas.height}:${hash}`;
  };
  const canvasChart = (
    canvas: HTMLCanvasElement,
    kind: "line" | "bars",
    legendHeight: number,
    area: boolean,
  ) => {
    const hash = canvasHash(canvas);
    if (hash === "") return null;
    const cached = canvasCache.get(canvas);
    if (!cached || cached.hash !== hash) {
      canvasCache.set(canvas, {
        hash,
        since: performance.now(),
        values: null,
        plot: { left: 0, top: 0, right: 0, bottom: 0 },
      });
      return { values: null, visible: false, hash, since: 0 };
    }
    if (cached.values === null) {
      const context = canvas.getContext("2d");
      if (!context) return null;
      const { width: w, height: h } = canvas;
      const data = context.getImageData(0, 0, w, h).data;
      const at = (x: number, y: number) => (y * w + x) * 4;
      const neutralRow = new Array<number>(h).fill(0);
      const neutralColumn = new Array<number>(w).fill(0);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = at(x, y);
          const [r, g, b, a] = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0, data[i + 3] ?? 0];
          if (a > 64 && chroma(r, g, b) < 24 && r + g + b < 735) {
            neutralRow[y] = (neutralRow[y] ?? 0) + 1;
            neutralColumn[x] = (neutralColumn[x] ?? 0) + 1;
          }
        }
      }
      const rows = neutralRow.flatMap((n, y) => (n >= w * 0.5 ? [y] : []));
      const columns = neutralColumn.flatMap((n, x) => (n >= h * 0.3 ? [x] : []));
      const plot: Rect = { left: 0, top: 0, right: w, bottom: h };
      const firstRow = rows[0] ?? 0;
      const lastRow = rows[rows.length - 1] ?? 0;
      if (lastRow - firstRow >= h * 0.3) {
        plot.top = Math.max(0, firstRow - 2);
        plot.bottom = Math.min(h, lastRow + 3);
      }
      const legend = Math.ceil(
        (legendHeight * h) / Math.max(1, canvas.getBoundingClientRect().height),
      );
      plot.top = Math.max(plot.top, legend);
      const firstColumn = columns[0] ?? 0;
      const lastColumn = columns[columns.length - 1] ?? 0;
      if (lastColumn - firstColumn >= w * 0.3) {
        plot.left = Math.max(0, firstColumn - 2);
        plot.right = Math.min(w, lastColumn + 3);
      }
      const colourAt = (x: number, y: number) => {
        const i = at(x, y);
        const [r, g, b, a] = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0, data[i + 3] ?? 0];
        return a > 128 && chroma(r, g, b) >= DATA_CHROMA ? [r, g, b] : null;
      };
      const dataAt = (x: number, y: number) => colourAt(x, y) !== null;
      let values: number[] | number[][];
      if (kind === "bars") {
        const lengths: number[] = [];
        let run: number[] = [];
        const flush = () => {
          if (run.length >= 2)
            lengths.push([...run].sort((a, b) => a - b)[run.length >> 1] as number);
          run = [];
        };
        for (let y = plot.top; y < plot.bottom; y++) {
          let count = 0;
          for (let x = plot.left; x < plot.right; x++) if (dataAt(x, y)) count++;
          if (count >= 2) run.push(count);
          else flush();
        }
        flush();
        values = lengths;
      } else {
        const counts = new Map<string, number>();
        let total = 0;
        for (let y = plot.top; y < plot.bottom; y++) {
          for (let x = plot.left; x < plot.right; x++) {
            const colour = colourAt(x, y);
            if (!colour) continue;
            total++;
            const key = colour.map((c) => c >> 4).join(",");
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
        }
        const seeds: number[][] = [];
        for (const [key, count] of [...counts].sort((a, b) => b[1] - a[1])) {
          if (count < total * 0.03) break;
          const level = key.split(",").map(Number);
          if (
            seeds.some((seed) =>
              seed.every((c, i) => Math.abs((c >> 4) - (level[i] as number)) <= 1),
            )
          )
            continue;
          seeds.push(level.map((c) => c * 16 + 8));
        }
        const columnsBySeed = seeds.map(() => new Map<number, number[]>());
        for (let x = plot.left; x < plot.right; x++) {
          for (let y = plot.top; y < plot.bottom; y++) {
            const colour = colourAt(x, y);
            if (!colour) continue;
            let best = -1;
            let bestDistance = 40 ** 2;
            seeds.forEach((seed, i) => {
              const distance = seed.reduce((t, c, j) => t + (c - (colour[j] as number)) ** 2, 0);
              if (distance < bestDistance) {
                best = i;
                bestDistance = distance;
              }
            });
            if (best < 0) continue;
            const byColumn = columnsBySeed[best] as Map<number, number[]>;
            byColumn.set(x, [...(byColumn.get(x) ?? []), y]);
          }
        }
        values = columnsBySeed.flatMap((byColumn) => {
          const points: Point[] = [...byColumn].flatMap(([x, ys]): Point[] => {
            let best: number[] = [];
            let current: number[] = [];
            for (const y of ys) {
              if (current.length > 0 && y !== (current[current.length - 1] as number) + 1)
                current = [];
              current.push(y);
              if (current.length > best.length) best = current;
            }
            return best.length < 2
              ? []
              : [
                  [
                    x,
                    area
                      ? (best[0] as number)
                      : ((best[0] as number) + (best[best.length - 1] as number)) / 2,
                  ],
                ];
          });
          const xs = points.map(([x]) => x);
          const left = Math.min(...xs);
          const right = Math.max(...xs);
          if (xs.length === 0 || right - left < (plot.right - plot.left) * 0.5) return [];
          return [
            resample(
              points.filter(([x]) => x >= left + 2 && x <= right - 2),
              [left, right],
            ),
          ];
        });
        values = values.filter(
          (series, i) =>
            !values
              .slice(0, i)
              .some((other) =>
                (other as number[]).every(
                  (y, m) => Math.abs(y - ((series as number[])[m] as number)) <= 4,
                ),
              ),
        );
      }
      cached.values = values;
      cached.plot = plot;
    }
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width / canvas.width;
    const scaleY = rect.height / canvas.height;
    const plotRect = {
      left: rect.left + cached.plot.left * scaleX,
      right: rect.left + cached.plot.right * scaleX,
      top: rect.top + cached.plot.top * scaleY,
      bottom: rect.top + cached.plot.bottom * scaleY,
    };
    return { values: cached.values, visible: inViewport(plotRect), hash, since: cached.since };
  };

  const track = (state: State, element: Element) => {
    if (element === state.element) return;
    state.observer?.disconnect();
    state.element = element;
    state.mutations++;
    state.observer = new MutationObserver(() => {
      state.mutations++;
    });
    state.observer.observe(element, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  };
  const text = (element: Element) => (element.textContent ?? "").replace(/\s+/g, " ").trim();

  const read = (state: State): Reading | null => {
    const { visual } = state;
    const element = pick(visual.selector, visual.index);
    if (!element) return null;
    track(state, element);
    const expectation = (phase === "load" ? input.load : input.filtered)[visual.name] ?? {};
    const visible = inViewport(element.getBoundingClientRect());
    if (visual.kind === "number") {
      const shown = text(element);
      const parsed = parse(shown);
      if (!parsed) return null;
      const matches =
        expectation.number === undefined ||
        Math.abs(parsed.value - expectation.number) <= parsed.tolerance;
      return { signature: `${shown}:${state.mutations}`, matches, visible };
    }
    if (visual.kind === "table") {
      const rows = [...element.querySelectorAll(visual.rows ?? "tbody tr")].filter(laidOut);
      if (
        rows.length < TABLE_ROWS ||
        !rows.slice(0, TABLE_ROWS).every((row) => /\d/.test(text(row)))
      )
        return null;
      const row = rows[0] as Element;
      const found = row.querySelectorAll(
        'th, td, [role="cell"], [role="gridcell"], [role="rowheader"]',
      );
      const cells = (found.length > 0 ? [...found] : [...row.children]).map(text);
      const expected = expectation.firstRow;
      const matches =
        expected === undefined ||
        ((cells[0] ?? "").startsWith(expected.label) &&
          expected.numbers.every((number, i) => {
            const parsed = parse(cells[i + 1] ?? "");
            return parsed !== null && Math.abs(parsed.value - number) <= parsed.tolerance;
          }));
      return {
        signature: `${cells.join("|")}:${rows.length}:${state.mutations}`,
        matches,
        visible,
      };
    }
    const kind = visual.kind;
    let chart: { values: number[] | number[][]; visible: boolean; since?: number };
    let signature: string;
    if (visual.canvas) {
      const canvas =
        element instanceof HTMLCanvasElement ? element : element.querySelector("canvas");
      if (!(canvas instanceof HTMLCanvasElement) || !laidOut(canvas)) return null;
      const result = canvasChart(canvas, kind, visual.legendHeight ?? 0, visual.area === true);
      if (!result) return null;
      if (result.values === null) return { signature: result.hash, matches: false, visible: false };
      chart = { values: result.values, visible: result.visible, since: result.since };
      signature = result.hash;
    } else {
      chart = svgChart(element, kind);
      signature = `${JSON.stringify(chart.values.map((v) => (Array.isArray(v) ? v.map(Math.round) : Math.round(v))))}:${state.mutations}`;
    }
    if (chart.values.length === 0) return null;
    const matches =
      kind === "bars"
        ? expectation.bars === undefined || barsMatch(chart.values as number[], expectation.bars)
        : expectation.stacked !== undefined
          ? stackedMatch(chart.values as number[][], expectation.stacked)
          : expectation.series === undefined ||
            seriesMatch(chart.values as number[][], expectation.series);
    return { signature, matches, visible: chart.visible, since: chart.since };
  };

  const tick = (now: number) => {
    for (const state of states) {
      const reading = read(state);
      if (reading === null || !reading.matches) {
        state.readySince = null;
        state.visibleSince = null;
      } else {
        const since = Math.max(reading.since ?? now, armedAt ?? 0);
        state.readySince ??= since;
        state.visibleSince = reading.visible ? (state.visibleSince ?? since) : null;
      }
      const signature = reading?.signature ?? "";
      if (signature !== state.signature) {
        state.signature = signature;
        state.lastChange = now;
        if (startedAt !== null && now >= startedAt && state.changedAt === null)
          state.changedAt = now;
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  const isSettled = (quietMs: number, now: number) =>
    startedAt !== null &&
    now - startedAt >= quietMs &&
    states.every((s) => s.readySince !== null && now - s.lastChange >= quietMs);
  const settledAt = () =>
    Math.max(startedAt ?? 0, ...states.map((s) => Math.max(s.lastChange, s.readySince ?? 0)));

  window.__bench = {
    result: () => ({
      fcp,
      lcp,
      longTaskMs,
      visuals: states.map((s) => ({
        name: s.visual.name,
        readyAt: s.readySince,
        visibleAt: s.visibleSince,
        changedAt: s.changedAt,
      })),
      interaction: {
        startedAt,
        settledAt: isSettled(0, performance.now()) ? settledAt() : null,
        maxEventDuration,
        longTaskMs: interactionLongTaskMs,
      },
      inlineScripts: [...document.querySelectorAll("script:not([src])")]
        .filter((script) =>
          ["", "module", "text/javascript", "application/javascript"].includes(
            script.getAttribute("type") ?? "",
          ),
        )
        .map((script) => script.textContent ?? "")
        .join("\n"),
    }),
    arm: () => {
      armedAt = performance.now();
      phase = "filtered";
      for (const state of states) {
        state.readySince = null;
        state.visibleSince = null;
      }
    },
    allReady: () => states.every((s) => s.readySince !== null),
    settled: (quietMs: number) => isSettled(quietMs, performance.now()),
  };
}
