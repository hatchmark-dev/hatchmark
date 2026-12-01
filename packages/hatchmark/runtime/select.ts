export interface SelectHandle {
  id: string;
  label: string;
  /** The chosen keys, in option order; [] for all rows. */
  keys(): string[];
  /** Chooses these keys without announcing; false when some key is not an option. */
  set(keys: readonly string[]): boolean;
  text(): string;
}

/**
 * Wires a select filter drawn by selectControl: the button opens the list, arrow keys, Home, End
 * and typing move through it, Enter or Space chooses, Escape closes. A single select closes on a
 * choice; a multiple one toggles values from none checked under "All" ([]), and the last checked
 * value stays checked. Every value checked is "All" when whole is true (no row lacks a value). change runs after every choice and returns false when
 * the page has no state for it, which puts the previous choice back. optionKeys are the options'
 * keys in list order, which an attribute cannot always carry (HTML turns NUL into U+FFFD).
 */
export function mountSelect(
  root: HTMLElement,
  optionKeys: readonly string[] | undefined,
  whole: boolean,
  change: () => boolean,
): SelectHandle | undefined {
  const group = root.querySelector<HTMLElement>(".hm-seg");
  if (group) return mountSegmented(root, group, optionKeys, change);
  const id = root.dataset.hmSelect ?? "";
  const multiple = root.hasAttribute("data-hm-multiple");
  const button = root.querySelector<HTMLButtonElement>(".hm-select-button");
  const panel = root.querySelector<HTMLElement>(".hm-select-panel");
  const list = root.querySelector<HTMLElement>(".hm-select-list");
  const value = root.querySelector<HTMLElement>("[data-hm-select-value]");
  const search = root.querySelector<HTMLInputElement>(".hm-select-search");
  const empty = root.querySelector<HTMLElement>(".hm-select-empty");
  if (!button || !panel || !list || !value) return undefined;
  const label = list.getAttribute("aria-label") ?? id;
  const items = [...list.querySelectorAll<HTMLElement>("[role=option]")];
  const all = items.find((item) => item.hasAttribute("data-hm-all"));
  const options = items.filter((item) => item !== all);
  const keyOf = (item: HTMLElement) =>
    optionKeys?.[options.indexOf(item)] ?? item.dataset.hmOption ?? "";
  const owner = search ?? list;
  let active: HTMLElement | undefined;

  const checked = () =>
    options.filter((o) => o.getAttribute("aria-selected") === "true").map(keyOf);
  const keys = () => (all?.getAttribute("aria-selected") === "true" ? [] : checked());
  const collapse = (chosen: readonly string[]) =>
    multiple && whole && chosen.length === options.length ? [] : chosen;
  const text = () => {
    const chosen = keys();
    return chosen.length === 0 ? "All" : chosen.join(", ");
  };
  const paint = (chosen: readonly string[]) => {
    for (const o of options) o.setAttribute("aria-selected", String(chosen.includes(keyOf(o))));
    all?.setAttribute("aria-selected", String(chosen.length === 0));
    value.textContent = text();
  };
  const visible = () => items.filter((item) => !item.hidden);
  const activate = (item: HTMLElement | undefined) => {
    active?.classList.remove("hm-active");
    active = item;
    if (item === undefined) {
      owner.removeAttribute("aria-activedescendant");
      return;
    }
    item.classList.add("hm-active");
    owner.setAttribute("aria-activedescendant", item.id);
    const top = item.offsetTop - list.offsetTop;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = top + item.offsetHeight - list.clientHeight;
    }
  };
  const open = () => {
    if (!panel.hidden) return;
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    const first = items.find((item) => item.getAttribute("aria-selected") === "true") ?? items[0];
    activate(first);
    owner.focus();
    document.addEventListener("pointerdown", outside, true);
  };
  const close = (refocus: boolean) => {
    if (panel.hidden) return;
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    if (search) {
      search.value = "";
      filter();
    }
    activate(undefined);
    if (refocus) button.focus();
  };
  const outside = (event: Event) => {
    if (!root.contains(event.target as Node)) close(false);
  };
  const choose = (item: HTMLElement) => {
    const key = keyOf(item);
    const before = keys();
    const on = checked();
    const toggled = on.includes(key)
      ? on.filter((k) => k !== key)
      : options.map(keyOf).filter((k) => k === key || on.includes(k));
    const next = item === all ? [] : multiple ? collapse(toggled) : [key];
    if (!multiple) close(true);
    if (multiple && item !== all && toggled.length === 0) return;
    if (next.length === before.length && next.every((k, i) => k === before[i])) return;
    paint(next);
    if (!change()) paint(before);
  };
  const filter = () => {
    const query = (search?.value ?? "").trim().toLocaleLowerCase();
    for (const o of options)
      o.hidden = query !== "" && !keyOf(o).toLocaleLowerCase().includes(query);
    if (all) all.hidden = query !== "";
    const shown = visible();
    if (empty) empty.hidden = shown.length > 0;
    if (active === undefined || active.hidden) activate(shown[0]);
  };
  let typed = "";
  let typedAt = 0;
  const typeAhead = (char: string) => {
    const now = Date.now();
    typed = now - typedAt > 700 ? char : typed + char;
    typedAt = now;
    const shown = visible();
    const from = active ? shown.indexOf(active) : -1;
    const ordered = [...shown.slice(from + 1), ...shown.slice(0, from + 1)];
    const prefix = typed.toLocaleLowerCase();
    const hit = ordered.find((item) =>
      (item.textContent ?? "").toLocaleLowerCase().startsWith(prefix),
    );
    if (hit) activate(hit);
  };

  button.addEventListener("click", () => (panel.hidden ? open() : close(true)));
  button.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      open();
    }
  });
  list.addEventListener("click", (event) => {
    const item = (event.target as Element).closest<HTMLElement>("[role=option]");
    if (item) choose(item);
  });
  list.addEventListener("pointermove", (event) => {
    const item = (event.target as Element).closest<HTMLElement>("[role=option]");
    if (item && item !== active) activate(item);
  });
  search?.addEventListener("input", filter);
  panel.addEventListener("keydown", (event) => {
    const shown = visible();
    const at = active ? shown.indexOf(active) : -1;
    const move = (index: number) => {
      event.preventDefault();
      activate(shown[Math.max(0, Math.min(shown.length - 1, index))]);
    };
    switch (event.key) {
      case "ArrowDown":
        move(at + 1);
        return;
      case "ArrowUp":
        move(at - 1);
        return;
      case "Home":
        if (event.target === search) return;
        move(0);
        return;
      case "End":
        if (event.target === search) return;
        move(shown.length - 1);
        return;
      case "PageDown":
        move(at + 8);
        return;
      case "PageUp":
        move(at - 8);
        return;
      case "Enter":
        event.preventDefault();
        if (active) choose(active);
        return;
      case " ":
        if (event.target === search) return;
        event.preventDefault();
        if (active) choose(active);
        return;
      case "Escape":
        event.preventDefault();
        close(true);
        return;
      case "Tab":
        close(false);
        return;
    }
    if (
      event.target !== search &&
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      typeAhead(event.key);
    }
  });

  return {
    id,
    label,
    keys,
    text,
    set(wanted) {
      const known = new Set(options.map(keyOf));
      if (!wanted.every((k) => known.has(k))) return false;
      if (wanted.length === 0 && all === undefined) return false;
      if (!multiple && wanted.length > 1) return false;
      const chosen = options.map(keyOf).filter((k) => wanted.includes(k));
      paint(collapse(chosen));
      return true;
    },
  };
}

/**
 * Wires a select filter drawn as a row of buttons, one per choice, as a radio group: a click or
 * Space chooses a button, arrow keys move the choice to the next or previous one, Home and End to
 * the first or last. change runs after every choice, as for the list.
 */
function mountSegmented(
  root: HTMLElement,
  group: HTMLElement,
  optionKeys: readonly string[] | undefined,
  change: () => boolean,
): SelectHandle {
  const id = root.dataset.hmSelect ?? "";
  const label = group.getAttribute("aria-label") ?? id;
  const buttons = [...group.querySelectorAll<HTMLButtonElement>("[role=radio]")];
  const all = buttons.find((b) => b.hasAttribute("data-hm-all"));
  const options = buttons.filter((b) => b !== all);
  const keyOf = (b: HTMLButtonElement) =>
    optionKeys?.[options.indexOf(b)] ?? b.dataset.hmOption ?? "";
  const current = () => buttons.find((b) => b.getAttribute("aria-checked") === "true");
  const keys = () => {
    const on = current();
    return on === undefined || on === all ? [] : [keyOf(on)];
  };
  const paint = (chosen: HTMLButtonElement | undefined) => {
    for (const b of buttons) {
      b.setAttribute("aria-checked", String(b === chosen));
      b.tabIndex = b === chosen ? 0 : -1;
    }
    if (chosen === undefined && buttons[0]) buttons[0].tabIndex = 0;
  };
  const choose = (button: HTMLButtonElement) => {
    const before = current();
    if (button === before) return;
    paint(button);
    if (!change()) paint(before);
  };
  group.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[role=radio]");
    if (button && buttons.includes(button)) choose(button);
  });
  group.addEventListener("keydown", (event) => {
    const at = buttons.indexOf(event.target as HTMLButtonElement);
    if (at === -1) return;
    const to =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? (at + 1) % buttons.length
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? (at - 1 + buttons.length) % buttons.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? buttons.length - 1
              : undefined;
    const next = to === undefined ? undefined : buttons[to];
    if (next === undefined) return;
    event.preventDefault();
    next.focus();
    choose(next);
  });
  return {
    id,
    label,
    keys,
    text: () => keys()[0] ?? "All",
    set(wanted) {
      if (wanted.length > 1) return false;
      const target = wanted.length === 0 ? all : options.find((b) => keyOf(b) === wanted[0]);
      if (target === undefined) return false;
      paint(target);
      return true;
    },
  };
}
