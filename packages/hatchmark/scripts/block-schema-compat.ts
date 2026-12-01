type Schema = Record<string, unknown>;

/** The spec schemas a block payload schema refers to, by file name, as of each side. */
export interface SpecSchemas {
  before: Record<string, Schema>;
  after: Record<string, Schema>;
}

interface At {
  node: Schema;
  doc: string;
}

const isSchema = (v: unknown): v is Schema =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function types(node: Schema): string[] | undefined {
  const t = node.type;
  return typeof t === "string" ? [t] : Array.isArray(t) ? (t as string[]) : undefined;
}

function alternativeKey(node: unknown): string | undefined {
  if (!isSchema(node)) return undefined;
  if (typeof node.$ref === "string") return node.$ref.replace(/^.*#\/\$defs\//, "");
  const kind = isSchema(node.properties) ? node.properties.type : undefined;
  if (isSchema(kind) && kind.const !== undefined) return `type=${String(kind.const)}`;
  if (isSchema(kind) && Array.isArray(kind.enum)) return `type=${kind.enum.join("|")}`;
  if (Array.isArray(node.required) && node.required.length > 0)
    return `{${[...(node.required as string[])].sort().join(",")}}`;
  if (typeof node.type === "string") return node.type;
  return undefined;
}

function alternativeKeys(list: unknown): Map<string, unknown> {
  const nodes = Array.isArray(list) ? list : [];
  const keys = nodes.map(alternativeKey);
  return new Map(
    nodes.map((node, i) => {
      const key = keys[i];
      return [
        key !== undefined && keys.indexOf(key) === keys.lastIndexOf(key) ? key : `#${i}`,
        node,
      ];
    }),
  );
}

function values(node: Schema): string[] | undefined {
  if (Array.isArray(node.enum)) return node.enum.map((v) => JSON.stringify(v));
  return node.const === undefined ? undefined : [JSON.stringify(node.const)];
}

function pointer(doc: Schema | undefined, path: string): Schema | undefined {
  let at: unknown = doc;
  for (const part of path.split("/").filter(Boolean))
    at = isSchema(at) ? at[part.replaceAll("~1", "/").replaceAll("~0", "~")] : undefined;
  return isSchema(at) ? at : undefined;
}

/**
 * The changes from one block payload schema to the next that a client of the same major can't
 * absorb: a field, block kind, enum value or type removed, a field newly required or no longer
 * required (the server may then omit it), a value newly
 * restricted by const, enum or type, or the same in a spec schema it refers to. Additions are
 * compatible. Given specs, a reference that no longer resolves is a change; without them, spec
 * references are compared by name alone.
 */
export function breakingChanges(before: Schema, after: Schema, specs?: SpecSchemas): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const docs = {
    before: { "": before, ...specs?.before },
    after: { "": after, ...specs?.after },
  };
  const resolve = (side: "before" | "after", from: At): At | undefined => {
    let at = from;
    for (let hops = 0; typeof at.node.$ref === "string"; hops++) {
      const [file = "", path = ""] = at.node.$ref.split("#");
      const doc = file === "" ? at.doc : file;
      const node = pointer((docs[side] as Record<string, Schema | undefined>)[doc], path);
      if (node === undefined || hops > 16) return node === undefined ? undefined : at;
      at = { node, doc };
    }
    return at;
  };
  const accepts = (from: At, type: string, old: Schema, depth = 0): boolean => {
    const at = resolve("after", from);
    if (at === undefined || typeof at.node.$ref === "string" || depth > 16) return false;
    const alternatives = at.node.anyOf ?? at.node.oneOf;
    if (Array.isArray(alternatives))
      return alternatives.some(
        (n) => isSchema(n) && accepts({ node: n, doc: at.doc }, type, old, depth + 1),
      );
    const own = types(at.node);
    if (own && !own.includes(type) && !(type === "integer" && own.includes("number"))) return false;
    const allowed = values(at.node);
    if (allowed === undefined) return true;
    return values(old)?.every((v) => allowed.includes(v)) === true;
  };
  const refKey = (at: At) =>
    typeof at.node.$ref === "string"
      ? at.node.$ref.startsWith("#")
        ? `${at.doc}${at.node.$ref}`
        : at.node.$ref
      : undefined;
  const closestAlternative = (
    a0: Schema,
    options: unknown[],
    path: string,
    da: string,
    db: string,
  ): string[] => {
    const before = [...seen];
    let best: string[] | undefined;
    for (const [name, option] of alternativeKeys(options)) {
      const outer = found.length;
      walk(a0, option, `${path}<${name}>`, da, db);
      const changes = found.splice(outer);
      seen.clear();
      for (const key of before) seen.add(key);
      if (best === undefined || changes.length < best.length) best = changes;
      if (changes.length === 0) break;
    }
    return best ?? [`${path}: every alternative removed`];
  };
  const walk = (a0: unknown, b0: unknown, path: string, da: string, db: string): void => {
    if (!isSchema(a0)) return;
    if (!isSchema(b0)) {
      found.push(`${path}: removed`);
      return;
    }
    const ka = refKey({ node: a0, doc: da });
    const kb = refKey({ node: b0, doc: db });
    const key = `${ka ?? path}→${kb ?? path}`;
    if ((ka !== undefined || kb !== undefined) && seen.has(key)) return;
    seen.add(key);
    const ra = resolve("before", { node: a0, doc: da });
    const rb = resolve("after", { node: b0, doc: db });
    if (specs !== undefined && rb === undefined) {
      found.push(`${path}: ${String(b0.$ref)} does not resolve`);
      return;
    }
    if (
      ra === undefined ||
      rb === undefined ||
      typeof ra.node.$ref === "string" ||
      typeof rb.node.$ref === "string"
    ) {
      if (ka !== kb)
        found.push(`${path}: refers to ${String(b0.$ref)} instead of ${String(a0.$ref)}`);
      return;
    }
    const { node: a, doc: na } = ra;
    const { node: b, doc: nb } = rb;
    const ta = types(a);
    const tb = types(b);
    const options = b.anyOf ?? b.oneOf;
    if (ta?.some((t) => t === "object" || t === "array") && !tb && Array.isArray(options)) {
      found.push(...closestAlternative(a0, options, path, da, nb));
      return;
    }
    if (ta && tb) for (const t of ta) if (!tb.includes(t)) found.push(`${path}: no longer a ${t}`);
    if (!ta && tb) found.push(`${path}: newly restricted to ${tb.join(" or ")}`);
    if (ta && !tb)
      for (const t of ta)
        if (!accepts({ node: b, doc: nb }, t, a)) found.push(`${path}: no longer a ${t}`);
    const had = values(a);
    const allowed = values(b);
    for (const v of had ?? []) if (!allowed?.includes(v)) found.push(`${path}: value ${v} removed`);
    if (had === undefined && allowed !== undefined)
      found.push(`${path}: newly restricted to ${allowed.join(", ")}`);
    const pa = isSchema(a.properties) ? a.properties : {};
    const pb = isSchema(b.properties) ? b.properties : {};
    for (const [name, sub] of Object.entries(pa))
      if (pb[name] === undefined) found.push(`${path}.${name}: removed`);
      else walk(sub, pb[name], `${path}.${name}`, na, nb);
    const required = new Set(Array.isArray(a.required) ? (a.required as string[]) : []);
    for (const name of Array.isArray(b.required) ? (b.required as string[]) : [])
      if (!required.has(name)) found.push(`${path}.${name}: newly required`);
      else required.delete(name);
    for (const name of required)
      if (pb[name] !== undefined) found.push(`${path}.${name}: no longer required`);
    walk(a.items, b.items, `${path}[]`, na, nb);
    walk(a.additionalProperties, b.additionalProperties, `${path}{}`, na, nb);
    for (const union of ["anyOf", "oneOf"] as const) {
      if (!Array.isArray(a[union])) continue;
      const next = alternativeKeys(b[union]);
      for (const [name, n] of alternativeKeys(a[union]))
        if (!next.has(name)) found.push(`${path}: ${name} removed`);
        else walk(n, next.get(name), `${path}<${name}>`, na, nb);
    }
  };
  walk(before, after, "payload", "", "");
  return [...new Set(found)];
}
