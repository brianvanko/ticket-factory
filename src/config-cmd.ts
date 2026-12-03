import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Document, parse, parseDocument } from 'yaml';
import { ConfigSchema } from './config.js';
import { DEFAULTS_TEMPLATE, deepMerge } from './defaults.js';

/**
 * Looking at and changing settings. Settings come from three files, lowest first: the engine's own `factory.config.yaml`, the
 * machine-wide defaults (`~/.factory/defaults.yaml`) and the workspace's `factory.config.yaml`. This module shows the merged result
 * with the file each value came from, and edits exactly one key in the defaults file or the workspace file.
 *
 * What a caller must know: `set` and `unset` check the whole merged result against the schema before they write, so a bad value or
 * an unknown key writes nothing. A file that does not parse is never touched. The engine's own file is never written. A value whose
 * key name looks like a credential is shown as `***`.
 */
export type LayerName = 'engine default' | 'your defaults' | 'workspace';

export interface Layer {
  name: LayerName;
  file: string;
  data: Record<string, unknown>;
}

export interface ConfigPlace {
  /** The engine folder that holds the shipped `factory.config.yaml`. */
  root: string;
  /** The machine-wide defaults file. */
  defaultsFile: string;
  /** The workspace folder, or undefined when none applies. */
  workspace?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const SECRET_KEY = /(token|secret|password|passwd|credential|dsn|api[-_]?key|private[-_]?key)/i;
const BAD_SEGMENT = new Set(['__proto__', 'constructor', 'prototype']);

function readMapping(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const doc = parseDocument(readFileSync(file, 'utf8'));
  if (doc.errors.length > 0) throw new Error(`${file} does not parse as YAML: ${doc.errors[0]!.message}`);
  const data: unknown = doc.toJS();
  if (data === null || data === undefined) return {};
  if (!isObj(data)) throw new Error(`${file} must be a YAML mapping of settings`);
  return data;
}

export function workspaceFile(place: ConfigPlace): string | undefined {
  return place.workspace ? join(place.workspace, 'factory.config.yaml') : undefined;
}

/** The files that make up the effective settings, lowest first. A missing defaults or workspace file is an empty layer. */
export function readLayers(place: ConfigPlace, override?: { file: string; data: Record<string, unknown> }): Layer[] {
  const engineFile = join(place.root, 'factory.config.yaml');
  const layers: Layer[] = [{ name: 'engine default', file: engineFile, data: readMapping(engineFile) }];
  layers.push({ name: 'your defaults', file: place.defaultsFile, data: readMapping(place.defaultsFile) });
  const ws = workspaceFile(place);
  if (ws) layers.push({ name: 'workspace', file: ws, data: readMapping(ws) });
  return override ? layers.map((l) => (l.file === override.file ? { ...l, data: override.data } : l)) : layers;
}

export type Settings = Record<string, unknown>;

/** The merged, validated settings. Throws with the schema's message when the merge is not valid. */
export function effective(layers: Layer[]): Settings {
  const merged = layers.reduce<unknown>((acc, l) => deepMerge(acc, l.data), {});
  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) throw new Error(parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || '(top level)'}: ${i.message}`).join('; '));
  return parsed.data as Settings;
}

function getIn(obj: unknown, path: string[]): unknown {
  let cur: unknown = obj;
  for (const p of path) {
    if (!isObj(cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

export interface Leaf {
  path: string[];
  value: unknown;
}

/** Every setting as a dotted path and a value. A list or an empty mapping is one value. */
export function leaves(obj: unknown, prefix: string[] = []): Leaf[] {
  if (!isObj(obj) || Object.keys(obj).length === 0) return prefix.length ? [{ path: prefix, value: obj }] : [];
  return Object.entries(obj).flatMap(([k, v]) => leaves(v, [...prefix, k]));
}

export function redact(path: string[], value: unknown): unknown {
  return path.some((p) => SECRET_KEY.test(p)) && value !== undefined && value !== '' ? '***' : value;
}

export const show = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

/** Which layer set a value: the highest layer that names the path, else the schema's own default. */
export function whereFrom(path: string[], layers: Layer[]): { label: string; file?: string } {
  for (const l of [...layers].reverse()) {
    if (getIn(l.data, path) !== undefined) return { label: l.name, file: l.file };
  }
  return { label: 'built-in default' };
}

export interface ShowOptions {
  where?: boolean;
  json?: boolean;
  key?: string;
}

/** Prints the effective settings, grouped by section. Returns an exit code. */
export function configShow(place: ConfigPlace, opts: ShowOptions, say: (s: string) => void, home?: string): number {
  const layers = readLayers(place);
  const settings = effective(layers);
  const prefix = opts.key ? opts.key.split('.') : [];
  const all = leaves(settings).filter((l) => prefix.every((p, i) => l.path[i] === p));
  if (opts.key && all.length === 0) {
    say(`No setting named "${opts.key}". Run \`factory config show\` to see every setting.`);
    return 1;
  }
  const short = (f?: string): string => (f && home && f.startsWith(home) ? `~${f.slice(home.length)}` : (f ?? ''));
  if (opts.json) {
    const out = all.map((l) => {
      const w = opts.where ? whereFrom(l.path, layers) : undefined;
      return { key: l.path.join('.'), value: redact(l.path, l.value), ...(w ? { from: w.label, file: w.file ?? null } : {}) };
    });
    say(JSON.stringify(out, null, 2));
    return 0;
  }
  let section = '';
  const keyWidth = Math.min(36, Math.max(...all.map((l) => l.path.slice(1).join('.').length)) + 2);
  for (const l of all) {
    if (l.path[0] !== section) {
      section = l.path[0]!;
      say(`${all.indexOf(l) === 0 ? '' : '\n'}${section}`);
    }
    const value = show(redact(l.path, l.value));
    const w = opts.where ? whereFrom(l.path, layers) : undefined;
    const from = w ? `   ${w.label}${w.file && w.label !== 'engine default' ? ` (${short(w.file)})` : ''}` : '';
    say(`  ${(l.path.slice(1).join('.') || l.path[0]!).padEnd(keyWidth)}${value}${from}`);
  }
  return 0;
}

export type Target = 'global' | 'workspace';

export function targetFile(place: ConfigPlace, target?: Target): { file: string; target: Target } {
  const t: Target = target ?? (place.workspace ? 'workspace' : 'global');
  if (t === 'workspace') {
    const f = workspaceFile(place);
    if (!f) throw new Error('no workspace applies here. Run inside a registered project, or pass --workspace <dir>, or use --global.');
    return { file: f, target: t };
  }
  return { file: place.defaultsFile, target: t };
}

function loadDoc(file: string): Document {
  if (!existsSync(file)) return new Document({});
  const doc = parseDocument(readFileSync(file, 'utf8'));
  if (doc.errors.length > 0) throw new Error(`${file} does not parse as YAML, so it was not changed: ${doc.errors[0]!.message}`);
  if (doc.contents === null || doc.contents === undefined) doc.contents = doc.createNode({}) as never;
  if (!isObj(doc.toJS())) throw new Error(`${file} must be a YAML mapping of settings, so it was not changed`);
  return doc;
}

function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

function checkPath(key: string): string[] {
  const path = key.split('.');
  if (path.some((p) => p === '' || BAD_SEGMENT.has(p))) throw new Error(`"${key}" is not a setting name. Use dotted names such as budgets.perTicketUsd.`);
  return path;
}

/** Reads a value the way a person types it: `5` is a number, `true` a boolean, `[a, b]` a list, anything else text. */
export function parseValue(text: string): unknown {
  try {
    const v: unknown = parse(text);
    return v === undefined ? text : v;
  } catch {
    return text;
  }
}

export interface Change {
  file: string;
  target: Target;
  key: string;
  before: string;
  after: string;
}

/** Sets one key in one file after checking the merged result. Writes nothing when the check fails. */
export function configSet(place: ConfigPlace, key: string, valueText: string, target?: Target): Change {
  const path = checkPath(key);
  const { file, target: t } = targetFile(place, target);
  const doc = loadDoc(file);
  const before = getIn(doc.toJS(), path);
  try {
    doc.setIn(path, parseValue(valueText));
  } catch {
    throw new Error(`"${key}" cannot be set: part of that name is already a plain value in ${file}`);
  }
  const data = doc.toJS() as Record<string, unknown>;
  const merged = effective(readLayers(place, { file, data }));
  if (getIn(merged, path) === undefined) throw new Error(`"${key}" is not a setting the factory knows. Run \`factory config show\` to see the names.`);
  writeAtomic(file, doc.toString());
  return { file, target: t, key, before: before === undefined ? '(not set)' : show(redact(path, before)), after: show(redact(path, getIn(data, path))) };
}

/** Removes one key from one file, so the value from a lower layer shows again. */
export function configUnset(place: ConfigPlace, key: string, target?: Target): Change | null {
  const path = checkPath(key);
  const { file, target: t } = targetFile(place, target);
  if (!existsSync(file)) return null;
  const doc = loadDoc(file);
  const before = getIn(doc.toJS(), path);
  if (before === undefined) return null;
  doc.deleteIn(path);
  const data = doc.toJS() as Record<string, unknown>;
  effective(readLayers(place, { file, data }));
  writeAtomic(file, doc.toString());
  return { file, target: t, key, before: show(redact(path, before)), after: '(removed)' };
}

/** Makes the file exist so an editor can open it. The defaults file starts from the template. */
export function ensureFile(file: string, target: Target): void {
  if (existsSync(file)) return;
  writeAtomic(file, target === 'global' ? DEFAULTS_TEMPLATE : '# Settings for this workspace only. Everything else comes from your defaults and the engine.\n');
}

/** Opens the file in $VISUAL or $EDITOR, then checks that the merged settings are still valid. */
export function configEdit(
  place: ConfigPlace,
  target: Target | undefined,
  env: NodeJS.ProcessEnv,
  say: (s: string) => void,
  run: (cmd: string, args: string[]) => number = (c, a) => spawnSync(c, a, { stdio: 'inherit' }).status ?? 1,
): number {
  const { file, target: t } = targetFile(place, target);
  ensureFile(file, t);
  const editor = env.VISUAL || env.EDITOR || 'vi';
  const [cmd, ...pre] = editor.split(/\s+/).filter(Boolean);
  const code = run(cmd!, [...pre, file]);
  if (code !== 0) {
    say(`The editor exited with code ${code}. ${file} was left as it is.`);
    return code;
  }
  try {
    effective(readLayers(place));
    say(`${file} is valid.`);
    return 0;
  } catch (e) {
    say(`${file} no longer gives valid settings: ${(e as Error).message}`);
    return 1;
  }
}
