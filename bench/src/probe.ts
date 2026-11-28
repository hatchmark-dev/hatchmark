export type VisualKind = "number" | "line" | "bars" | "canvas" | "table";

export interface Visual {
  name: string;
  kind: VisualKind;
  selector: string;
  index?: number;
  chart?: boolean;
  rows?: string;
}

export interface Expectation {
  number?: number;
  firstRow?: string;
}

export interface VisualTiming {
  name: string;
  readyAt: number | null;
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
  const BARS = 6;
  const TABLE_ROWS = 5;
  const CANVAS_INK = 0.03;
  type State = {
    visual: Visual;
    readySince: number | null;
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
  const painted = (mark: Element) => {
    if (mark.closest("defs, clipPath, mask, marker, pattern, symbol")) return false;
    if (!laidOut(mark)) return false;
    const style = getComputedStyle(mark);
    const fill = style.fill !== "none" && style.fillOpacity !== "0";
    const stroke =
      style.stroke !== "none" && style.strokeOpacity !== "0" && style.strokeWidth !== "0px";
    return fill || stroke;
  };
  const points = (mark: Element) => {
    if (mark instanceof SVGPolylineElement) return mark.points.numberOfItems;
    return (mark.getAttribute("d") ?? "").match(/[LlCcQqSsTtHhVv]/g)?.length ?? 0;
  };
  const canvasInk = (canvas: HTMLCanvasElement) => {
    if (!sampleContext || canvas.width === 0 || canvas.height === 0) return "";
    sampleContext.clearRect(0, 0, 32, 32);
    try {
      sampleContext.drawImage(canvas, 0, 0, 32, 32);
    } catch {
      return "";
    }
    const pixels = sampleContext.getImageData(0, 0, 32, 32).data;
    const counts = new Map<number, number>();
    for (let i = 0; i < pixels.length; i += 4) {
      const key =
        (((pixels[i] ?? 0) >> 3) << 15) |
        (((pixels[i + 1] ?? 0) >> 3) << 10) |
        (((pixels[i + 2] ?? 0) >> 3) << 5) |
        ((pixels[i + 3] ?? 0) >> 3);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const background = Math.max(...counts.values());
    const ink = (1024 - background) / 1024;
    if (ink < CANVAS_INK) return "";
    let hash = 0;
    for (let i = 0; i < pixels.length; i++) hash = (Math.imul(hash, 31) + (pixels[i] ?? 0)) | 0;
    return String(hash);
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

  const read = (state: State): string | null => {
    const { visual } = state;
    const element = pick(visual.selector, visual.index);
    if (!element) return null;
    track(state, element);
    const expectation = (phase === "load" ? input.load : input.filtered)[visual.name];
    if (visual.kind === "number") {
      const shown = text(element);
      const parsed = parse(shown);
      if (!parsed) return null;
      if (
        expectation?.number !== undefined &&
        Math.abs(parsed.value - expectation.number) > parsed.tolerance
      ) {
        return null;
      }
      return `${shown}:${state.mutations}`;
    }
    if (visual.kind === "table") {
      const rows = [...element.querySelectorAll(visual.rows ?? "tbody tr")].filter(laidOut);
      if (
        rows.length < TABLE_ROWS ||
        !rows.slice(0, TABLE_ROWS).every((row) => /\d/.test(text(row)))
      )
        return null;
      const first = text(rows[0] as Element);
      if (expectation?.firstRow !== undefined && !first.startsWith(expectation.firstRow))
        return null;
      return [first, rows.length, state.mutations].join(":");
    }
    if (visual.kind === "canvas") {
      const canvases = [
        ...(element instanceof HTMLCanvasElement ? [element] : element.querySelectorAll("canvas")),
      ].filter((c): c is HTMLCanvasElement => c instanceof HTMLCanvasElement && laidOut(c));
      const inks = canvases.map(canvasInk);
      return inks.some((ink) => ink !== "") ? inks.join("|") : null;
    }
    const marks = [...element.querySelectorAll("path, rect, polyline")].filter(painted);
    if (visual.kind === "line") {
      const lines = marks.filter((mark) => points(mark) >= LINE_POINTS);
      return lines.length > 0 ? `${lines.length}:${state.mutations}` : null;
    }
    const box = element.getBoundingClientRect();
    const bars = marks.filter((mark) => {
      const rect = mark.getBoundingClientRect();
      return rect.width * rect.height < (box.width * box.height) / 2 && points(mark) <= 8;
    });
    return bars.length >= BARS ? `${bars.length}:${state.mutations}` : null;
  };

  const tick = (now: number) => {
    for (const state of states) {
      const signature = read(state);
      if (signature === null) {
        state.readySince = null;
        continue;
      }
      if (state.readySince === null) state.readySince = now;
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
    states.every(
      (s) => s.readySince !== null && s.changedAt !== null && now - s.lastChange >= quietMs,
    );

  window.__bench = {
    result: () => ({
      fcp,
      lcp,
      longTaskMs,
      visuals: states.map((s) => ({
        name: s.visual.name,
        readyAt: s.readySince,
        changedAt: s.changedAt,
      })),
      interaction: {
        startedAt,
        settledAt: isSettled(0, performance.now())
          ? Math.max(...states.map((s) => s.lastChange))
          : null,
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
    },
    allReady: () => states.every((s) => s.readySince !== null),
    settled: (quietMs: number) => isSettled(quietMs, performance.now()),
  };
}
