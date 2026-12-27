/**
 * What a property's value is written from, spelled out: parameters, producers' properties and
 * nested stacks are followed down to references and public text. Holds no resolved secret; only a
 * digest of it is recorded.
 */
import { createHash } from 'node:crypto';
import { declaresNoEcho } from '../noecho-declared.js';
import { propertyNamedBy } from '../secret-redaction/repeated-property.js';
import { dynamicReferenceSpans } from '../secret-redaction/redact-path.js';
import {
  mentionsDynamicReference,
  mentionsDynamicReferenceTo,
} from '../secret-redaction/recorded-secrecy.js';
import { canonicalJson } from './core.js';
import {
  conditionInput,
  getAttTarget,
  hasOpaqueAttributes,
  intrinsicKey,
  isPlainObject,
  NESTED_OUTPUT_PREFIX,
  newWalk,
  subPlaceholders,
  type ChildTemplateLoader,
  type MaskedInputSources,
  type Walk,
} from './input-walk.js';
import { getAttAttribute, isNestedStackRow } from './nested-outputs.js';
import { evaluatedString } from './public-references.js';

/** `closed`: made of references and public text only, so equal text is an equal value. */
export interface ValueText {
  text: unknown;
  closed: boolean;
  /** Holds both arms of a condition only a `NoEcho` value decides: another text may be unused. */
  undecided?: true;
  /** Reads a property through a resource, which may hold an earlier value of it. */
  held?: true;
  /** Digest of what the parent stack passed for it. */
  passed?: string;
  /** What the parameters of the nested stacks on the way bind, each trimmed at its ends. */
  bound?: readonly unknown[];
  /** Whether its secrets are at the versions the parent stack last sent; absent where unknown. */
  versions?: SentVersions;
}
export type SentVersions = 'moved' | 'kept';

interface Scope {
  walk: Walk;
  childTemplate: ChildTemplateLoader | undefined;
  parameter(name: string): ValueText;
  /** Tells the names of one stack from those of another. */
  own(node: unknown): ValueText;
  chain: readonly string[];
  steps: { left: number };
  seen: { undecided?: true; held?: true; bound?: unknown[] };
}

const MAX_STEPS = 10_000;
const PURE = new Set(['Fn::Join', 'Fn::Select', 'Fn::Split', 'Fn::Base64', 'Fn::ToJsonString']);
const NO_VALUE = { Ref: 'AWS::NoValue' };

class UnknownText extends Error {}

/** A plain `ssm` reference is read live and may be public: its value is compared elsewhere. */
const closedText = (text: unknown): ValueText => ({
  text,
  closed: !mentionsDynamicReferenceTo(canonicalJson(text), 'ssm'),
});

function evaluated(text: unknown): unknown {
  return evaluatedString(text) ?? text;
}

function expandAll(values: readonly unknown[], scope: Scope): ValueText {
  const parts = values.map((value) => expand(value, scope));
  return { text: parts.map(({ text }) => text), closed: parts.every(({ closed }) => closed) };
}

function attributeText(
  target: string,
  attribute: string | undefined,
  scope: Scope
): ValueText | undefined {
  const { walk } = scope;
  if (attribute === undefined || !Object.hasOwn(walk.resources, target)) return undefined;
  if (isNestedStackRow(target, walk)) return outputText(target, attribute, scope);
  if (hasOpaqueAttributes(target, walk)) return undefined;
  const definition = walk.resources[target];
  const properties = isPlainObject(definition) ? definition['Properties'] : undefined;
  const source = propertyNamedBy(properties, attribute);
  const step = `${target}.${attribute}`;
  if (source === undefined || walk.inProgress.has(step)) return undefined;
  walk.inProgress.add(step);
  scope.seen.held = true;
  try {
    return expand(source.value, scope);
  } finally {
    walk.inProgress.delete(step);
  }
}

function outputText(row: string, attribute: string, scope: Scope): ValueText | undefined {
  if (!attribute.startsWith(NESTED_OUTPUT_PREFIX)) return undefined;
  let loaded: ReturnType<ChildTemplateLoader>;
  try {
    loaded = scope.childTemplate?.(row);
  } catch {
    loaded = undefined;
  }
  if (loaded === undefined || scope.chain.includes(loaded.identity)) return undefined;
  const { template } = loaded;
  const outputs = isPlainObject(template.Outputs) ? template.Outputs : {};
  const name = attribute.slice(NESTED_OUTPUT_PREFIX.length);
  const output = Object.hasOwn(outputs, name) ? (outputs[name] as unknown) : undefined;
  if (!isPlainObject(output) || !Object.hasOwn(output, 'Value')) return undefined;
  const definition = scope.walk.resources[row];
  const properties = isPlainObject(definition) ? definition['Properties'] : undefined;
  const passed = isPlainObject(properties) ? properties['Parameters'] : undefined;
  if (passed !== undefined && (!isPlainObject(passed) || intrinsicKey(passed) !== undefined)) {
    return undefined;
  }
  const declared = isPlainObject(template.Parameters) ? template.Parameters : {};
  const own = (node: unknown): ValueText => ({
    text: scope.own({ row, node }).text,
    closed: false,
  });
  const written = expand(output['Value'], {
    ...scope,
    walk: newWalk({
      template,
      parameterInput: () => ({ kind: 'unknown' }),
      resolve: () => Promise.reject(new Error('a value text is never resolved')),
    }),
    childTemplate: loaded.childTemplate,
    chain: [...scope.chain, loaded.identity],
    own,
    parameter: (parameter) => {
      const spec = declared[parameter] as unknown;
      const node = { Ref: parameter };
      const given =
        passed !== undefined && Object.hasOwn(passed, parameter)
          ? expand(passed[parameter], scope)
          : isPlainObject(spec) && Object.hasOwn(spec, 'Default')
            ? closedText(spec['Default'])
            : own(node);
      const bound =
        isPlainObject(spec) && declaresNoEcho(spec) ? withoutBareText(given, own(node)) : given;
      (scope.seen.bound ??= []).push(bound.text);
      return bound;
    },
  });
  return { ...written, text: spelledTextOf(written.text) ?? written.text };
}

/** The digest of a short public-looking value could confirm it, so a `NoEcho` one is left out. */
function withoutBareText(given: ValueText, node: ValueText): ValueText {
  return mentionsDynamicReference(canonicalJson(given.text)) ? given : node;
}

function subText(operand: unknown, scope: Scope): ValueText {
  const text: unknown = Array.isArray(operand) ? operand[0] : operand;
  const variables: unknown = Array.isArray(operand) ? (operand[1] ?? {}) : {};
  if (typeof text !== 'string' || !isPlainObject(variables)) {
    return { text: { 'Fn::Sub': expand(operand, scope).text }, closed: false };
  }
  let closed = true;
  const named = new Map<string, unknown>();
  for (const name of subPlaceholders(text)) {
    const dot = name.indexOf('.');
    const part = Object.hasOwn(variables, name)
      ? expand(variables[name], scope)
      : dot > 0 && !name.startsWith('AWS::')
        ? expand({ 'Fn::GetAtt': [name.slice(0, dot), name.slice(dot + 1)] }, scope)
        : expand({ Ref: name }, scope);
    named.set(name, part.text);
    closed &&= part.closed;
  }
  const parts = text.split(/(\$\{[^}]*\})/).map((part) => {
    const name = /^\$\{([^}]*)\}$/.exec(part)?.[1];
    if (name === undefined || name === '') return part;
    return name.startsWith('!') ? `\${${name.slice(1)}}` : named.get(name);
  });
  return joinText('', parts, closed);
}

/** The text of a parameter or mapping that holds a reference: `Fn::Join` resolves it, a cut does not. */
function spelledTextOf(text: unknown): string | undefined {
  return isPlainObject(text) &&
    Object.keys(text).length === 1 &&
    typeof text['parameter'] === 'string'
    ? text['parameter']
    : undefined;
}

/** Text next to text is one text, however the template cuts it. */
function joinText(delimiter: string, parts: readonly unknown[], closed: boolean): ValueText {
  const flat: unknown[] = [];
  const push = (given: unknown): void => {
    const part = spelledTextOf(given) ?? given;
    const last = flat.at(-1);
    if (typeof part === 'string' && typeof last === 'string') flat[flat.length - 1] = last + part;
    else if (part !== '') flat.push(part);
  };
  parts.forEach((part, i) => {
    if (i > 0) push(delimiter);
    const inner =
      isPlainObject(part) && intrinsicKey(part) === 'Fn::Join' ? part['Fn::Join'] : undefined;
    if (Array.isArray(inner) && inner[0] === '' && Array.isArray(inner[1])) inner[1].forEach(push);
    else push(evaluated(part));
  });
  if (flat.length === 0) return { text: '', closed };
  if (flat.length === 1 && typeof flat[0] === 'string') return { text: flat[0], closed };
  return { text: { 'Fn::Join': ['', flat] }, closed };
}

function expand(value: unknown, scope: Scope): ValueText {
  if (--scope.steps.left < 0) throw new UnknownText();
  if (Array.isArray(value)) return expandAll(value, scope);
  if (!isPlainObject(value)) return closedText(value);
  const key = intrinsicKey(value);
  if (key === undefined) {
    const keys = Object.keys(value);
    const parts = expandAll(Object.values(value), scope);
    const texts = parts.text as unknown[];
    return {
      text: Object.fromEntries(keys.map((name, i) => [name, texts[i]])),
      closed: parts.closed,
    };
  }
  const operand = value[key];
  switch (key) {
    case 'Ref':
      if (operand === 'AWS::NoValue') return closedText(NO_VALUE);
      return typeof operand === 'string' && Object.hasOwn(scope.walk.parameters, operand)
        ? scope.parameter(operand)
        : scope.own(value);
    case 'Fn::GetAtt': {
      const target = getAttTarget(operand);
      const attribute = target === undefined ? undefined : getAttAttribute(operand, target);
      return (
        (target === undefined ? undefined : attributeText(target, attribute, scope)) ??
        scope.own(value)
      );
    }
    case 'Fn::Sub':
      return subText(operand, scope);
    case 'Fn::If': {
      if (!Array.isArray(operand) || operand.length !== 3 || typeof operand[0] !== 'string') {
        return { text: { [key]: expand(operand, scope).text }, closed: false };
      }
      const verdict = conditionInput(operand[0], scope.walk);
      if (typeof verdict === 'boolean') return expand(verdict ? operand[1] : operand[2], scope);
      scope.seen.undecided = true;
      const arms = expandAll(operand.slice(1), scope).text as unknown[];
      return { text: { [key]: [scope.own(operand[0]).text, ...arms] }, closed: false };
    }
    case 'Fn::FindInMap': {
      const names = expandAll(Array.isArray(operand) ? operand : [operand], scope);
      const texts = names.text as unknown[];
      let found: unknown = scope.walk.sources.template.Mappings;
      for (const name of texts.slice(0, 3)) {
        found =
          (typeof name === 'string' || typeof name === 'number') &&
          isPlainObject(found) &&
          Object.hasOwn(found, String(name))
            ? found[String(name)]
            : undefined;
      }
      if (found === undefined) return { text: { [key]: texts }, closed: false };
      return typeof found === 'string' && mentionsDynamicReference(found)
        ? closedText({ parameter: found })
        : closedText(found);
    }
    case 'Fn::Join': {
      if (Array.isArray(operand) && typeof operand[0] === 'string' && Array.isArray(operand[1])) {
        const parts = expandAll(operand[1], scope);
        const texts = parts.text as unknown[];
        // Such an element is dropped with its delimiter, or is a list of its own.
        const plain = texts.every(
          (text) => typeof text !== 'object' || (isPlainObject(text) && text !== NO_VALUE)
        );
        if (plain) return joinText(operand[0], texts, parts.closed);
        return { text: { [key]: [operand[0], texts] }, closed: parts.closed };
      }
      break;
    }
    default:
      break;
  }
  const args = expand(operand, scope);
  const text = { [key]: args.text };
  return {
    text: key === 'Fn::Select' ? selectText(args.text, text) : text,
    closed: args.closed && PURE.has(key),
  };
}

function splitOperand(list: unknown): [string, unknown] | undefined {
  const operand = isPlainObject(list) ? list['Fn::Split'] : undefined;
  return Array.isArray(operand) && operand.length === 2 && typeof operand[0] === 'string'
    ? (operand as [string, unknown])
    : undefined;
}

/** Takes out of the cut what holds no delimiter: literal text, and a piece already cut by it. */
function firstPiece(delimiter: string, text: unknown): unknown {
  const joined = isPlainObject(text) ? text['Fn::Join'] : undefined;
  const parts = (
    Array.isArray(joined) && joined[0] === '' && Array.isArray(joined[1])
      ? (joined[1] as unknown[])
      : [text]
  ).flatMap((part) => (typeof part === 'string' ? textAndReferences(part) : [part]));
  const out: unknown[] = [];
  for (const [i, part] of parts.entries()) {
    if (typeof part === 'string' && !mentionsDynamicReference(part)) {
      const end = part.indexOf(delimiter);
      out.push(end < 0 ? part : part.slice(0, end));
      if (end >= 0) break;
      continue;
    }
    const from = isPlainObject(part) ? part['Fn::Select'] : undefined;
    if (Array.isArray(from) && splitOperand(from[1])?.[0] === delimiter) {
      out.push(part);
      continue;
    }
    const rest = parts.length === 1 ? text : joinText('', parts.slice(i), true).text;
    out.push({ 'Fn::Select': [0, { 'Fn::Split': [delimiter, rest] }] });
    break;
  }
  return out.length === 1 ? out[0] : joinText('', out, true).text;
}

function textAndReferences(text: string): string[] {
  const parts: string[] = [];
  let at = 0;
  for (const { start, end } of dynamicReferenceSpans(text)) {
    parts.push(text.slice(at, start), text.slice(start, end));
    at = end;
  }
  return [...parts, text.slice(at)].filter((part) => part !== '');
}

function selectText(operand: unknown, whole: unknown): unknown {
  if (!Array.isArray(operand)) return whole;
  const cut = splitOperand(operand[1]);
  const spelled = cut && spelledTextOf(cut[1]);
  const piece = spelled?.split(cut![0])[Number(operand[0])];
  if (piece !== undefined) return { parameter: piece };
  if (cut !== undefined && cut[0].length === 1 && Number(operand[0]) === 0) {
    return firstPiece(cut[0], cut[1]);
  }
  if (!Array.isArray(operand[1])) return whole;
  const [index, list] = operand as [unknown, unknown[]];
  const at = Number(index);
  return Number.isInteger(at) && at >= 0 && at < list.length && !list.includes(NO_VALUE)
    ? list[at]
    : whole;
}

/** `undefined` where an input is not known this time. */
export function valueTextOf(value: unknown, sources: MaskedInputSources): ValueText | undefined {
  const own = (node: unknown): ValueText => ({ text: node, closed: false });
  const seen: Scope['seen'] = {};
  const passed = new Map<string, string>();
  const versions: Array<SentVersions | undefined> = [];
  try {
    const text = expand(value, {
      walk: newWalk(sources),
      childTemplate: sources.childTemplate,
      own,
      chain: [],
      seen,
      steps: { left: MAX_STEPS },
      parameter: (name) => {
        const input = sources.parameterInput(name);
        if (input.kind === 'unknown') throw new UnknownText();
        if (input.kind === 'value') return closedText(input.value);
        if (input.spelled !== undefined && input.from === undefined) {
          return closedText({ parameter: input.spelled });
        }
        const given = input.from ?? own({ Ref: name });
        passed.set(name, valueTextDigest(given));
        versions.push(given.versions);
        return given;
      },
    });
    return {
      ...text,
      ...(seen.undecided && { undecided: true }),
      ...(seen.held && { held: true }),
      ...(seen.bound && { bound: seen.bound }),
      ...(passed.size > 0 && { passed: passedDigest(passed) }),
      ...withVersions(versions),
    };
  } catch (error) {
    if (error instanceof UnknownText) return undefined;
    throw error;
  }
}

/**
 * What an output of a nested stack resolves from without a run of that stack, where it is built of
 * references and public text only. Not where it goes through a resource: a create-only property
 * keeps the value of before a rotation.
 */
export function referenceTextOfOutput(
  row: string,
  attribute: string,
  sources: MaskedInputSources,
  /** Collects the texts that a nested stack must bind as they are for this one to hold. */
  bound: unknown[] = []
): unknown {
  const found = valueTextOf({ 'Fn::GetAtt': [row, attribute] }, sources);
  if (
    found?.closed !== true ||
    found.held ||
    !mentionsDynamicReference(canonicalJson(found.text))
  ) {
    return undefined;
  }
  // Its record holds what an earlier cdkd bound, trimmed or not.
  if (found.bound?.some(spellsPadding)) return undefined;
  bound.push(...(found.bound ?? []));
  return holdsSpelledText(found.text) ? undefined : found.text;
}

function spellsPadding(text: unknown): boolean {
  const joined = isPlainObject(text) ? text['Fn::Join'] : undefined;
  const parts: unknown[] =
    Array.isArray(joined) && Array.isArray(joined[1]) ? (joined[1] as unknown[]) : [text];
  const [first, last] = [parts[0], parts.at(-1)];
  return (
    (typeof first === 'string' && /^[\t\n\r ]/.test(first)) ||
    (typeof last === 'string' && /[\t\n\r ]$/.test(last))
  );
}

function holdsSpelledText(text: unknown): boolean {
  if (text === null || typeof text !== 'object') return false;
  return spelledTextOf(text) !== undefined || Object.values(text).some(holdsSpelledText);
}

/** What a nested stack is told about its parameters: names of this stack are marked as such. */
export function passedValueTexts(
  parameters: unknown,
  sources: MaskedInputSources
): Map<string, ValueText> {
  const texts = new Map<string, ValueText>();
  if (!isPlainObject(parameters)) return texts;
  for (const [name, value] of Object.entries(parameters)) {
    const text = valueTextOf(value, sources);
    if (text !== undefined) {
      texts.set(name, {
        text: text.closed ? text.text : { above: text.text },
        closed: text.closed,
        ...(text.versions && { versions: text.versions }),
      });
    }
  }
  return texts;
}

const VALUE_TEXT_LAYOUT = 1;
export const VALUE_TEXT_MARK = 'v';
export const PASSED_TEXT_MARK = 'p';

function withVersions(all: ReadonlyArray<SentVersions | undefined>): { versions?: SentVersions } {
  if (all.includes('moved')) return { versions: 'moved' };
  return all.length > 0 && all.every((one) => one === 'kept') ? { versions: 'kept' } : {};
}

function passedDigest(passed: ReadonlyMap<string, string>): string {
  const digest = createHash('sha256')
    .update(canonicalJson([...passed].sort()))
    .digest('hex');
  return `${PASSED_TEXT_MARK}${digest}`;
}

export function valueTextDigest({ text, closed }: ValueText): string {
  const digest = createHash('sha256')
    .update(canonicalJson({ layout: VALUE_TEXT_LAYOUT, closed, text }))
    .digest('hex');
  return `${VALUE_TEXT_MARK}${digest}`;
}
