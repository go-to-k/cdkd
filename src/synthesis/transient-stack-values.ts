import { createHash, randomBytes } from 'node:crypto';
import { MacroExpansionError } from '../utils/error-handler.js';
import { displayIdent } from '../utils/display-safe.js';
import { defineOwnKey } from '../utils/own-keys.js';
import { boundParameterText } from '../utils/parameter-types.js';
import { MIN_NEEDLE_LENGTH } from '../deployment/secret-redaction/rules.js';

/**
 * A value the transient expansion stack holds in place of the deploy's own, and the reference
 * it stands for. `AWS::LanguageExtensions` resolves `Ref` / `Fn::Sub` of pseudo parameters and
 * parameters into literals, so each such value must be unique enough to find and restore.
 */
export interface TransientValue {
  sentinel: string;
  ref: string;
  /** The real value needs JSON escaping, which a `Ref` inside a JSON string does not apply. */
  jsonUnsafe?: boolean;
}

/** `seed`: another macro may derive a logical ID from what it reads, so repeat the token. */
export function newSentinelToken(seed?: string): string {
  if (seed !== undefined) return createHash('sha256').update(seed).digest('hex').slice(0, 16);
  return randomBytes(8).toString('hex');
}

export function stringSentinel(token: string, index: number): string {
  return `cdkdmx${token}p${index}x`;
}

/** Fixed width, so one sentinel is never a prefix of another. */
export function numberSentinel(token: string, index: number): string {
  const digits = BigInt(`0x${token}`).toString().padStart(20, '0').slice(-10);
  return `9${digits}${String(index).padStart(4, '0')}`;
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
  jsonUnsafe?: boolean;
}

function buildMatchers(stackName: string, values: readonly TransientValue[]): Matcher[] {
  return [
    ...values.map((v) => ({
      pattern: new RegExp(escapeRegExp(v.sentinel), 'g'),
      ref: v.ref,
      ...(v.jsonUnsafe === true && { jsonUnsafe: true }),
    })),
    { pattern: stackIdPattern(stackName), ref: 'AWS::StackId' },
    { pattern: new RegExp(escapeRegExp(stackName), 'g'), ref: 'AWS::StackName' },
  ];
}

type Piece = string | { ref: string };

function split(text: string, matchers: readonly Matcher[]): Piece[] {
  let pieces: Piece[] = [text];
  for (const m of matchers) {
    pieces = pieces.flatMap((p): Piece[] => {
      if (typeof p !== 'string') return [p];
      const out: Piece[] = [];
      let last = 0;
      for (const hit of p.matchAll(m.pattern)) {
        out.push(p.slice(last, hit.index));
        out.push({ ref: m.ref });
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
  if (pieces.length === 1) return { Ref: (pieces[0] as { ref: string }).ref };
  return {
    'Fn::Join': ['', pieces.map((p) => (typeof p === 'string' ? p : { Ref: p.ref }))],
  };
}

function restoreSubTemplate(text: string, matchers: readonly Matcher[]): string {
  return split(text, matchers)
    .map((p) => (typeof p === 'string' ? p : '${' + p.ref + '}'))
    .join('');
}

function refsIn(text: string, matchers: readonly Matcher[]): string[] {
  return split(text, matchers).flatMap((p) => (typeof p === 'string' ? [] : [p.ref]));
}

function isJsonDocument(text: string): boolean {
  const head = text.trimStart()[0];
  if (head !== '{' && head !== '[') return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function refuseUnescapedJson(text: string, matchers: readonly Matcher[], path: string): void {
  const unsafe = matchers.filter((m) => m.jsonUnsafe === true);
  if (unsafe.length === 0) return;
  const quoted = unsafe.find((m) =>
    [...text.matchAll(m.pattern)].some(
      (hit) => text[hit.index - 1] === '"' || text[hit.index + hit[0].length] === '"'
    )
  );
  const hit = quoted?.ref ?? (isJsonDocument(text) ? refsIn(text, unsafe)[0] : undefined);
  if (hit === undefined) return;
  throw new MacroExpansionError(
    `Macro expansion wrote parameter ${displayIdent(hit)} into the JSON document at ` +
      `${displayIdent(path)}, and its value holds characters JSON must escape, which cdkd cannot ` +
      `do once the value is a reference again. Pass that value without quotes, backslashes or ` +
      `control characters, or build the document with Fn::Join.`
  );
}

function walk(node: unknown, matchers: readonly Matcher[], path: string): unknown {
  if (typeof node === 'string') {
    refuseUnescapedJson(node, matchers, path);
    return restoreString(node, matchers);
  }
  if (typeof node === 'number') {
    const restored = restoreString(String(node), matchers);
    return typeof restored === 'string' ? node : restored;
  }
  if (Array.isArray(node)) return node.map((v, i) => walk(v, matchers, `${path}[${i}]`));
  if (node === null || typeof node !== 'object') return node;

  const record = node as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === 'Fn::Sub') {
    const sub = record['Fn::Sub'];
    if (typeof sub === 'string') {
      refuseUnescapedJson(sub, matchers, path);
      return { 'Fn::Sub': restoreSubTemplate(sub, matchers) };
    }
    if (Array.isArray(sub) && typeof sub[0] === 'string') {
      refuseUnescapedJson(sub[0], matchers, path);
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
          `or a map key).`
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
    if (key === 'Parameters') continue;
    const text = JSON.stringify(value) ?? '';
    if (residue.some((r) => r !== '' && text.includes(r))) {
      throw new MacroExpansionError(
        `Macro expansion wrote a value derived from cdkd's transient expansion stack (part of ` +
          `its name or stack ID, or of a parameter cdkd stands in for) into ${displayIdent(key)}. ` +
          `It would change on every deploy. Use AWS::StackName, AWS::StackId and the parameter ` +
          `whole, outside Fn::Select / Fn::Split.`
      );
    }
  }
  return out as T;
}

function bodyText(template: unknown): string {
  if (template === null || typeof template !== 'object') return '';
  return Object.entries(template as Record<string, unknown>)
    .filter(([key]) => key !== 'Parameters')
    .map(([, value]) => JSON.stringify(value) ?? '')
    .join('\n');
}

/**
 * A NoEcho parameter cdkd could not stand a sentinel in for was sent with its Default; one the
 * expansion wrote in (absent from `original`, present after) is a literal no mask can find again.
 */
export function refuseLiteralNoEcho(
  original: unknown,
  expanded: unknown,
  literals: ReadonlyArray<{ key: string; value: string }>,
  transforms: readonly string[]
): void {
  if (literals.length === 0) return;
  const before = bodyText(original);
  const after = bodyText(expanded);
  for (const { key, value } of literals) {
    // CloudFormation binds the value trimmed, list members too, before the macro reads it.
    const needles = [
      value,
      boundParameterText(value),
      ...value.split(',').flatMap((m) => [m, m.trim()]),
    ]
      .filter((n) => n.length >= MIN_NEEDLE_LENGTH)
      .map((n) => JSON.stringify(n).slice(1, -1));
    if (needles.some((n) => after.includes(n) && !before.includes(n))) {
      throw new MacroExpansionError(
        `Macro expansion wrote the value of NoEcho parameter ${displayIdent(key)} into the ` +
          `template, where cdkd cannot mask it. cdkd sends a stand-in value instead only when ` +
          `the parameter is a String or Number without AllowedValues and its AllowedPattern, ` +
          `length and value limits accept one; relax those, or keep the parameter out of what ` +
          `${transforms.map((t) => displayIdent(t)).join(', ')} resolves.`
      );
    }
  }
}
