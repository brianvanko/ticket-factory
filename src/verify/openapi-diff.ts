type Json = Record<string, unknown>;

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function resolveSchema(spec: Json, schema: unknown, depth = 0): Json | null {
  if (!schema || typeof schema !== 'object' || depth > 10) return null;
  const s = schema as Json;
  if (typeof s.$ref === 'string') {
    const name = s.$ref.split('/').pop()!;
    const schemas = ((spec.components as Json | undefined)?.schemas ?? {}) as Json;
    return resolveSchema(spec, schemas[name], depth + 1);
  }
  if (Array.isArray(s.allOf)) {
    const merged: Json = { type: 'object', properties: {} };
    for (const part of s.allOf) Object.assign(merged.properties as Json, resolveSchema(spec, part, depth + 1)?.properties ?? {});
    return merged;
  }
  return s;
}

function diffSchema(baseSpec: Json, candSpec: Json, base: unknown, cand: unknown, where: string, out: string[], depth = 0): void {
  const b = resolveSchema(baseSpec, base);
  const c = resolveSchema(candSpec, cand);
  if (!b || depth > 8) return;
  if (!c) {
    out.push(`${where}: response schema removed`);
    return;
  }
  if (b.type !== c.type) {
    out.push(`${where}: type changed from ${String(b.type)} to ${String(c.type)}`);
    return;
  }
  if (b.type === 'array') return diffSchema(baseSpec, candSpec, b.items, c.items, `${where}[]`, out, depth + 1);
  const bp = (b.properties ?? {}) as Json;
  const cp = (c.properties ?? {}) as Json;
  for (const [name, prop] of Object.entries(bp)) {
    if (!(name in cp)) out.push(`${where}.${name}: response property removed`);
    else diffSchema(baseSpec, candSpec, prop, cp[name], `${where}.${name}`, out, depth + 1);
  }
}

const jsonBody = (op: Json): { required: boolean; schema: unknown } | undefined => {
  const body = op.requestBody as Json | undefined;
  if (!body) return undefined;
  const schema = ((body.content as Json | undefined)?.['application/json'] as Json | undefined)?.schema;
  return { required: body.required === true, schema };
};

/** What a caller must send. A change here breaks every existing caller that sent what the base accepted. */
function diffRequest(baseSpec: Json, candSpec: Json, base: unknown, cand: unknown, where: string, out: string[], depth = 0): void {
  const b = resolveSchema(baseSpec, base);
  const c = resolveSchema(candSpec, cand);
  if (!c || depth > 8) return;
  const bRequired = new Set(Array.isArray(b?.required) ? (b!.required as string[]) : []);
  const bp = (b?.properties ?? {}) as Json;
  const cp = (c.properties ?? {}) as Json;
  for (const name of Array.isArray(c.required) ? (c.required as string[]) : []) {
    if (!bRequired.has(name)) out.push(`${where}.${name}: request property is now required${name in bp ? '' : ' (and is new)'}`);
  }
  for (const [name, prop] of Object.entries(cp)) {
    const was = resolveSchema(baseSpec, bp[name]);
    const now = resolveSchema(candSpec, prop);
    if (was && now && was.type !== now.type) out.push(`${where}.${name}: request property type changed from ${String(was.type)} to ${String(now.type)}`);
    else if (was && now && was.type === 'object') diffRequest(baseSpec, candSpec, bp[name], prop, `${where}.${name}`, out, depth + 1);
  }
}

/**
 * Changes in `cand` that can break an existing consumer of `base`: removed
 * paths or operations, removed or retyped response properties, and newly
 * required parameters. A small stand-in for a tool like oasdiff.
 */
export function breakingChanges(base: Json, cand: Json): string[] {
  const out: string[] = [];
  const basePaths = (base.paths ?? {}) as Record<string, Json>;
  const candPaths = (cand.paths ?? {}) as Record<string, Json>;
  for (const [path, item] of Object.entries(basePaths)) {
    const candItem = candPaths[path];
    if (!candItem) {
      out.push(`${path}: path removed`);
      continue;
    }
    for (const method of METHODS.filter((m) => m in item)) {
      const where = `${method.toUpperCase()} ${path}`;
      const bo = item[method] as Json;
      const co = candItem[method] as Json | undefined;
      if (!co) {
        out.push(`${where}: operation removed`);
        continue;
      }
      const required = (op: Json): string[] =>
        ((op.parameters ?? []) as Json[]).filter((p) => p.required).map((p) => `${String(p.in)}:${String(p.name)}`);
      for (const p of required(co).filter((p) => !required(bo).includes(p))) out.push(`${where}: new required parameter ${p}`);
      // A request body that is now required, or has a field that is now required or retyped, breaks callers that worked before.
      const bb = jsonBody(bo);
      const cb = jsonBody(co);
      if (cb) {
        if (cb.required && !(bb?.required)) out.push(`${where}: the request body is now required`);
        diffRequest(base, cand, bb?.schema, cb.schema, `${where} request`, out);
      }
      const schemaOf = (op: Json): unknown => {
        const responses = (op.responses ?? {}) as Record<string, Json>;
        const ok = responses['200'] ?? responses['201'];
        return ((ok?.content as Json | undefined)?.['application/json'] as Json | undefined)?.schema;
      };
      if (schemaOf(bo)) diffSchema(base, cand, schemaOf(bo), schemaOf(co), `${where} response`, out);
    }
  }
  return out;
}
