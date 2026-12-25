import { type RecordedSecretValues, SECRET_MASK } from '../pairs.js';
import { isPlainObject, MIN_NEEDLE_LENGTH } from '../rules.js';
import { carriesSecretMask } from '../mask-only.js';
import { subtreeHasDynamicReference } from './subtree.js';
import { hasPlainPrototype } from './json-equality.js';
import { isAddedList } from '../rendered-definition/marked-text.js';

const DEFINITION_SOURCE_KEYS = ['DefinitionSubstitutions', 'DefinitionString', 'Definition'];

export const RENDERED_DEFINITION_KEYS: ReadonlySet<string> = new Set([
  'Definition',
  'DefinitionString',
]);

/** A public `{{resolve:ssm:` counts too: with an empty map it cannot be told from a SecureString. */
export function definitionSourceCarriesSecret(source: Record<string, unknown>): boolean {
  return DEFINITION_SOURCE_KEYS.some(
    (k) =>
      Object.hasOwn(source, k) &&
      (subtreeHasDynamicReference(source[k]) || carriesSecretMask(source[k]))
  );
}

function nameScalarSecrets(value: unknown, secrets: RecordedSecretValues): unknown {
  // Also compare by JSON value: `1.50` placed outside quotes reads back as `1.5`.
  const byValue = new Set<unknown>();
  for (const plaintext of secrets.keys()) {
    try {
      const parsed = JSON.parse(plaintext) as unknown;
      if ((typeof parsed === 'number' && Number.isFinite(parsed)) || typeof parsed === 'boolean') {
        byValue.add(parsed);
      }
    } catch {
      // Not a JSON scalar: no number or boolean can spell it.
    }
  }
  if (byValue.size === 0) return value;
  const walk = (node: unknown): unknown => {
    if (typeof node === 'number' || typeof node === 'boolean') {
      if (typeof node === 'number' && !Number.isFinite(node)) return node;
      // Mask, not the expression: a string where AWS holds a number drifts forever and `--revert`
      // would send it.
      return secrets.has(String(node)) || byValue.has(node) ? SECRET_MASK : node;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (isPlainObject(node) && hasPlainPrototype(node)) {
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(node)) out[k] = walk(v);
      return out;
    }
    return node;
  };
  return walk(value);
}

const SENTINEL_IN_STRING = '';
const SENTINEL_OUT_OF_STRING = '';

function substitutionIsSecret(value: string): boolean {
  return subtreeHasDynamicReference(value) || value.includes(SECRET_MASK);
}

export interface SentinelDefinition {
  readonly keys: Set<string>;
  readonly strings: Set<string>;
  readonly scalars: Set<unknown>;
  readonly secretLeaves: ReadonlyArray<SecretLeaf>;
}

export interface SecretLeaf {
  readonly path: ReadonlyArray<string | number>;
  readonly shapes: ReadonlyArray<number | ReadonlySet<string>>;
  readonly outOfStringName: string | undefined;
  readonly asWritten: string | undefined;
}

export function sentinelDefinitionOf(
  source: Record<string, unknown>
): SentinelDefinition | undefined {
  const subs = source['DefinitionSubstitutions'];
  const values = new Map<string, string>();
  if (isPlainObject(subs)) {
    for (const [name, value] of Object.entries(subs)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        values.set(name, String(value));
      }
    }
  }
  for (const key of ['DefinitionString', 'Definition']) {
    if (!Object.hasOwn(source, key)) continue;
    const raw = source[key];
    const body =
      typeof raw === 'string' ? raw : isPlainObject(raw) ? JSON.stringify(raw) : undefined;
    if (body === undefined) continue;
    if (
      body.includes(SENTINEL_IN_STRING) ||
      body.includes(SENTINEL_OUT_OF_STRING) ||
      /\\u[eE]00[01]/.test(body)
    ) {
      continue;
    }
    const names: string[] = [];
    let text = '';
    let inString = false;
    let escaped = false;
    const feed = (c: string): void => {
      text += c;
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
      } else if (c === '"') {
        inString = true;
      }
    };
    for (let i = 0; i < body.length; i++) {
      if (body.startsWith('${', i)) {
        const end = body.indexOf('}', i + 2);
        const name = end === -1 ? undefined : body.slice(i + 2, end);
        const value = name === undefined ? undefined : values.get(name);
        if (name !== undefined && value !== undefined) {
          if (substitutionIsSecret(value)) {
            const index = names.push(name) - 1;
            text += inString
              ? `${SENTINEL_IN_STRING}${index}${SENTINEL_IN_STRING}`
              : `"${SENTINEL_OUT_OF_STRING}${index}${SENTINEL_OUT_OF_STRING}"`;
          } else {
            for (const c of value) feed(c);
          }
          i = end;
          continue;
        }
      }
      feed(body[i]!);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      continue;
    }
    const keys = new Set<string>();
    const strings = new Set<string>();
    const scalars = new Set<unknown>();
    const secretLeaves: SecretLeaf[] = [];
    const marked = (t: string): boolean =>
      t.includes(SENTINEL_IN_STRING) || t.includes(SENTINEL_OUT_OF_STRING);
    const outOfString = new RegExp(`^${SENTINEL_OUT_OF_STRING}(\\d+)${SENTINEL_OUT_OF_STRING}$`);
    const inStringMarkers = new RegExp(`${SENTINEL_IN_STRING}(\\d+)${SENTINEL_IN_STRING}`, 'g');
    const written = (t: string): string =>
      t.replace(inStringMarkers, (_m, i: string) => `\${${names[Number(i)]}}`);
    const walk = (
      node: unknown,
      path: Array<string | number>,
      shapes: Array<number | ReadonlySet<string>>
    ): void => {
      if (typeof node === 'string') {
        const m = outOfString.exec(node);
        if (m !== null) {
          secretLeaves.push({
            path,
            shapes,
            outOfStringName: names[Number(m[1])],
            asWritten: undefined,
          });
        } else if (marked(node)) {
          secretLeaves.push({
            path,
            shapes,
            outOfStringName: undefined,
            asWritten: written(node),
          });
        } else {
          strings.add(node);
        }
        return;
      }
      if (typeof node === 'number' || typeof node === 'boolean') {
        scalars.add(node);
        return;
      }
      if (Array.isArray(node)) {
        node.forEach((item, i) => walk(item, [...path, i], [...shapes, node.length]));
        return;
      }
      if (isPlainObject(node)) {
        const own = new Set(Object.keys(node).map(written));
        for (const [k, v] of Object.entries(node)) {
          if (!marked(k)) keys.add(k);
          walk(v, [...path, written(k)], [...shapes, own]);
        }
      }
    };
    walk(parsed, [], []);
    try {
      collectObjectKeys(JSON.parse(body) as unknown, keys);
    } catch {
      // The body as written does not parse (a placeholder outside quotes).
    }
    return { keys, strings, scalars, secretLeaves };
  }
  return undefined;
}

export function alignedSecretLeaf(root: unknown, leaf: SecretLeaf): { value: unknown } | undefined {
  let cursor = root;
  for (const [depth, segment] of leaf.path.entries()) {
    const shape = leaf.shapes[depth]!;
    if (typeof shape === 'number') {
      if (!Array.isArray(cursor) || cursor.length !== shape) return undefined;
      cursor = cursor[segment as number];
    } else {
      if (!isPlainObject(cursor)) return undefined;
      const own = Object.entries(cursor)
        .filter(([key, value]) => shape.has(key) || !isAddedList(key, value))
        .map(([key]) => key);
      if (own.length !== shape.size || own.some((k) => !shape.has(k))) return undefined;
      if (!Object.hasOwn(cursor, segment)) return undefined;
      cursor = cursor[segment as string];
    }
  }
  return { value: cursor };
}

export function collectObjectKeys(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectObjectKeys(item, into);
  } else if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      into.add(k);
      collectObjectKeys(v, into);
    }
  }
}

/**
 * Register only unspelled keys with the log masker: registering `Type` or `States` would mask
 * those words everywhere.
 */
export function spelledKeysOf(properties: Record<string, unknown>): Set<string> {
  const keys = new Set<string>();
  collectObjectKeys(properties, keys);
  for (const key of sentinelDefinitionOf(properties)?.keys ?? []) keys.add(key);
  return keys;
}

export function someKeyIsUnspelled(value: unknown, spelled: (key: string) => boolean): boolean {
  if (Array.isArray(value)) return value.some((item) => someKeyIsUnspelled(item, spelled));
  if (isPlainObject(value)) {
    return Object.entries(value).some(
      ([k, v]) => !isAddedList(k, v) && (!spelled(k) || someKeyIsUnspelled(v, spelled))
    );
  }
  return false;
}

export function nameDefinitionSecrets(
  value: unknown,
  source: Record<string, unknown>,
  secrets: RecordedSecretValues
): unknown {
  if (value === null || typeof value !== 'object') return value;
  const sentinel = sentinelDefinitionOf(source);
  if (sentinel === undefined) {
    const plaintexts = [...secrets.keys()].filter((p) => p !== '');
    const keyHoldsSecret = (key: string): boolean =>
      plaintexts.some((p) => key === p || (p.length >= MIN_NEEDLE_LENGTH && key.includes(p)));
    if (someKeyIsUnspelled(value, (key) => !keyHoldsSecret(key))) return SECRET_MASK;
    return nameScalarSecrets(value, secrets);
  }
  if (someKeyIsUnspelled(value, (key) => sentinel.keys.has(key))) {
    return SECRET_MASK;
  }
  let out: unknown = value;
  for (const leaf of sentinel.secretLeaves) {
    if (alignedSecretLeaf(out, leaf) === undefined) return SECRET_MASK;
    if (leaf.outOfStringName !== undefined) {
      // Mask, not the expression: it re-resolves to JSON text, not what AWS decoded, so `--revert`
      // would write the wrong value.
      out = replaceAtPath(out, leaf.path, SECRET_MASK);
    }
  }
  return out;
}

export function replaceAtPath(
  root: unknown,
  path: ReadonlyArray<string | number>,
  leaf: unknown
): unknown {
  if (path.length === 0) return leaf;
  const [head, ...rest] = path;
  if (Array.isArray(root)) {
    const copy = [...root];
    copy[head as number] = replaceAtPath(root[head as number], rest, leaf);
    return copy;
  }
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  Object.assign(copy, root as Record<string, unknown>);
  copy[head as string] = replaceAtPath(
    (root as Record<string, unknown>)[head as string],
    rest,
    leaf
  );
  return copy;
}
