const parsed = new WeakMap<Element, number[][]>();

export function scatterPoints(svg: Element): number[][] {
  const known = parsed.get(svg);
  if (known) return known;
  const points = (svg.getAttribute("data-hm-pts") ?? "")
    .split(",")
    .filter((p) => p !== "")
    .map((p) => p.split(" ").map(Number));
  parsed.set(svg, points);
  return points;
}

const PRINT_SCALE = 4;
const MARK_FILL = 0.7;
const LARGE_EDGE_RADIUS = 6;
const canvases = new Map<HTMLCanvasElement, (number | undefined)[]>();
const drawnRatio = new WeakMap<HTMLCanvasElement, number>();
let printing = false;
let watching: ResizeObserver | undefined;

const cssVar = (key: string) => `--hm-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

function draw(canvas: HTMLCanvasElement, colors: (number | undefined)[]): void {
  const svg = canvas.parentElement?.querySelector<SVGSVGElement>("svg[data-hm-kind]");
  if (!svg) return;
  const { width, height } = svg.getBoundingClientRect();
  if (width === 0 || height === 0) return;
  const scale =
    printing || matchMedia("print").matches ? PRINT_SCALE : Math.max(2, devicePixelRatio);
  drawnRatio.set(canvas, devicePixelRatio);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const g = canvas.getContext("2d");
  if (!g) return;
  const view = svg.viewBox.baseVal;
  g.setTransform(canvas.width / view.width, 0, 0, canvas.height / view.height, 0, 0);
  const style = getComputedStyle(svg);
  const color = (key: string) => style.getPropertyValue(cssVar(key)).trim();
  const edge = color("card");
  const fills = new Map<number, string>();
  const fill = (slot: number) => {
    let value = fills.get(slot);
    if (value === undefined) {
      value = color(slot === 0 ? "context" : `c${slot}`);
      fills.set(slot, value);
    }
    return value;
  };
  const dense = Number(svg.getAttribute("data-hm-fill") ?? MARK_FILL);
  const solo = new Set(
    (svg.getAttribute("data-hm-solo") ?? "").split(" ").filter(Boolean).map(Number),
  );
  const edges = svg.getAttribute("data-hm-edge") ?? "series";
  const order = scatterPoints(svg)
    .map(([cx = 0, cy = 0, radius = 0, z = 0], k) => ({
      cx,
      cy,
      radius,
      z,
      slot: colors[k] ?? 1,
      alpha: solo.has(k) ? MARK_FILL : dense,
    }))
    .sort((a, b) => a.z - b.z);
  g.strokeStyle = edge;
  for (const p of order) {
    g.beginPath();
    g.arc(p.cx, p.cy, p.radius, 0, 2 * Math.PI);
    if (edges === "series") {
      g.globalAlpha = 1;
      g.lineWidth = 3;
      g.stroke();
    }
    g.globalAlpha = p.alpha;
    g.fillStyle = fill(p.slot);
    g.fill();
    if (edges === "series") {
      g.globalAlpha = 1;
      g.lineWidth = 1;
      g.strokeStyle = fill(p.slot);
      g.stroke();
      g.strokeStyle = edge;
    } else if (edges === "large" && p.radius >= LARGE_EDGE_RADIUS) {
      g.globalAlpha = 0.6;
      g.lineWidth = 0.5;
      g.stroke();
    }
  }
}

function forgetDetached(): void {
  for (const canvas of canvases.keys()) {
    if (canvas.isConnected) continue;
    canvas.width = 0;
    canvas.height = 0;
    canvases.delete(canvas);
    watching?.unobserve(canvas);
  }
}

export function redrawAll(): void {
  forgetDetached();
  for (const [canvas, colors] of canvases) draw(canvas, colors);
}

function watch(): ResizeObserver {
  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const canvas = entry.target as HTMLCanvasElement;
      const colors = canvases.get(canvas);
      if (colors) draw(canvas, colors);
    }
  });
  new MutationObserver(redrawAll).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "class", "style"],
  });
  for (const query of ["(prefers-color-scheme: dark)", "print"]) {
    matchMedia(query).addEventListener("change", redrawAll);
  }
  setInterval(() => {
    forgetDetached();
    for (const [canvas, colors] of canvases) {
      if (drawnRatio.get(canvas) !== devicePixelRatio) draw(canvas, colors);
    }
  }, 1000);
  window.addEventListener("beforeprint", () => {
    printing = true;
    redrawAll();
  });
  window.addEventListener("afterprint", () => {
    printing = false;
    redrawAll();
  });
  return observer;
}

export function attachMarks(
  figure: HTMLElement,
  colors: number[] | undefined,
  signal: AbortSignal,
): void {
  forgetDetached();
  for (const canvas of figure.querySelectorAll<HTMLCanvasElement>("canvas.hm-marks")) {
    watching ??= watch();
    canvases.set(canvas, colors ?? []);
    try {
      watching.observe(canvas, { box: "device-pixel-content-box" });
    } catch {
      watching.observe(canvas);
    }
    draw(canvas, colors ?? []);
    signal.addEventListener(
      "abort",
      () => {
        canvases.delete(canvas);
        watching?.unobserve(canvas);
      },
      { once: true },
    );
  }
}
