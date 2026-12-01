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
  Array.from(
    text,
    (c) => Array.from(c.normalize("NFD").toLowerCase().replace(/\p{M}/gu, ""))[0] ?? c,
  );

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
  Array.from(text).forEach((c, i) => {
    const last = span.lastChild;
    const hit = at.has(i);
    if (hit && last instanceof HTMLElement) last.append(c);
    else if (!hit && last instanceof Text) last.appendData(c);
    else span.append(hit ? Object.assign(doc.createElement("mark"), { textContent: c }) : c);
  });
  return span;
}

const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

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
  const icon = openers[0]?.querySelector("svg")?.cloneNode(true);
  if (icon) field.append(icon);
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
  field.append(input);
  const options = doc.createElement("div");
  options.className = "hm-find-list";
  options.id = "hm-find-list";
  options.setAttribute("role", "listbox");
  options.setAttribute("aria-label", "Pages");
  const empty = Object.assign(doc.createElement("p"), {
    className: "hm-find-empty",
    textContent: "No matching pages",
    hidden: true,
  });
  const status = Object.assign(doc.createElement("p"), { className: "hm-sr" });
  status.setAttribute("aria-live", "polite");
  dialog.append(field, options, empty, status);
  doc.body.append(dialog);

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
      link.href = hit.entry.href;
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
  const open = () => {
    if (dialog.open) return;
    doc.querySelector<HTMLDialogElement>("dialog.hm-sheet[open]")?.close();
    input.value = "";
    render();
    dialog.showModal();
    input.focus();
  };
  const go = (link: HTMLAnchorElement, newTab: boolean) => {
    if (newTab) {
      doc.defaultView?.open(link.href, "_blank", "noopener");
      return;
    }
    dialog.close();
    doc.location.assign(link.href);
  };
  for (const opener of openers) opener.addEventListener("click", open);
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
    if (link && !(event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0))
      dialog.close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  doc.addEventListener("keydown", (event) => {
    const k =
      event.key.length === 1 && /[a-z]/i.test(event.key)
        ? event.key.toLowerCase() === "k"
        : event.code === "KeyK";
    if (!k || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
    if (event.target === input) {
      event.preventDefault();
      dialog.close();
      return;
    }
    if (editable(event.target)) return;
    event.preventDefault();
    open();
  });
  const view = doc.defaultView;
  view?.addEventListener("pageshow", (event) => {
    if (event.persisted) dialog.close();
  });
  view?.addEventListener("beforeprint", () => dialog.close());
}
