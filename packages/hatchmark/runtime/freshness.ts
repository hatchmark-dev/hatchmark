const ONE_MINUTE = 60_000;
const RECHECK = 5 * ONE_MINUTE;
const INTENT_GAP = 2000;

interface BuildStatus {
  updated_at: string | null;
  stale_at: string | null;
  last_run: { at: string; ok: boolean } | null;
  build?: string | null;
}

export interface Freshness {
  lead: string;
  message: string;
  reload?: boolean;
}

function when(iso: string, locale: string | undefined): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(iso),
  );
}

export function isSameBuild(status: BuildStatus, page: string | undefined): boolean {
  return !page || typeof status.build !== "string" || status.build === page;
}

export function freshnessMessage(
  status: BuildStatus,
  now: number,
  locale: string | undefined,
  page?: string,
): Freshness | undefined {
  const updated = status.updated_at;
  if (!isSameBuild(status, page)) {
    return {
      lead: "Newer data is available.",
      message:
        updated === null
          ? "This page shows an earlier build."
          : `This page shows an earlier build than the one updated ${when(updated, locale)}.`,
      reload: true,
    };
  }
  if (status.stale_at === null || now <= Date.parse(status.stale_at)) return undefined;
  const run = status.last_run;
  const lead = "Data may be out of date.";
  if (run !== null && !run.ok && (updated === null || Date.parse(run.at) >= Date.parse(updated))) {
    return {
      lead,
      message:
        updated === null
          ? `The refresh at ${when(run.at, locale)} failed.`
          : `The refresh at ${when(run.at, locale)} failed, so this page still shows data updated ${when(updated, locale)}.`,
    };
  }
  return {
    lead,
    message:
      updated === null
        ? `An update was expected by ${when(status.stale_at, locale)}.`
        : `It was last updated ${when(updated, locale)}, and a newer update was expected by ${when(status.stale_at, locale)}.`,
  };
}

export function mountFreshness(): void {
  const updated = document.querySelector<HTMLElement>("[data-hm-updated]");
  const box = document.querySelector<HTMLElement>("[data-hm-fresh]");
  const url = box?.dataset.hmFresh;
  if (!box || !url || location.protocol === "file:") return;
  const page = box.dataset.hmBuild;
  const check = async () => {
    const status = await fetch(url, { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<BuildStatus>) : undefined))
      .catch(() => undefined);
    if (status === undefined) return;
    if (!isSameBuild(status, page)) {
      for (const rules of document.querySelectorAll('script[type="speculationrules"]')) {
        rules.remove();
      }
    }
    if (updated && status.updated_at !== null && isSameBuild(status, page)) {
      updated.textContent = ` \u00B7 Updated ${when(status.updated_at, updated.dataset.hmLocale)}`;
      updated.title = status.updated_at;
      updated.hidden = false;
    }
    const fresh = freshnessMessage(status, Date.now(), box.dataset.hmLocale, page);
    box.hidden = fresh === undefined;
    if (fresh === undefined) return;
    const lead = document.createElement("strong");
    lead.textContent = fresh.lead;
    const parts: (Node | string)[] = [lead, ` ${fresh.message}`];
    if (fresh.reload) {
      const link = document.createElement("a");
      link.href = location.href;
      link.textContent = "Reload";
      parts.push(" ", link);
    }
    box.replaceChildren(...parts);
  };
  void check();
  setInterval(() => void check(), RECHECK);
  let intent = 0;
  const recheck = (event: Event) => {
    if (!(event.target as Element | null)?.closest?.("a[data-hm-page]")) return;
    if (Date.now() - intent < INTENT_GAP) return;
    intent = Date.now();
    void check();
  };
  for (const type of ["pointerover", "focusin", "touchstart"]) {
    document.addEventListener(type, recheck, { passive: true });
  }
}
