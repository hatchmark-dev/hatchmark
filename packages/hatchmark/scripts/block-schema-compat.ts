type Schema = Record<string, unknown>;

const isSchema = (v: unknown): v is Schema =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function types(node: Schema): string[] | undefined {
  const t = node.type;
  return typeof t === "string" ? [t] : Array.isArray(t) ? (t as string[]) : undefined;
}

function alternativeKey(node: unknown, index: number): string {
  if (!isSchema(node)) return `#${index}`;
  if (typeof node.$ref === "string") return node.$ref.replace(/^#\/\$defs\//, "");
  const kind = isSchema(node.properties) ? node.properties.type : undefined;
  if (isSchema(kind) && kind.const !== undefined) return `type=${String(kind.const)}`;
  if (isSchema(kind) && Array.isArray(kind.enum)) return `type=${kind.enum.join("|")}`;
  return `#${index}`;
}

/**
 * The changes from one block payload schema to the next that a client of the same major can't
 * absorb: a field, block kind, enum value or type removed, a field newly required, or a reference
 * to a spec schema moved. Additions are compatible.
 */
export function breakingChanges(before: Schema, after: Schema): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const local = (root: Schema, node: Schema): Schema => {
    let at = node;
    for (let hops = 0; typeof at.$ref === "string" && at.$ref.startsWith("#/$defs/"); hops++) {
      const target = (root.$defs as Record<string, Schema> | undefined)?.[at.$ref.slice(8)];
      if (target === undefined || hops > 16) break;
      at = target;
    }
    return at;
  };
  const walk = (a0: unknown, b0: unknown, path: string): void => {
    if (!isSchema(a0)) return;
    if (!isSchema(b0)) {
      found.push(`${path}: removed`);
      return;
    }
    const key = `${String(a0.$ref ?? path)}→${String(b0.$ref ?? path)}`;
    if ((a0.$ref !== undefined || b0.$ref !== undefined) && seen.has(key)) return;
    seen.add(key);
    const a = local(before, a0);
    const b = local(after, b0);
    if (typeof a.$ref === "string" || typeof b.$ref === "string") {
      if (a.$ref !== b.$ref)
        found.push(`${path}: refers to ${String(b.$ref)} instead of ${String(a.$ref)}`);
      return;
    }
    const ta = types(a);
    const tb = types(b);
    if (ta && tb) for (const t of ta) if (!tb.includes(t)) found.push(`${path}: no longer a ${t}`);
    if (a.const !== undefined && JSON.stringify(a.const) !== JSON.stringify(b.const))
      found.push(`${path}: const ${JSON.stringify(a.const)} changed`);
    if (Array.isArray(a.enum))
      for (const v of a.enum)
        if (!Array.isArray(b.enum) || !b.enum.some((w) => JSON.stringify(w) === JSON.stringify(v)))
          found.push(`${path}: value ${JSON.stringify(v)} removed`);
    const pa = isSchema(a.properties) ? a.properties : {};
    const pb = isSchema(b.properties) ? b.properties : {};
    for (const [name, sub] of Object.entries(pa))
      if (pb[name] === undefined) found.push(`${path}.${name}: removed`);
      else walk(sub, pb[name], `${path}.${name}`);
    const ra = new Set(Array.isArray(a.required) ? (a.required as string[]) : []);
    for (const name of Array.isArray(b.required) ? (b.required as string[]) : [])
      if (!ra.has(name)) found.push(`${path}.${name}: newly required`);
    walk(a.items, b.items, `${path}[]`);
    walk(a.additionalProperties, b.additionalProperties, `${path}{}`);
    for (const union of ["anyOf", "oneOf"] as const) {
      if (!Array.isArray(a[union])) continue;
      const next = new Map(
        (Array.isArray(b[union]) ? (b[union] as unknown[]) : []).map((n, i) => [
          alternativeKey(n, i),
          n,
        ]),
      );
      (a[union] as unknown[]).forEach((n, i) => {
        const name = alternativeKey(n, i);
        if (!next.has(name)) found.push(`${path}: ${name} removed`);
        else walk(n, next.get(name), `${path}<${name}>`);
      });
    }
  };
  walk(before, after, "payload");
  return [...new Set(found)];
}
