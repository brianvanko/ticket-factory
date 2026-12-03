// Mock API built from an OpenAPI spec: every GET answers with the examples in
// the response schema. Stands in for the provider when only the consumer changed.
// Plain Node, no dependencies.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));

function exampleFor(schema, depth = 0) {
  if (!schema || depth > 8) return null;
  if (schema.$ref) return exampleFor(spec.components.schemas[schema.$ref.split('/').pop()], depth + 1);
  if (schema.example !== undefined) return schema.example;
  if (schema.allOf) return Object.assign({}, ...schema.allOf.map((s) => exampleFor(s, depth + 1)));
  if (schema.type === 'array') return [exampleFor(schema.items, depth + 1)];
  if (schema.type === 'object' || schema.properties) {
    return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([k, v]) => [k, exampleFor(v, depth + 1)]));
  }
  return { string: 'string', number: 0, integer: 0, boolean: false }[schema.type] ?? null;
}

const routes = Object.entries(spec.paths).map(([template, item]) => ({
  pattern: new RegExp(`^${template.replace(/\{[^}]+\}/g, '[^/]+')}$`),
  schema: item.get?.responses?.['200']?.content?.['application/json']?.schema,
}));

createServer((req, res) => {
  const path = new URL(req.url, 'http://mock').pathname;
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (path === '/health') return send(200, { status: 'ok' });
  const route = req.method === 'GET' && routes.find((r) => r.pattern.test(path));
  if (!route || !route.schema) return send(404, { message: `mock: no GET ${path} in the spec` });
  send(200, exampleFor(route.schema));
}).listen(3001, '0.0.0.0', () => console.log('mock api listening on 3001'));
