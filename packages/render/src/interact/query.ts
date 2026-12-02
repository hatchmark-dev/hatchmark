// URLSearchParams writes a bare `?name` back as `?name=`, so the query is edited as text.
function rewriteQuery(name: string, tokens: readonly string[], inPlace: boolean): void {
  try {
    const url = new URL(location.href);
    const parts = url.search
      .slice(1)
      .split("&")
      .filter((part) => part !== "");
    const own = (part: string) => new URLSearchParams(`&${part}`).keys().next().value === name;
    const at = inPlace ? parts.findIndex(own) : -1;
    const kept = parts.filter((part) => !own(part));
    const spot = at < 0 ? kept.length : parts.slice(0, at).filter((part) => !own(part)).length;
    kept.splice(spot, 0, ...tokens);
    url.search = kept.length === 0 ? "" : `?${kept.join("&")}`;
    history.replaceState(history.state, "", url);
  } catch {
    // file:// pages in some browsers refuse replaceState; the choice still applies.
  }
}

const token = (name: string, value: string) => new URLSearchParams([[name, value]]).toString();

export function writeParam(name: string, value: string | undefined): void {
  rewriteQuery(name, value === undefined ? [] : [token(name, value)], true);
}

/** Sets a query parameter to one or more values (repeated), or removes it for undefined. */
export function writeParams(name: string, values: readonly string[] | undefined): void {
  rewriteQuery(
    name,
    (values ?? []).map((value) => token(name, value)),
    false,
  );
}

/** Sets a query parameter with no value (`?name`), which reads apart from `?name=`. */
export function writeBareParam(name: string): void {
  rewriteQuery(name, [new URLSearchParams([[name, ""]]).toString().slice(0, -1)], false);
}
