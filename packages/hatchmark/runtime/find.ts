interface Entry {
  label: string;
  group: string;
  href: string;
  current: boolean;
}

interface Hit {
  entry: Entry;
  score: number;
  label: Set<number>;
  group: Set<number>;
}

const fold = (text: string): string[] =>
  Array.from(text.normalize("NFC"), (c) => {
    const bare = Array.from(c.normalize("NFD").toLowerCase().replace(/\p{M}/gu, ""));
    return bare.length === 1 ? (bare[0] ?? c) : c.toLowerCase();
  });

const wordStart = (text: string[], at: number) =>
  at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1] ?? "");

function match(token: string[], text: string[]): { score: number; at: number[] } | undefined {
  let best: { score: number; at: number[] } | undefined;
  const [first = "", ...rest] = token;
  for (let start = text.indexOf(first); start !== -1; start = text.indexOf(first, start + 1)) {
    const at = [start];
    for (const c of rest) {
      const next = text.indexOf(c, (at.at(-1) ?? 0) + 1);
      if (next === -1) return best;
      at.push(next);
    }
    let score = -0.01 * start;
    at.forEach((p, k) => {
      score += 1 + (wordStart(text, p) ? 3 : 0);
      const prev = at[k - 1];
      if (prev !== undefined) score += p === prev + 1 ? 2 : -0.2 * Math.min(p - prev - 1, 5);
    });
    if (best === undefined || score > best.score) best = { score, at };
  }
  return best;
}

function rank(entries: Entry[], query: string): Hit[] {
  const tokens = fold(query)
    .join("")
    .split(/\s+/)
    .filter((t) => t !== "")
    .map((t) => Array.from(t));
  const hits: Hit[] = [];
  for (const entry of entries) {
    const label = fold(entry.label);
    const group = fold(entry.group);
    const hit: Hit = { entry, score: 0, label: new Set(), group: new Set() };
    const found = tokens.every((token) => {
      const inLabel = match(token, label);
      const inGroup = match(token, group);
      const useGroup =
        inGroup !== undefined && (inLabel === undefined || inGroup.score * 0.8 > inLabel.score);
      const chosen = useGroup ? inGroup : inLabel;
      if (chosen === undefined) return false;
      hit.score += useGroup ? chosen.score * 0.8 : chosen.score;
      for (const p of chosen.at) (useGroup ? hit.group : hit.label).add(p);
      return true;
    });
    if (found) hits.push(hit);
  }
  return hits.sort((a, b) => b.score - a.score);
}

function readEntries(list: Element): Entry[] {
  const entries: Entry[] = [];
  let group = "";
  for (const node of list.children) {
    if (node.classList.contains("hm-nav-group")) {
      group = node.textContent ?? "";
      continue;
    }
    for (const link of node.querySelectorAll<HTMLAnchorElement>("a")) {
      entries.push({
        label: link.textContent ?? "",
        group: node.hasAttribute("aria-labelledby") ? group : "",
        href: link.dataset.hmHref ?? link.getAttribute("href") ?? "",
        current: link.getAttribute("aria-current") === "page",
      });
    }
  }
  return entries;
}

function marked(doc: Document, className: string, text: string, at: Set<number>): HTMLSpanElement {
  const span = doc.createElement("span");
  span.className = className;
  Array.from(text.normalize("NFC")).forEach((c, i) => {
    const last = span.lastChild;
    const hit = at.has(i);
    if (hit && last instanceof HTMLElement) last.append(c);
    else if (!hit && last instanceof Text) last.appendData(c);
    else span.append(hit ? Object.assign(doc.createElement("mark"), { textContent: c }) : c);
  });
  return span;
}

const editable = (path: EventTarget[]) =>
  path.some(
    (node) =>
      node instanceof HTMLElement &&
      (node.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName)),
  );

const shortcutK = (event: KeyboardEvent) =>
  event.key.toLowerCase() === "k" ||
  (/^[^\p{ASCII}]$/u.test(event.key) && /\p{L}/u.test(event.key) && event.code === "KeyK");

export function mountFind(doc: Document): void {
  const list = doc.querySelector(".hm-nav-list");
  const openers = [...doc.querySelectorAll<HTMLButtonElement>("[data-hm-find]")];
  if (!list || openers.length === 0) return;
  const apple = /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
  for (const opener of openers) {
    opener.setAttribute("aria-keyshortcuts", apple ? "Meta+K" : "Control+K");
    const kbd = opener.querySelector("kbd");
    if (kbd) {
      kbd.textContent = apple ? "\u2318K" : "Ctrl K";
      kbd.hidden = false;
    }
  }
  const entries = readEntries(list);
  const dialog = doc.createElement("dialog");
  dialog.className = "hm-find-dialog";
  dialog.setAttribute("aria-label", "Find a page");
  const field = doc.createElement("div");
  field.className = "hm-find-field";
  const glyph = openers.find((o) => o.classList.contains("hm-nav-menu"));
  for (const opener of new Set([openers[0], glyph])) {
    const icon = opener?.querySelector("svg")?.cloneNode(true);
    if (!(icon instanceof SVGElement)) continue;
    if (opener === glyph) icon.classList.add("hm-find-glyph");
    field.append(icon);
  }
  const input = Object.assign(doc.createElement("input"), {
    type: "text",
    placeholder: "Find a page",
    autocomplete: "off",
    spellcheck: false,
    enterKeyHint: "go",
  });
  input.setAttribute("autocapitalize", "off");
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-label", "Find a page");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "true");
  input.setAttribute("aria-controls", "hm-find-list");
  const close = Object.assign(doc.createElement("button"), {
    type: "button",
    className: "hm-find-close",
  });
  close.setAttribute("aria-label", "Close");
  close.innerHTML =
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>';
  const cancel = Object.assign(doc.createElement("button"), {
    type: "button",
    className: "hm-find-cancel",
    textContent: "Cancel",
  });
  field.append(input, close, cancel);
  const options = doc.createElement("div");
  options.className = "hm-find-list";
  options.id = "hm-find-list";
  options.setAttribute("role", "listbox");
  options.setAttribute("aria-label", "Pages");
  options.tabIndex = -1;
  const empty = Object.assign(doc.createElement("p"), {
    className: "hm-find-empty",
    hidden: true,
  });
  const status = Object.assign(doc.createElement("p"), { className: "hm-sr" });
  status.setAttribute("aria-live", "polite");
  dialog.append(field, options, empty, status);

  let links: HTMLAnchorElement[] = [];
  let active = -1;
  const select = (index: number) => {
    links[active]?.setAttribute("aria-selected", "false");
    active = links.length === 0 ? -1 : (index + links.length) % links.length;
    const link = links[active];
    if (link === undefined) {
      input.removeAttribute("aria-activedescendant");
      return;
    }
    link.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", link.id);
    link.scrollIntoView({ block: "nearest" });
  };
  const render = () => {
    const query = input.value.trim();
    const hits =
      query === ""
        ? entries.map((entry) => ({
            entry,
            score: 0,
            label: new Set<number>(),
            group: new Set<number>(),
          }))
        : rank(entries, query);
    links = hits.map((hit, i) => {
      const link = doc.createElement("a");
      link.id = `hm-find-o${i}`;
      link.href = hit.entry.current ? doc.location.href : hit.entry.href;
      link.tabIndex = -1;
      link.setAttribute("role", "option");
      link.setAttribute("aria-selected", "false");
      if (hit.entry.current) link.setAttribute("aria-current", "page");
      link.append(marked(doc, "hm-find-label", hit.entry.label, hit.label));
      if (hit.entry.group !== "")
        link.append(marked(doc, "hm-find-group", hit.entry.group, hit.group));
      return link;
    });
    options.replaceChildren(...links);
    empty.hidden = links.length > 0;
    empty.textContent = `No pages match "${query}"`;
    status.textContent = links.length === 1 ? "1 page" : `${links.length} pages`;
    active = -1;
    select(
      query === ""
        ? Math.max(
            0,
            hits.findIndex((hit) => hit.entry.current),
          )
        : 0,
    );
  };
  const view = doc.defaultView;
  const viewport = view?.visualViewport;
  const fit = () => {
    if (!viewport) return;
    dialog.style.setProperty("--hm-find-top", `${viewport.offsetTop}px`);
    dialog.style.setProperty("--hm-find-height", `${viewport.height}px`);
  };
  let back: HTMLElement | undefined;
  const open = (from?: HTMLElement) => {
    if (dialog.open) return;
    back = from ?? (doc.activeElement instanceof HTMLElement ? doc.activeElement : undefined);
    if (back?.closest("dialog"))
      back = openers.find((o) => !o.closest("dialog") && o.getClientRects().length > 0);
    input.value = "";
    const root = doc.documentElement;
    const sheet = doc.querySelector<HTMLDialogElement>("dialog.hm-sheet[open]");
    if (!sheet) root.toggleAttribute("data-hm-gutter", (view?.innerWidth ?? 0) > root.clientWidth);
    if (!dialog.isConnected) doc.body.append(dialog);
    fit();
    sheet?.setAttribute("data-hm-instant", "");
    sheet?.close();
    back?.focus({ preventScroll: true });
    dialog.showModal();
    render();
    input.focus();
  };
  dialog.addEventListener("close", () => {
    const now = doc.activeElement;
    if (now === null || now === doc.body || dialog.contains(now)) back?.focus();
    back = undefined;
  });
  viewport?.addEventListener("resize", fit);
  viewport?.addEventListener("scroll", fit);
  const go = (link: HTMLAnchorElement, newTab: boolean) => {
    if (newTab) {
      view?.open(link.href, "_blank", "noopener");
      return;
    }
    dialog.close();
    if (link.getAttribute("aria-current") !== "page") doc.location.assign(link.href);
  };
  for (const opener of openers) opener.addEventListener("click", () => open(opener));
  close.addEventListener("click", () => dialog.close());
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    event.preventDefault();
    const exit = close.getClientRects().length > 0 ? close : cancel;
    (doc.activeElement === input ? exit : input).focus();
  });
  input.addEventListener("input", render);
  input.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      select(active + (event.key === "ArrowDown" ? 1 : -1));
    } else if (event.key === "Enter") {
      const link = links[active];
      if (link === undefined) return;
      event.preventDefault();
      go(link, event.metaKey || event.ctrlKey);
    }
  });
  options.addEventListener("pointermove", (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>("a[role=option]");
    if (link && link !== links[active]) select(links.indexOf(link));
  });
  options.addEventListener("click", (event) => {
    const link = (event.target as Element).closest("a");
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    if (link.getAttribute("aria-current") === "page") event.preventDefault();
    dialog.close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  doc.addEventListener("keydown", (event) => {
    if (event.isComposing || !shortcutK(event)) return;
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
    const path = event.composedPath();
    if (path[0] === input) {
      event.preventDefault();
      dialog.close();
      return;
    }
    if (editable(path)) return;
    event.preventDefault();
    open();
  });
  view?.addEventListener("pageshow", (event) => {
    if (event.persisted) dialog.close();
  });
  view?.addEventListener("beforeprint", () => dialog.close());
}
