import { createHash, randomBytes } from 'node:crypto';
import { MacroExpansionError } from '../utils/error-handler.js';
import { displayIdent } from '../utils/display-safe.js';
import { defineOwnKey } from '../utils/own-keys.js';
import { isJsonDocument, jsonDocumentsIn, jsonTextNode } from '../utils/json-text-mark.js';

/**
 * A value the transient expansion stack holds in place of the deploy's own, and the reference
 * it stands for. `AWS::LanguageExtensions` resolves `Ref` / `Fn::Sub` of pseudo parameters and
 * parameters into literals, so each such value must be unique enough to find and restore.
 */
export interface TransientValue {
  sentinel: string;
  ref: string;
  /** Stands for a whole list, sent as its only member. */
  list?: boolean;
  /** Whether whoever wrote the value into a JSON string escaped it, so that the deploy must. */
  escape?: 'escaped' | 'unclear';
}

export function newSentinelToken(): string {
  return randomBytes(8).toString('hex');
}

/** The same on every run, whatever else changes in the template; `not` is what it stands beside. */
export function fixedSentinelToken(not: unknown): string {
  const text = JSON.stringify(not) ?? '';
  for (let seed = 0; ; seed++) {
    const token = createHash('sha256').update(`cdkd${seed}`).digest('hex').slice(0, 16);
    if (!text.includes(token)) return token;
  }
}

export function stringSentinel(token: string, name: string): string {
  return `cdkdmx${token}p${createHash('sha256').update(name).digest('hex').slice(0, 16)}x`;
}

/** Fixed width, so one sentinel is never a prefix of another. */
export function numberSentinel(token: string, index: number): string {
  return `${numberSentinelPrefix(token)}${String(index).padStart(4, '0')}`;
}

export function numberSentinelPrefix(token: string): string {
  return `9${BigInt(`0x${token}`).toString().padStart(20, '0').slice(-10)}`;
}

function stackIdPattern(stackName: string): RegExp {
  return new RegExp(
    `arn:[a-z0-9-]+:cloudformation:[a-z0-9-]+:\\d{12}:stack/${escapeRegExp(stackName)}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`,
    'g'
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface Matcher {
  pattern: RegExp;
  ref: string;
  list?: boolean;
  escape?: 'escaped' | 'unclear';
}

function buildMatchers(stackName: string, values: readonly TransientValue[]): Matcher[] {
  return [
    ...values.map((v) => ({
      pattern: new RegExp(escapeRegExp(v.sentinel), 'g'),
      ref: v.ref,
      ...(v.list === true && { list: true }),
      ...(v.escape !== undefined && { escape: v.escape }),
    })),
    { pattern: stackIdPattern(stackName), ref: 'AWS::StackId' },
    { pattern: new RegExp(escapeRegExp(stackName), 'g'), ref: 'AWS::StackName' },
  ];
}

type Piece = string | Matcher;

function split(text: string, matchers: readonly Matcher[]): Piece[] {
  let pieces: Piece[] = [text];
  for (const m of matchers) {
    pieces = pieces.flatMap((p): Piece[] => {
      if (typeof p !== 'string') return [p];
      const out: Piece[] = [];
      let last = 0;
      for (const hit of p.matchAll(m.pattern)) {
        out.push(p.slice(last, hit.index));
        out.push(m);
        last = hit.index + hit[0].length;
      }
      out.push(p.slice(last));
      return out.filter((x) => x !== '');
    });
  }
  return pieces;
}

function restoreString(text: string, matchers: readonly Matcher[]): unknown {
  const pieces = split(text, matchers);
  if (pieces.every((p) => typeof p === 'string')) return text;
  const inJson = isJsonDocument(text);
  const nodes = pieces.map((p) => {
    if (typeof p === 'string') return p;
    return inJson && p.escape !== undefined ? jsonTextNode({ Ref: p.ref }, 1) : { Ref: p.ref };
  });
  return nodes.length === 1 ? nodes[0] : { 'Fn::Join': ['', nodes] };
}

function restoreSubTemplate(text: string, matchers: readonly Matcher[]): string {
  return split(text, matchers)
    .map((p) => (typeof p === 'string' ? p : '${' + p.ref + '}'))
    .join('');
}

function refsIn(text: string, matchers: readonly Matcher[]): string[] {
  return split(text, matchers).flatMap((p) => (typeof p === 'string' ? [] : [p.ref]));
}

const strings = (node: unknown): string[] =>
  typeof node === 'string'
    ? [node]
    : node === null || typeof node !== 'object'
      ? []
      : Object.values(node).flatMap(strings);

/** Refuses a stand-in whose real value cannot take its place in the text a macro wrote. */
function refuseUnplaceable(
  text: string,
  matchers: readonly Matcher[],
  path: string,
  sub = false
): void {
  const held = split(text, matchers).filter((p) => typeof p !== 'string');
  const list = held.find((p) => p.list === true);
  if (list !== undefined) {
    throw new MacroExpansionError(
      `Macro expansion wrote list parameter ${displayIdent(list.ref)} into the text at ` +
        `${displayIdent(path)}, and cdkd does not know its members before the deploy. Pass a ` +
        `literal list from the parent stack.`
    );
  }
  if (!held.some((p) => p.escape !== undefined)) return;
  const inJson = (within: string): Matcher | undefined =>
    split(within, matchers).find(
      (p): p is Matcher => typeof p !== 'string' && p.escape !== undefined
    );
  const whole = isJsonDocument(text);
  const written = whole ? inJson(text) : inJson(jsonDocumentsIn(text).join('\n'));
  if (written === undefined) return;
  const nested = whole ? strings(JSON.parse(text)).filter(isJsonDocument) : [];
  const hit = !whole || sub || written.escape === 'unclear' ? written : inJson(nested.join('\n'));
  if (hit === undefined) return;
  throw new MacroExpansionError(
    `Macro expansion wrote parameter ${displayIdent(hit.ref)} into the JSON document at ` +
      `${displayIdent(path)}, where cdkd cannot escape the value once it is a reference again. ` +
      `Pass a literal value from the parent stack to a parameter without NoEcho, or build the ` +
      `document with Fn::Join.`
  );
}

function walk(node: unknown, matchers: readonly Matcher[], path: string): unknown {
  if (typeof node === 'string') {
    refuseUnplaceable(node, matchers, path);
    return restoreString(node, matchers);
  }
  if (typeof node === 'number') {
    const restored = restoreString(String(node), matchers);
    return typeof restored === 'string' ? node : restored;
  }
  if (Array.isArray(node) && node.length === 1 && typeof node[0] === 'string') {
    const [only, ...rest] = split(node[0], matchers);
    if (rest.length === 0 && typeof only === 'object' && only.list === true) {
      return { Ref: only.ref };
    }
  }
  if (Array.isArray(node)) return node.map((v, i) => walk(v, matchers, `${path}[${i}]`));
  if (node === null || typeof node !== 'object') return node;

  const record = node as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === 'Fn::Sub') {
    const sub = record['Fn::Sub'];
    if (typeof sub === 'string') {
      refuseUnplaceable(sub, matchers, path, true);
      return { 'Fn::Sub': restoreSubTemplate(sub, matchers) };
    }
    if (Array.isArray(sub) && typeof sub[0] === 'string') {
      refuseUnplaceable(sub[0], matchers, path, true);
      return {
        'Fn::Sub': [
          restoreSubTemplate(sub[0], matchers),
          ...sub.slice(1).map((v, i) => walk(v, matchers, `${path}.Fn::Sub[${i + 1}]`)),
        ],
      };
    }
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const inKey = refsIn(key, matchers)[0];
    if (inKey !== undefined) {
      throw new MacroExpansionError(
        `Macro expansion wrote the value of ${displayIdent(inKey)} into a key under ` +
          `${displayIdent(path)}, which cdkd cannot turn back into a reference. Keep ` +
          `${displayIdent(inKey)} out of whatever the transform builds that key from (a logical ID ` +
          `or a map key), or pass a literal value from the parent stack to a parameter without NoEcho.`
      );
    }
    defineOwnKey(out, key, walk(record[key], matchers, `${path}.${key}`));
  }
  return out;
}

/**
 * `residue` is what only the transient stack can produce (its name's random part, its stack ID's
 * GUID, the sentinel token): left over after the restore, a derived value was baked in.
 *
 * Turns every transient value the expansion wrote into the processed template back into the
 * reference it came from: `${AWS::StackName}` inside an `Fn::Sub` string, a `Ref` (joined with
 * `Fn::Join` when it is part of a longer string) everywhere else.
 */
export function restoreTransientValues<T>(
  template: T,
  stackName: string,
  values: readonly TransientValue[],
  residue: readonly string[] = []
): T {
  if (template === null || typeof template !== 'object' || Array.isArray(template)) {
    return template;
  }
  const matchers = buildMatchers(stackName, values);
  const record = template as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    defineOwnKey(out, key, key === 'Parameters' ? value : walk(value, matchers, key));
  }
  for (const [key, value] of Object.entries(out)) {
    if (key !== 'Parameters') refuseResidue(key, value, residue);
  }
  return out as T;
}

export function refuseResidue(section: string, value: unknown, residue: readonly string[]): void {
  const text = JSON.stringify(value) ?? '';
  if (!residue.some((r) => r !== '' && text.includes(r))) return;
  throw new MacroExpansionError(
    `Macro expansion wrote a value derived from cdkd's transient expansion stack (part of ` +
      `its name or stack ID, or of a parameter cdkd stands in for) into ${displayIdent(section)}. ` +
      `It would change on every deploy. Use AWS::StackName, AWS::StackId and the parameter ` +
      `whole, outside Fn::Select / Fn::Split.`
  );
}
