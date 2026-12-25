/** What a property holds where an earlier cdkd encoded the text of a reference, not its value. */
import { isDeepStrictEqual } from 'node:util';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { selectIndexPosition } from './intrinsic-resolver/context/refusals.js';
import { dynamicReferenceTokens } from './secret-redaction.js';
import { mentionsDynamicReference } from './secret-redaction/recorded-secrecy.js';

export interface ReferenceTextSources {
  template: CloudFormationTemplate;
  conditions: Record<string, boolean> | undefined;
  /** What a parameter holds, or the expression a parent stack passed for it. */
  parameter: (name: string) => unknown;
  resolve: (value: unknown) => Promise<unknown>;
  /** Reads the public references a `Fn::Join` or a `Fn::Sub` puts together, as every cdkd did. */
  asSent?: true;
}

/** `encoded`: the base64 of a text that holds a reference is part of `value`. */
interface TextForm {
  value: unknown;
  encoded: boolean;
}

/** The base64 of `{{resolve:` where it starts at each byte of a group of three. */
const ENCODED_OPENERS = [0, 1, 2].map((offset) => {
  const skipped = (3 - offset) % 3;
  const whole = Math.floor(('{{resolve:'.length - skipped) / 3) * 3;
  return Buffer.from('{{resolve:'.slice(skipped, skipped + whole)).toString('base64');
});

export const holdsEncodedReference = (text: string): boolean =>
  ENCODED_OPENERS.some((opener) => text.includes(opener));

const isPlain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isIntrinsic = (value: Record<string, unknown>): boolean => {
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
};

const fail = (): never => {
  throw new Error('not known here');
};

const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : fail();

/** `node` with every reference in it left as text. Throws where that is not known. */
export async function textForm(node: unknown, from: ReferenceTextSources): Promise<TextForm> {
  if (!isPlain(node) && !Array.isArray(node)) return { value: node, encoded: false };
  if (Array.isArray(node)) {
    const items = await Promise.all(node.map((item) => textForm(item, from)));
    return { value: items.map((i) => i.value), encoded: items.some((i) => i.encoded) };
  }
  if (!isIntrinsic(node)) {
    const entries = await Promise.all(
      Object.entries(node).map(async ([key, child]) => [key, await textForm(child, from)] as const)
    );
    return {
      value: Object.fromEntries(entries.map(([key, child]) => [key, child.value])),
      encoded: entries.some(([, child]) => child.encoded),
    };
  }
  const [key, operand] = Object.entries(node)[0]!;
  switch (key) {
    case 'Ref':
      return named(String(operand), node, from);
    case 'Fn::Base64': {
      const of = text((await textForm(operand, from)).value);
      return { value: Buffer.from(of).toString('base64'), encoded: mentionsDynamicReference(of) };
    }
    case 'Fn::Join': {
      const { value, encoded } = await textForm(operand, from);
      const [delimiter, parts] = value as [unknown, unknown];
      if (!Array.isArray(parts)) return fail();
      return { value: await sentText(parts.map(text).join(text(delimiter)), from), encoded };
    }
    case 'Fn::Split': {
      const { value, encoded } = await textForm(operand, from);
      const [delimiter, source] = value as [unknown, unknown];
      return { value: text(source).split(text(delimiter)), encoded };
    }
    case 'Fn::Select': {
      const { value, encoded } = await textForm(operand, from);
      const [index, list] = value as [unknown, unknown];
      const at = selectIndexPosition(index);
      return Array.isArray(list) && at !== undefined ? { value: list[at], encoded } : fail();
    }
    case 'Fn::If': {
      const [name, whenTrue, whenFalse] = operand as [string, unknown, unknown];
      const verdict = from.conditions?.[name];
      return verdict === undefined ? fail() : textForm(verdict ? whenTrue : whenFalse, from);
    }
    case 'Fn::Sub': {
      const [source, ...maps] = Array.isArray(operand) ? (operand as unknown[]) : [operand];
      if (typeof source !== 'string') return fail();
      const own = Object.assign({}, ...[...maps].reverse()) as Record<string, unknown>;
      let encoded = false;
      const parts: string[] = [];
      let cursor = 0;
      for (const match of source.matchAll(/\$\{([^}]+)\}/g)) {
        const name = match[1]!;
        parts.push(source.slice(cursor, match.index));
        cursor = match.index + match[0].length;
        if (name.startsWith('!')) {
          parts.push(`\${${name.slice(1)}}`);
          continue;
        }
        const part = Object.hasOwn(own, name)
          ? await textForm(own[name], from)
          : await named(name, { 'Fn::Sub': match[0] }, from);
        encoded ||= part.encoded;
        parts.push(text(part.value));
      }
      return { value: await sentText(parts.join('') + source.slice(cursor), from), encoded };
    }
    case 'Fn::FindInMap': {
      const [map, top, second, options] = operand as unknown[];
      const names = (await textForm([map, top, second], from)).value as unknown[];
      const entry = names.reduce<unknown>(
        (at, name) => (isPlain(at) && Object.hasOwn(at, text(name)) ? at[text(name)] : undefined),
        from.template.Mappings
      );
      if (entry !== undefined) return { value: entry, encoded: false };
      const fallback = isPlain(options) ? options['DefaultValue'] : undefined;
      return fallback === undefined ? fail() : textForm(fallback, from);
    }
    default:
      return resolved(node, from);
  }
}

async function sentText(joined: string, from: ReferenceTextSources): Promise<string> {
  let out = joined;
  if (from.asSent !== true) return out;
  for (const token of new Set(dynamicReferenceTokens(joined))) {
    if (!token.startsWith('{{resolve:ssm:')) continue;
    out = out.split(token).join(text(await from.resolve(token)));
  }
  return out;
}

async function named(name: string, node: unknown, from: ReferenceTextSources): Promise<TextForm> {
  const held = from.parameter(name);
  if (held === undefined) return resolved(node, from);
  return isPlain(held) || Array.isArray(held)
    ? textForm(held, from)
    : { value: held, encoded: typeof held === 'string' && holdsEncodedReference(held) };
}

async function resolved(node: unknown, from: ReferenceTextSources): Promise<TextForm> {
  const value = await from.resolve(structuredClone(node));
  const json = JSON.stringify(value) ?? '';
  // Kept as written, or masked: neither is what was sent.
  if (json.includes('"Ref"') || json.includes('"Fn::') || json.includes('***')) return fail();
  return { value, encoded: false };
}

/** Whether `node` reads any text that holds a reference; asks nothing of AWS. */
export function readsReference(node: unknown, from: ReferenceTextSources): boolean {
  if (typeof node === 'string') return mentionsDynamicReference(node);
  if (Array.isArray(node)) return node.some((item) => readsReference(item, from));
  if (!isPlain(node)) return false;
  if (Object.hasOwn(node, 'Fn::FindInMap')) return true;
  const names = [
    ...(typeof node['Ref'] === 'string' ? [node['Ref']] : []),
    ...(Object.hasOwn(node, 'Fn::Sub')
      ? [...(JSON.stringify(node['Fn::Sub']) ?? '').matchAll(/\$\{([^}!]+)\}/g)].map((m) => m[1]!)
      : []),
  ];
  return (
    names.some((name) => spellsAnyReference(from.parameter(name))) ||
    Object.values(node).some((child) => readsReference(child, from))
  );
}

/** Stands for the text of a passed parameter that cannot be told from the template. */
export const UNKNOWN_TEXT: unique symbol = Symbol('unknown text');

/** The parameters of a nested stack that an earlier cdkd gave the text of a reference, or may have. */
export async function referenceTextsPassed(
  parameters: unknown,
  from: Omit<ReferenceTextSources, 'resolve' | 'asSent'>
): Promise<Map<string, unknown>> {
  const texts = new Map<string, unknown>();
  if (!isPlain(parameters)) return texts;
  const known: ReferenceTextSources = {
    ...from,
    asSent: true,
    parameter: (name) => knownText(from.parameter(name)),
    resolve: async () => fail(),
  };
  for (const [name, expression] of Object.entries(parameters)) {
    const value = await textForm(expression, known).then(
      (form) => form.value,
      () => UNKNOWN_TEXT
    );
    if (value === UNKNOWN_TEXT || spellsAnyReference(value)) texts.set(name, value);
  }
  return texts;
}

/** Whether a text holds a reference, as it is or encoded. */
export const spellsAnyReference = (value: unknown): boolean =>
  mentionsDynamicReference(JSON.stringify(value) ?? '') ||
  stringsIn(value).some(holdsEncodedReference);

const knownText = (value: unknown): unknown => (value === UNKNOWN_TEXT ? fail() : value);

/** The positions of `stored` that hold what `node` gives with its references encoded as text. */
export const encodedReferenceLeaves = (
  node: unknown,
  stored: unknown,
  from: ReferenceTextSources
): Promise<(string | number)[][]> => leavesWhere(holdsEncodedForm, node, stored, from);

/** A read of an output, or of a recorded answer, that may give text an earlier cdkd stored. */
function readsStoredText(node: unknown, from: DroppedSources): boolean {
  if (Array.isArray(node)) return node.some((item) => readsStoredText(item, from));
  if (!isPlain(node)) return false;
  if (Object.hasOwn(node, 'Fn::ImportValue') || Object.hasOwn(node, 'Fn::GetStackOutput')) {
    return true;
  }
  const attribute = node['Fn::GetAtt'];
  const names = [
    ...(attribute === undefined
      ? []
      : [String(Array.isArray(attribute) ? attribute[0] : attribute).split('.')[0]!]),
    ...[...(JSON.stringify(node['Fn::Sub']) ?? '').matchAll(/\$\{([^}!.]+)\./g)].map((m) => m[1]!),
  ];
  return (
    names.some(
      (name) =>
        from.template.Resources?.[name]?.Type === 'AWS::CloudFormation::Stack' ||
        mentionsDynamicReference(JSON.stringify(from.resources[name]?.attributes) ?? '')
    ) || Object.values(node).some((child) => readsStoredText(child, from))
  );
}

interface DroppedSources extends ReferenceTextSources {
  resources: Readonly<Record<string, ResourceState>>;
}

/**
 * The positions of `stored` whose text holds a reference that `node` is known to give no longer.
 * A position whose text cannot be told is not among them.
 */
export const droppedReferenceLeaves = (
  node: unknown,
  stored: unknown,
  from: DroppedSources
): Promise<(string | number)[][]> =>
  leavesWhere(dropsReference, node, stored, {
    ...from,
    parameter: (name) => knownText(from.parameter(name)),
    resolve: async (value) => (readsStoredText(value, from) ? fail() : from.resolve(value)),
  });

type LeafTest = (node: unknown, stored: unknown, from: ReferenceTextSources) => Promise<boolean>;

async function leavesWhere(
  test: LeafTest,
  node: unknown,
  stored: unknown,
  from: ReferenceTextSources,
  path: readonly (string | number)[] = []
): Promise<(string | number)[][]> {
  if (Array.isArray(node)) {
    if (!Array.isArray(stored) || stored.length !== node.length) return [];
    const found = await Promise.all(
      node.map((item, i) => leavesWhere(test, item, stored[i], from, [...path, i]))
    );
    return found.flat();
  }
  if (isPlain(node) && !isIntrinsic(node)) {
    if (!isPlain(stored)) return [];
    const found = await Promise.all(
      Object.entries(node).map(([key, child]) =>
        Object.hasOwn(stored, key)
          ? leavesWhere(test, child, stored[key], from, [...path, key])
          : []
      )
    );
    return found.flat();
  }
  const branch = isPlain(node) ? node['Fn::If'] : undefined;
  if (Array.isArray(branch)) {
    const verdict = from.conditions?.[String(branch[0])];
    return verdict === undefined
      ? []
      : leavesWhere(test, verdict ? branch[1] : branch[2], stored, from, path);
  }
  return (await test(node, stored, from).catch(() => false)) ? [[...path]] : [];
}

const stringsIn = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : value !== null && typeof value === 'object'
      ? Object.values(value).flatMap((child) => stringsIn(child))
      : [];

/** Every reference whose text the strings of `value` encode, once for each time it is there. */
export const encodedReferencesIn = (value: unknown): string[] =>
  stringsIn(value).flatMap((text) =>
    holdsEncodedReference(text) ? dynamicReferenceTokens(encodedRun(text).bytes) : []
  );

const referencesIn = (value: unknown): string[] => [
  ...stringsIn(value).flatMap((text) => dynamicReferenceTokens(text)),
  ...encodedReferencesIn(value).map((token) => `encoded ${token}`),
];

async function dropsReference(
  node: unknown,
  stored: unknown,
  from: ReferenceTextSources
): Promise<boolean> {
  const held = referencesIn(stored);
  if (held.length === 0) return false;
  for (const as of [from, { ...from, asSent: true as const }]) {
    const left = referencesIn((await textForm(node, as)).value);
    const all = held.every((token) => {
      const at = left.indexOf(token);
      if (at >= 0) left.splice(at, 1);
      return at >= 0;
    });
    if (all) return false;
  }
  return true;
}

async function holdsEncodedForm(
  node: unknown,
  stored: unknown,
  from: ReferenceTextSources
): Promise<boolean> {
  if (!isPlain(node)) return false;
  if (readsReference(node, from)) {
    for (const as of [from, { ...from, asSent: true as const }]) {
      const form = await textForm(node, as);
      if (form.encoded && isDeepStrictEqual(form.value, stored)) return true;
    }
  }
  // A parent hands a public reference down as its value, so only `stored` tells the text.
  if (typeof stored !== 'string' || !holdsEncodedReference(stored)) return false;
  const now = await withEncodedValues(stored, from);
  return now !== stored && now === (await from.resolve(structuredClone(node)));
}

/** The base64 text in `stored` that encodes a reference. */
function encodedRun(stored: string): { start: number; end: number; bytes: string } {
  const at = ENCODED_OPENERS.map((opener) => stored.indexOf(opener)).filter((i) => i >= 0);
  const first = Math.min(...at);
  // Bytes before the reference come back as they were, wherever the encoded text starts.
  const before = /[A-Za-z0-9+/]*$/.exec(stored.slice(0, first))![0].length;
  const start = first - (before - (before % 4));
  const run = /^[A-Za-z0-9+/]+={0,2}/.exec(stored.slice(start))![0];
  return { start, end: start + run.length, bytes: Buffer.from(run, 'base64').toString('latin1') };
}

/** `stored` with the public references in the text it encodes replaced by their values. */
async function withEncodedValues(stored: string, from: ReferenceTextSources): Promise<string> {
  const { start, end, bytes } = encodedRun(stored);
  let out = bytes;
  for (const token of new Set(dynamicReferenceTokens(bytes))) {
    const value = await from.resolve(Buffer.from(token, 'latin1').toString('utf8'));
    if (typeof value !== 'string') return stored;
    out = out.split(token).join(Buffer.from(value).toString('latin1'));
  }
  const encoded = Buffer.from(out, 'latin1').toString('base64');
  return stored.slice(0, start) + encoded + stored.slice(end);
}
