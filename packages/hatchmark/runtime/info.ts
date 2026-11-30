export function wireInfo(
  marks: readonly HTMLButtonElement[],
  place: (box: HTMLElement, tip: HTMLElement) => void,
): void {
  if (marks.length === 0) return;
  const close = () => {
    for (const mark of marks) mark.parentElement?.classList.remove("hm-open");
  };
  const show = (box: HTMLElement) => {
    const tip = box.querySelector<HTMLElement>(".hm-win-tip");
    if (!tip) return;
    place(box, tip);
    requestAnimationFrame(() => place(box, tip));
  };
  for (const mark of marks) {
    const box = mark.parentElement;
    if (!box) continue;
    mark.addEventListener("click", (event) => {
      event.stopPropagation();
      const open = !box.classList.contains("hm-open");
      close();
      box.classList.toggle("hm-shut", !open);
      box.classList.toggle("hm-open", open);
      show(box);
    });
    mark.addEventListener("mousemove", () => box.classList.remove("hm-shut"));
    box.addEventListener("mouseenter", () => show(box));
    box.addEventListener("mouseleave", () => box.classList.remove("hm-shut"));
    mark.addEventListener("focus", () => {
      box.classList.remove("hm-shut");
      show(box);
    });
    mark.addEventListener("blur", () => {
      box.classList.remove("hm-shut");
      box.classList.remove("hm-open");
    });
  }
  document.addEventListener("click", close);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    for (const mark of marks) {
      const box = mark.parentElement;
      const tip = box?.querySelector<HTMLElement>(".hm-win-tip");
      if (box && tip && getComputedStyle(tip).display !== "none") box.classList.add("hm-shut");
    }
    close();
  });
}

export function placeBelow(box: HTMLElement, tip: HTMLElement): void {
  const mark = box.getBoundingClientRect();
  tip.style.maxWidth = `${Math.max(120, Math.min(260, window.innerWidth - 8))}px`;
  const width = tip.getBoundingClientRect().width;
  tip.style.top = `${mark.bottom + 4}px`;
  tip.style.left = `${Math.min(Math.max(4, mark.left - 8), window.innerWidth - width - 4)}px`;
}
