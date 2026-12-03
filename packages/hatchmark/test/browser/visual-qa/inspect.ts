/// <reference lib="dom" />
export type Rule = "overflow" | "collision" | "small" | "contrast";

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Finding {
  rule: Rule;
  text: string;
  box: Box;
  other?: Box;
  detail: string;
  measure?: number;
  scope?: string;
}

export interface Limits {
  minSize: number;
  clipSlack: number;
  overlap: number;
  labelGap: number;
}

export interface TextItem {
  text: string;
  svg: boolean;
  element: number;
  box: Box;
  ink: Box;
  visible: Box | null;
  size: number;
  bold: boolean;
  disabled: boolean;
  halo: boolean;
  scope: string;
  color: [number, number, number, number];
}

const SKIP = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "TITLE", "DESC", "OPTION"]);
const MARKS = "rect,circle,ellipse,path,line,polyline,polygon";

function scopeOf(element: Element): string {
  const card = element.closest(".hm-card");
  const tiles = element.closest(".hm-map-tiles") ? " hm-map-tiles" : "";
  return `${element.closest("svg") ? "svg" : "html"} ${card ? card.className : "page"}${tiles}`;
}

const canvas = document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D;
const elementIds = new Map<Element, number>();
const elements: Element[] = [];

const page = (r: DOMRect): Box => ({
  left: r.left + scrollX,
  top: r.top + scrollY,
  right: r.right + scrollX,
  bottom: r.bottom + scrollY,
});

const width = (b: Box) => b.right - b.left;
const height = (b: Box) => b.bottom - b.top;
const overlapX = (a: Box, b: Box) => Math.min(a.right, b.right) - Math.max(a.left, b.left);
const overlapY = (a: Box, b: Box) => Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);

function idOf(element: Element): number {
  let id = elementIds.get(element);
  if (id === undefined) {
    id = elements.length;
    elementIds.set(element, id);
    elements.push(element);
  }
  return id;
}

function parseColor(value: string): [number, number, number, number] {
  canvas.fillStyle = "#000";
  canvas.fillStyle = value;
  const probe = canvas.fillStyle;
  if (probe.startsWith("#")) {
    const n = Number.parseInt(probe.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const parts = probe.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 0];
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
}

function opacity(element: Element): number {
  let total = 1;
  for (let e: Element | null = element; e; e = e.parentElement) {
    total *= Number(getComputedStyle(e).opacity);
  }
  return total;
}

function hidden(element: Element): boolean {
  if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return true;
  for (let e: Element | null = element; e; e = e.parentElement) {
    const r = e.getBoundingClientRect();
    const style = getComputedStyle(e);
    if (style.overflow !== "visible" && r.width <= 1 && r.height <= 1) return true;
    if (style.clip.startsWith("rect(0")) return true;
  }
  return false;
}

function metrics(style: CSSStyleDeclaration, text: string, size = style.fontSize) {
  canvas.font = [style.fontStyle, style.fontWeight, size, style.fontFamily].join(" ");
  canvas.textAlign = "left";
  return canvas.measureText(text);
}

function inkOf(box: Box, m: TextMetrics, scale: number): Box {
  const cell = m.fontBoundingBoxAscent + m.fontBoundingBoxDescent;
  const top = box.top + (box.bottom - box.top - cell * scale) / 2;
  const baseline = top + m.fontBoundingBoxAscent * scale;
  return {
    left: Math.max(box.left, box.left - m.actualBoundingBoxLeft * scale),
    right: Math.min(box.right, box.left + m.actualBoundingBoxRight * scale),
    top: baseline - m.actualBoundingBoxAscent * scale,
    bottom: baseline + m.actualBoundingBoxDescent * scale,
  };
}

function svgItems(): TextItem[] {
  const items: TextItem[] = [];
  for (const text of document.querySelectorAll<SVGTextElement>("svg text")) {
    if (hidden(text)) continue;
    const lines = [...text.querySelectorAll<SVGTSpanElement>("tspan")].filter(
      (t) => t.hasAttribute("y") || t.hasAttribute("dy"),
    );
    for (const node of lines.length > 0 ? lines : [text]) {
      const content = (node.textContent ?? "").trim();
      if (!content) continue;
      const r = node.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const style = getComputedStyle(node);
      const { a = 1, b = 0, c = 0, d = 1 } = node.getScreenCTM() ?? {};
      const size = (Number.parseFloat(style.fontSize) * Math.abs(a * d - b * c)) / Math.hypot(a, b);
      const m = metrics(style, content, `${size}px`);
      const cell = m.fontBoundingBoxAscent + m.fontBoundingBoxDescent;
      const scale = r.height / cell;
      const box = page(r);
      const fill = parseColor(style.fill);
      fill[3] *= Number(style.fillOpacity) * opacity(node);
      items.push({
        text: content,
        svg: true,
        element: idOf(text),
        box,
        ink: inkOf(box, m, scale),
        visible: null,
        size,
        bold: Number(style.fontWeight) >= 700,
        disabled: false,
        scope: scopeOf(text),
        halo:
          style.stroke !== "none" &&
          parseColor(style.stroke)[3] * Number(style.strokeOpacity) > 0 &&
          Number.parseFloat(style.strokeWidth) >= 1,
        color: fill,
      });
    }
  }
  return items;
}

function htmlItems(): TextItem[] {
  const items: TextItem[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const content = (node.textContent ?? "").trim();
    const parent = node.parentElement;
    if (!content || !parent || parent.closest("svg") || SKIP.has(parent.tagName)) continue;
    if (parent.closest("details:not([open]) > :not(summary)")) continue;
    if (hidden(parent)) continue;
    const style = getComputedStyle(parent);
    const m = metrics(style, content);
    const color = parseColor(style.color);
    color[3] *= opacity(parent);
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) {
      if (r.width < 1 || r.height < 1) continue;
      const box = page(r);
      const ink = inkOf(box, m, 1);
      items.push({
        text: content,
        svg: false,
        element: idOf(parent),
        box,
        ink: { ...ink, left: box.left, right: box.right },
        visible: null,
        size: Number.parseFloat(style.fontSize),
        bold: Number(style.fontWeight) >= 700,
        disabled: parent.closest(":disabled,[aria-disabled=true]") !== null,
        halo: false,
        scope: scopeOf(parent),
        color,
      });
    }
  }
  return items;
}

function intersect(a: Box, b: Box): Box | null {
  const box = {
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  };
  return box.right > box.left && box.bottom > box.top ? box : null;
}

function clipRect(e: Element): Box {
  const r = e.getBoundingClientRect();
  return page(
    new DOMRect(
      r.left + e.clientLeft,
      r.top + e.clientTop,
      e.clientWidth || r.width,
      e.clientHeight || r.height,
    ),
  );
}

function trim(box: Box, cover: Box): Box | null {
  const hit = intersect(box, cover);
  if (!hit) return box;
  const spans = width(hit) >= width(box) - 0.5;
  const fills = height(hit) >= height(box) - 0.5;
  if (spans && fills) return null;
  if (spans) {
    if (hit.top <= box.top + 0.5) return { ...box, top: hit.bottom };
    if (hit.bottom >= box.bottom - 0.5) return { ...box, bottom: hit.top };
  }
  if (fills) {
    if (hit.left <= box.left + 0.5) return { ...box, left: hit.right };
    if (hit.right >= box.right - 0.5) return { ...box, right: hit.left };
  }
  return box;
}

function visibleBox(item: TextItem, element: Element, sticky: Element[]): Box | null {
  let box: Box | null = item.ink;
  const html = item.svg ? (element.closest("svg") as Element) : element;
  if (item.svg) {
    let root = (element as SVGElement).ownerSVGElement;
    while (root?.ownerSVGElement) root = root.ownerSVGElement;
    if (root && getComputedStyle(root).overflow !== "visible")
      box = intersect(box, page(root.getBoundingClientRect()));
  }
  for (
    let e = html.parentElement;
    box && e && e !== document.documentElement;
    e = e.parentElement
  ) {
    const style = getComputedStyle(e);
    if (style.overflowX !== "visible" || style.overflowY !== "visible") {
      const clip = clipRect(e);
      box = intersect(box, {
        left: style.overflowX === "visible" ? -Infinity : clip.left,
        right: style.overflowX === "visible" ? Infinity : clip.right,
        top: style.overflowY === "visible" ? -Infinity : clip.top,
        bottom: style.overflowY === "visible" ? Infinity : clip.bottom,
      });
    }
  }
  if (!item.svg && box) {
    const style = getComputedStyle(element);
    if (style.overflowX !== "visible") box = intersect(box, clipRect(element));
  }
  for (const cover of sticky) {
    if (!box) break;
    if (cover.contains(element)) continue;
    box = trim(box, page(cover.getBoundingClientRect()));
  }
  return box;
}

function collect(): TextItem[] {
  const items = [...svgItems(), ...htmlItems()];
  const sticky = [...document.querySelectorAll("body *")].filter(
    (e) => getComputedStyle(e).position === "sticky",
  );
  for (const item of items) item.visible = visibleBox(item, elementOf(item), sticky);
  return items;
}

function elementOf(item: TextItem): Element {
  return elements[item.element] as Element;
}

function clipped(item: TextItem, slack: number): Finding | undefined {
  const element = elementOf(item);
  const ink = item.ink;
  const outside = (clip: Box, x: boolean, y: boolean) =>
    (x && (ink.left < clip.left - slack || ink.right > clip.right + slack)) ||
    (y && (ink.top < clip.top - slack || ink.bottom > clip.bottom + slack));
  if (item.svg) {
    const svg = (element as SVGElement).ownerSVGElement;
    let root: SVGSVGElement | null = svg;
    while (root?.ownerSVGElement) root = root.ownerSVGElement;
    if (root && getComputedStyle(root).overflow !== "visible") {
      const clip = page(root.getBoundingClientRect());
      if (outside(clip, true, true)) {
        return {
          rule: "overflow",
          text: item.text,
          box: ink,
          other: clip,
          detail: "clipped by its chart",
        };
      }
    }
  }
  const html = item.svg ? (element.closest("svg") as Element).parentElement : element;
  let truncates = false;
  for (let e: Element | null = html; e && e !== document.documentElement; e = e.parentElement) {
    const style = getComputedStyle(e);
    if (style.textOverflow === "ellipsis" || style.webkitLineClamp !== "none") truncates = true;
    const x = style.overflowX;
    const y = style.overflowY;
    const scrolls = (v: string) => v === "auto" || v === "scroll";
    if (scrolls(x) || scrolls(y)) break;
    const clipX = x !== "visible" && !scrolls(x);
    const clipY = y !== "visible" && !scrolls(y);
    if (!clipX && !clipY) continue;
    const r = e.getBoundingClientRect();
    const clip = page(
      new DOMRect(
        r.left + e.clientLeft,
        r.top + e.clientTop,
        e.clientWidth || r.width,
        e.clientHeight || r.height,
      ),
    );
    if (outside(clip, clipX && !truncates, clipY && !truncates)) {
      return {
        rule: "overflow",
        text: item.text,
        box: ink,
        other: clip,
        detail: `clipped by ${describe(e)}`,
      };
    }
  }
  const block = blockOf(html as Element);
  if (block && !item.svg && !truncates) {
    const box = page(block.getBoundingClientRect());
    if (outside(box, true, false)) {
      return {
        rule: "overflow",
        text: item.text,
        box: ink,
        other: box,
        detail: `overflows ${describe(block)}`,
      };
    }
  }
  if (ink.right > document.documentElement.clientWidth + scrollX + slack || ink.left < -slack) {
    if (!scrollableAncestor(html as Element)) {
      return { rule: "overflow", text: item.text, box: ink, detail: "runs off the page" };
    }
  }
  return undefined;
}

function scrollableAncestor(element: Element): boolean {
  for (let e: Element | null = element; e && e !== document.documentElement; e = e.parentElement) {
    const x = getComputedStyle(e).overflowX;
    if ((x === "auto" || x === "scroll") && e.scrollWidth > e.clientWidth) return true;
  }
  return false;
}

function blockOf(element: Element): Element | null {
  for (let e: Element | null = element; e; e = e.parentElement) {
    const display = getComputedStyle(e).display;
    if (!display.startsWith("inline") && display !== "contents") return e;
  }
  return null;
}

function describe(e: Element): string {
  const cls = typeof e.className === "string" && e.className ? `.${e.className.split(" ")[0]}` : "";
  return e.tagName.toLowerCase() + cls;
}

function textCollisions(items: TextItem[], limits: Limits): Finding[] {
  const found: Finding[] = [];
  const sorted = items
    .filter((i) => i.visible)
    .map((i) => ({ ...i, ink: i.visible as Box }))
    .sort((a, b) => a.ink.left - b.ink.left);
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i] as TextItem;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j] as TextItem;
      if (b.ink.left > a.ink.right + limits.labelGap) break;
      if (a.element === b.element) continue;
      const x = overlapX(a.ink, b.ink);
      const y = overlapY(a.ink, b.ink);
      const overlapping = x > limits.overlap && y > limits.overlap;
      const crowded = a.svg && b.svg && x > 0 && y > -limits.labelGap && !overlapping;
      if (!overlapping && !crowded) continue;
      found.push({
        rule: "collision",
        text: `${a.text} / ${b.text}`,
        box: a.ink,
        other: b.ink,
        detail: overlapping
          ? `labels overlap by ${x.toFixed(1)}x${y.toFixed(1)}px`
          : `labels ${(-y).toFixed(1)}px apart`,
        measure: overlapping ? -Math.min(x, y) : -y,
        scope: a.scope === b.scope ? a.scope : `${a.scope} | ${b.scope}`,
      });
    }
  }
  return found;
}

function markCollisions(items: TextItem[], limits: Limits): Finding[] {
  const found: Finding[] = [];
  const marks = [...document.querySelectorAll<SVGGeometryElement>(MARKS)].filter((m) => {
    if (m.closest("defs,clipPath,mask,pattern,marker,symbol,text")) return false;
    return !hidden(m);
  });
  const svgTexts = items
    .filter((i) => i.svg && i.visible)
    .map((i) => ({ ...i, ink: i.visible as Box }));
  for (const mark of marks) {
    const style = getComputedStyle(mark);
    const fill =
      style.fill !== "none" &&
      parseColor(style.fill)[3] * Number(style.fillOpacity) * opacity(mark) >= 0.5;
    const stroke =
      style.stroke !== "none" &&
      parseColor(style.stroke)[3] * Number(style.strokeOpacity) > 0 &&
      Number.parseFloat(style.strokeWidth) > 0;
    const solid = mark.tagName !== "path" && mark.tagName !== "polygon";
    if (!(fill && solid) && !(stroke && !fill)) continue;
    const r = mark.getBoundingClientRect();
    const reach = stroke ? Number.parseFloat(style.strokeWidth) / 2 : 0;
    const box = page(
      new DOMRect(r.left - reach, r.top - reach, r.width + 2 * reach, r.height + 2 * reach),
    );
    const ctm = mark.getScreenCTM();
    if (!ctm) continue;
    const inverse = ctm.inverse();
    for (const item of svgTexts) {
      if (item.halo && !fill) continue;
      const ink = item.ink;
      if (overlapX(ink, box) <= 0 || overlapY(ink, box) <= 0) continue;
      let hits = 0;
      let total = 0;
      const inset = limits.overlap;
      for (let gx = 0; gx <= 6; gx++) {
        for (let gy = 0; gy <= 2; gy++) {
          const px = ink.left + inset + ((width(ink) - 2 * inset) * gx) / 6 - scrollX;
          const py = ink.top + inset + ((height(ink) - 2 * inset) * gy) / 2 - scrollY;
          const p = new DOMPoint(px, py).matrixTransform(inverse);
          total++;
          if (fill ? mark.isPointInFill(p) : mark.isPointInStroke(p)) hits++;
        }
      }
      if (hits === 0 || (fill && hits === total)) continue;
      found.push({
        rule: "collision",
        text: item.text,
        box: ink,
        other: box,
        detail: (fill ? "label straddles a " : "a line crosses the label: ") + mark.tagName,
        scope: item.scope,
      });
    }
  }
  return found;
}

export function inspect(limits: Limits): { items: TextItem[]; findings: Finding[] } {
  elementIds.clear();
  elements.length = 0;
  const items = collect();
  const findings: Finding[] = [];
  for (const item of items) {
    const clip = clipped(item, limits.clipSlack);
    if (clip) findings.push({ ...clip, scope: item.scope });
    if (item.visible && item.size < limits.minSize - 0.01) {
      findings.push({
        rule: "small",
        text: item.text,
        box: item.ink,
        detail: `${item.size.toFixed(1)}px type`,
        measure: item.size,
        scope: item.scope,
      });
    }
  }
  findings.push(...textCollisions(items, limits), ...markCollisions(items, limits));
  return { items, findings };
}

function luminance([r, g, b]: number[]): number {
  const channel = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * channel(r as number) + 0.7152 * channel(g as number) + 0.0722 * channel(b as number)
  );
}

function contrastRatio(a: number[], b: number[]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

export async function contrast(items: TextItem[], png: string): Promise<Finding[]> {
  const image = new Image();
  image.src = `data:image/png;base64,${png}`;
  await image.decode();
  const surface = document.createElement("canvas");
  surface.width = image.naturalWidth;
  surface.height = image.naturalHeight;
  const ctx = surface.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D;
  ctx.drawImage(image, 0, 0);
  const found: Finding[] = [];
  for (const item of items) {
    if (item.disabled || !item.visible) continue;
    const left = Math.max(0, Math.floor(item.visible.left));
    const top = Math.max(0, Math.floor(item.visible.top));
    const right = Math.min(surface.width, Math.ceil(item.visible.right));
    const bottom = Math.min(surface.height, Math.ceil(item.visible.bottom));
    if (right <= left || bottom <= top) continue;
    const { data } = ctx.getImageData(left, top, right - left, bottom - top);
    const [r, g, b, a] = item.color;
    const ratios: number[] = [];
    for (let i = 0; i < data.length; i += 4) {
      const bg = [data[i] as number, data[i + 1] as number, data[i + 2] as number];
      const fg = [
        r * a + (bg[0] as number) * (1 - a),
        g * a + (bg[1] as number) * (1 - a),
        b * a + (bg[2] as number) * (1 - a),
      ];
      ratios.push(contrastRatio(fg, bg));
    }
    ratios.sort((x, y) => x - y);
    const median = ratios[Math.floor(ratios.length / 2)] as number;
    const large = item.size >= 24 || (item.size >= 18.66 && item.bold);
    const needed = large ? 3 : 4.5;
    if (median < needed - 0.005) {
      found.push({
        rule: "contrast",
        text: item.text,
        box: item.ink,
        detail: `${median.toFixed(2)}:1, needs ${needed}:1`,
        measure: median,
        scope: item.scope,
      });
    }
  }
  return found;
}

export async function crops(png: string, findings: Finding[], pad: number): Promise<string[]> {
  const image = new Image();
  image.src = `data:image/png;base64,${png}`;
  await image.decode();
  return findings.map((f) => {
    const boxes = f.other ? [f.box, f.other] : [f.box];
    const focus = f.other && f.rule === "collision" ? boxes : [f.box];
    const left = Math.max(0, Math.min(...focus.map((b) => b.left)) - pad);
    const top = Math.max(0, Math.min(...focus.map((b) => b.top)) - pad);
    const right = Math.min(image.naturalWidth, Math.max(...focus.map((b) => b.right)) + pad);
    const bottom = Math.min(image.naturalHeight, Math.max(...focus.map((b) => b.bottom)) + pad);
    const tile = document.createElement("canvas");
    tile.width = Math.max(1, Math.round(right - left));
    tile.height = Math.max(1, Math.round(bottom - top));
    const ctx = tile.getContext("2d") as CanvasRenderingContext2D;
    ctx.drawImage(image, -left, -top);
    ctx.lineWidth = 1.5;
    boxes.forEach((b, i) => {
      ctx.strokeStyle = i === 0 ? "#e5004c" : "#0a6cff";
      ctx.strokeRect(
        b.left - left - 1,
        b.top - top - 1,
        b.right - b.left + 2,
        b.bottom - b.top + 2,
      );
    });
    return tile.toDataURL("image/png");
  });
}

export interface Mark {
  box: Box;
  color: [number, number, number, number];
  label: string;
  scope: string;
}

const hex = ([r, g, b]: number[]) =>
  `#${[r, g, b]
    .map((v) =>
      Math.round(v as number)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;

const palettes = new Map<string, Map<string, string>>();

function series(style: CSSStyleDeclaration): Map<string, string> {
  const values: string[] = [];
  for (let i = 1; i <= 24; i++) values.push(style.getPropertyValue(`--hm-c${i}`).trim());
  const id = values.join("|");
  let colors = palettes.get(id);
  if (!colors) {
    colors = new Map();
    for (const [i, value] of values.entries()) {
      if (value) colors.set(hex(parseColor(value)), `c${i + 1}`);
    }
    palettes.set(id, colors);
  }
  return colors;
}

export function marks(): Mark[] {
  const found: Mark[] = [];
  const add = (
    element: Element,
    style: CSSStyleDeclaration,
    value: string,
    alpha: number,
    reach: number,
  ) => {
    const color = parseColor(value);
    color[3] *= alpha * opacity(element);
    const key = series(style).get(hex(color));
    if (!key || color[3] < 0.5) return;
    const r = element.getBoundingClientRect();
    if (r.width + 2 * reach <= 0 || r.height + 2 * reach <= 0) return;
    element.classList.add("hm-qa-mark");
    found.push({
      box: page(
        new DOMRect(r.left - reach, r.top - reach, r.width + 2 * reach, r.height + 2 * reach),
      ),
      color,
      label: `series colour ${key} ${hex(color)}`,
      scope: scopeOf(element),
    });
  };
  for (const mark of document.querySelectorAll<SVGGeometryElement>(MARKS)) {
    if (mark.closest("defs,clipPath,mask,pattern,marker,symbol,text") || hidden(mark)) continue;
    const style = getComputedStyle(mark);
    const stroked = style.stroke !== "none" && Number.parseFloat(style.strokeWidth) > 0;
    const outlined =
      stroked &&
      parseColor(style.stroke)[3] * Number(style.strokeOpacity) * opacity(mark) >= 1 &&
      hex(parseColor(style.stroke)) === hex(parseColor(style.fill)) &&
      series(style).has(hex(parseColor(style.stroke)));
    if (!outlined && style.fill !== "none" && !style.fill.startsWith("url"))
      add(mark, style, style.fill, Number(style.fillOpacity), 0);
    else if (stroked) {
      const scale =
        style.vectorEffect === "non-scaling-stroke"
          ? 1
          : Math.hypot(mark.getScreenCTM()?.a ?? 1, mark.getScreenCTM()?.b ?? 0);
      add(
        mark,
        style,
        style.stroke,
        Number(style.strokeOpacity),
        (Number.parseFloat(style.strokeWidth) * scale) / 2,
      );
    }
  }
  for (const element of document.querySelectorAll<HTMLElement>("body *")) {
    if (element.closest("svg")) continue;
    const style = getComputedStyle(element);
    if (parseColor(style.backgroundColor)[3] === 0 || hidden(element)) continue;
    add(element, style, style.backgroundColor, 1, 0);
  }
  return found;
}

function median(ctx: CanvasRenderingContext2D, box: Box): number[] | undefined {
  const left = Math.max(0, Math.floor(box.left));
  const top = Math.max(0, Math.floor(box.top));
  const right = Math.min(ctx.canvas.width, Math.ceil(box.right));
  const bottom = Math.min(ctx.canvas.height, Math.ceil(box.bottom));
  if (right <= left || bottom <= top) return undefined;
  const { data } = ctx.getImageData(left, top, right - left, bottom - top);
  const pixels: number[][] = [];
  for (let i = 0; i < data.length; i += 4)
    pixels.push([data[i] as number, data[i + 1] as number, data[i + 2] as number]);
  pixels.sort((a, b) => luminance(a) - luminance(b));
  return pixels[Math.floor(pixels.length / 2)];
}

async function surface(png: string): Promise<CanvasRenderingContext2D> {
  const image = new Image();
  image.src = `data:image/png;base64,${png}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D;
  ctx.drawImage(image, 0, 0);
  return ctx;
}

const over = ([r, g, b, a]: number[], bg: number[]) => [
  (r as number) * (a as number) + (bg[0] as number) * (1 - (a as number)),
  (g as number) * (a as number) + (bg[1] as number) * (1 - (a as number)),
  (b as number) * (a as number) + (bg[2] as number) * (1 - (a as number)),
];

export async function markContrast(list: Mark[], png: string): Promise<Finding[]> {
  const ctx = await surface(png);
  const seen = new Map<string, Finding>();
  for (const mark of list) {
    const ground = median(ctx, mark.box);
    if (!ground) continue;
    const ratio = contrastRatio(over(mark.color, ground), ground);
    if (ratio >= 3 - 0.005) continue;
    const key = `${mark.label} on ${hex(ground)}`;
    if ((seen.get(key)?.measure ?? Number.POSITIVE_INFINITY) > ratio) {
      seen.set(key, {
        rule: "contrast",
        text: mark.label,
        box: mark.box,
        detail: `${ratio.toFixed(2)}:1 against ${hex(ground)}, needs 3:1`,
        measure: ratio,
        scope: mark.scope,
      });
    }
  }
  return [...seen.values()];
}

export function showMarks(): void {
  document.getElementById("hm-qa-marks")?.remove();
}

export function hideMarks(): void {
  const style = document.createElement("style");
  style.id = "hm-qa-marks";
  style.textContent = ".hm-qa-mark{visibility:hidden!important}";
  document.head.append(style);
}

export interface Ring {
  id: string;
  name: string;
  box: Box;
  band: Box;
  color: [number, number, number, number];
}

export function focusRing(): Ring | undefined {
  const element = document.activeElement;
  if (!element || element === document.body) return undefined;
  const style = getComputedStyle(element);
  const width = Number.parseFloat(style.outlineWidth);
  if (style.outlineStyle === "none" || !(width > 0)) return undefined;
  const offset = Number.parseFloat(style.outlineOffset) || 0;
  const box = page(element.getBoundingClientRect());
  if (!element.hasAttribute("data-hm-qa-focus")) {
    element.setAttribute(
      "data-hm-qa-focus",
      String(document.querySelectorAll("[data-hm-qa-focus]").length),
    );
  }
  const grow = (b: Box, by: number): Box => ({
    left: b.left - by,
    top: b.top - by,
    right: b.right + by,
    bottom: b.bottom + by,
  });
  const name = (element.getAttribute("aria-label") ?? element.textContent ?? element.tagName)
    .trim()
    .slice(0, 60);
  return {
    id: element.getAttribute("data-hm-qa-focus") as string,
    name: `focus ring on ${name || element.tagName.toLowerCase()}`,
    box: grow(box, offset + width),
    band: {
      ...grow(box, offset + width + 2),
      top: box.top - offset - width - 2,
      bottom: box.top - offset - width,
    },
    color: parseColor(style.outlineColor),
  };
}

export async function ringContrast(rings: Ring[], png: string): Promise<Finding[]> {
  const ctx = await surface(png);
  const found: Finding[] = [];
  for (const ring of rings) {
    const ground = median(ctx, ring.band);
    if (!ground) continue;
    const ratio = contrastRatio(over(ring.color, ground), ground);
    if (ratio < 3 - 0.005) {
      found.push({
        rule: "contrast",
        text: ring.name,
        box: ring.box,
        detail: `${ratio.toFixed(2)}:1 against ${hex(ground)}, needs 3:1`,
        measure: ratio,
        scope: "focus",
      });
    }
  }
  return found;
}

export function hideText(): void {
  const style = document.createElement("style");
  style.id = "hm-qa-hide";
  style.textContent =
    "*,*::before,*::after{-webkit-text-fill-color:transparent!important;caret-color:transparent!important}*::placeholder{color:transparent!important}svg text,svg tspan{fill:transparent!important}";
  document.head.append(style);
}

export function showText(): void {
  document.getElementById("hm-qa-hide")?.remove();
}
