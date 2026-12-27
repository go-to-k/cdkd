/**
 * An `Fn::Equals` operand built from a parameter whose text `Ref` withholds in Conditions (it may be
 * a secret). The text is evaluated here alone: never logged, recorded, sent or resolved further;
 * each parameter read records what its `Ref` records.
 */

import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import type { ResolverContext } from './context.js';
import {
  boundValueScope,
  cfnIndexOfText,
  heldConditionText,
  isPublicIndexText,
  withheldConditionText,
} from '../scalar-spelling.js';
import { selectIndexPosition } from './context/refusals.js';
import type { ParameterDefinition } from './support.js';
import {
  recordInheritedParameterSecrets,
  recordNoEchoParameterValue,
} from './parameter-secrets.js';

/** Thrown inside the evaluation: the operand takes the ordinary resolution, on its bound numbers. */
class Abort extends Error {}

type Value = string | number | boolean | readonly Value[];

type WithheldOperands = readonly [{ value: unknown } | undefined, { value: unknown } | undefined];

/** The parameters an evaluation read, recorded unless it leaves the closed set. */
type Reads = Map<string, { definition: ParameterDefinition | undefined; value: unknown }>;

const SUB_VARIABLE = /\$\{([^}]*)\}/g;

/** Whether `node` reads a withheld parameter through a `Ref` or an `Fn::Sub` variable. */
export function readsWithheld(node: unknown, context: ResolverContext): boolean {
  return readsParameterWhere(node, (name) => withheldConditionText(context, name) !== undefined);
}

function readsParameterWhere(node: unknown, matches: (name: string) => boolean): boolean {
  if (Array.isArray(node)) return node.some((item) => readsParameterWhere(item, matches));
  if (node === null || typeof node !== 'object') return false;
  const record = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (key === 'Ref' && typeof value === 'string' && matches(value)) return true;
    if (key === 'Fn::Sub') {
      const text = Array.isArray(value) ? (value as unknown[])[0] : value;
      if (typeof text === 'string') {
        for (const [, name] of text.matchAll(SUB_VARIABLE)) {
          if (name !== undefined && matches(name)) return true;
        }
      }
    }
    if (readsParameterWhere(value, matches)) return true;
  }
  return false;
}

/**
 * The values CloudFormation compares for `Fn::Equals`'s operands: undefined for one reading no
 * withheld text. Undefined for both when one leaves the closed set below (a miss and an out-of-range index
 * included): the caller then resolves both as main does, so no built text meets a number.
 */
export async function withheldTextOperands(
  resolver: IntrinsicFunctionResolver,
  operands: readonly [unknown, unknown],
  context: ResolverContext
): Promise<WithheldOperands | undefined> {
  if (context.heldParameterTexts === undefined || context.heldParameterTexts.size === 0) {
    return undefined;
  }
  const evaluated = (operand: unknown): boolean =>
    !(operand !== null && typeof operand === 'object' && 'Ref' in operand) &&
    readsWithheld(operand, context);
  if (
    operands.some((operand) => evaluated(operand) && hasComputedIndex(operand)) &&
    operands.some((operand) => readsHeldAtBoundIndex(operand, context))
  ) {
    return undefined;
  }
  const reads: Reads = new Map();
  const out: Array<{ value: unknown } | undefined> = [];
  try {
    for (const operand of operands) {
      out.push(
        evaluated(operand)
          ? { value: await evaluate(resolver, operand, context, reads) }
          : undefined
      );
    }
  } catch (error) {
    if (error instanceof Abort) return undefined;
    recordReads(resolver, reads, context);
    throw error;
  }
  if (out.every((value) => value === undefined)) return undefined;
  recordReads(resolver, reads, context);
  return [out[0], out[1]];
}

/** Whether `node` holds an `Fn::Select` whose index is not a literal. */
function hasComputedIndex(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasComputedIndex);
  if (node === null || typeof node !== 'object') return false;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'Fn::Select' && Array.isArray(value)) {
      const index: unknown = value[0];
      if (index !== null && typeof index === 'object') return true;
    }
    if (hasComputedIndex(value)) return true;
  }
  return false;
}

/**
 * Whether `node` holds an `Fn::Select` whose index `resolveSelect` reads on bound numbers and that
 * reads a held parameter: it can pick another member than CloudFormation, so no text may meet it.
 */
function readsHeldAtBoundIndex(node: unknown, context: ResolverContext): boolean {
  if (Array.isArray(node)) return node.some((item) => readsHeldAtBoundIndex(item, context));
  if (node === null || typeof node !== 'object') return false;
  const held = context.heldParameterTexts;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'Fn::Select' && Array.isArray(value) && value.length === 2) {
      const [index, list] = value as unknown[];
      const bound = !(isPublicIndexText(index, context) && isPublicIndexText(list, context));
      if (bound && readsParameterWhere(index, (name) => held?.has(name) === true)) return true;
    }
    if (readsHeldAtBoundIndex(value, context)) return true;
  }
  return false;
}

/** What each `Ref` records, so the pass's other lines mask these parameters as before. */
function recordReads(
  resolver: IntrinsicFunctionResolver,
  reads: Reads,
  context: ResolverContext
): void {
  for (const [name, { definition, value }] of reads) {
    recordNoEchoParameterValue(resolver, definition, value, context);
    recordInheritedParameterSecrets(resolver, name, value, context);
  }
}

function text(value: Value): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new Abort();
}

/** `Fn::Split` and `Fn::Base64` refuse a number: the ordinary resolution words that. */
function source(value: Value): string {
  if (typeof value !== 'string') throw new Abort();
  return value;
}

function plain(value: string): string {
  if (value.includes('{{resolve:')) throw new Abort();
  return value;
}

function list(value: Value): readonly Value[] {
  if (!Array.isArray(value)) throw new Abort();
  return value as readonly Value[];
}

function literal(value: unknown): Value {
  if (typeof value === 'string') return plain(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(literal);
  throw new Abort();
}

async function evaluate(
  resolver: IntrinsicFunctionResolver,
  node: unknown,
  context: ResolverContext,
  reads: Reads
): Promise<Value> {
  if (typeof node === 'string') return plain(node);
  if (typeof node === 'number' || typeof node === 'boolean') return node;
  if (Array.isArray(node)) {
    const out: Value[] = [];
    for (const item of node) out.push(await evaluate(resolver, item, context, reads));
    return out;
  }
  if (node === null || typeof node !== 'object') throw new Abort();
  const entries = Object.entries(node as Record<string, unknown>);
  if (entries.length !== 1) throw new Abort();
  const [fn, args] = entries[0]!;
  const parts = Array.isArray(args) ? (args as unknown[]) : undefined;
  switch (fn) {
    case 'Ref':
      if (typeof args !== 'string') throw new Abort();
      return await ref(resolver, args, context, reads);
    case 'Fn::Join': {
      if (parts?.length !== 2 || typeof parts[0] !== 'string') throw new Abort();
      const items = list(await evaluate(resolver, parts[1], context, reads));
      return plain(items.map(text).join(parts[0]));
    }
    case 'Fn::Sub':
      return await sub(resolver, args, context, reads);
    case 'Fn::Select': {
      if (parts?.length !== 2) throw new Abort();
      const [index, from] = parts;
      const at =
        typeof index === 'number'
          ? Number.isInteger(index)
            ? index
            : undefined
          : typeof index === 'string'
            ? cfnIndexOfText(index)
            : await computedIndex(resolver, index, from, context);
      const items = list(await evaluate(resolver, from, context, reads));
      if (at === undefined || at < 0 || at >= items.length) throw new Abort();
      return items.at(at)!;
    }
    case 'Fn::Split': {
      if (parts?.length !== 2 || typeof parts[0] !== 'string' || parts[0] === '') throw new Abort();
      return source(await evaluate(resolver, parts[1], context, reads)).split(parts[0]);
    }
    case 'Fn::FindInMap':
      if (parts === undefined || parts.length < 3 || parts.length > 4) throw new Abort();
      return await findInMap(resolver, parts, context, reads);
    case 'Fn::Base64':
      return Buffer.from(source(await evaluate(resolver, args, context, reads)), 'utf8').toString(
        'base64'
      );
    default:
      throw new Abort();
  }
}

/** An index no withheld text reaches, read as `resolveSelect` reads it; a refusal is its to word. */
async function computedIndex(
  resolver: IntrinsicFunctionResolver,
  index: unknown,
  from: unknown,
  context: ResolverContext
): Promise<number | undefined> {
  if (index === null || typeof index !== 'object' || readsWithheld(index, context)) {
    return undefined;
  }
  if (isPublicIndexText(index, context) && isPublicIndexText(from, context)) {
    const value = await resolver.resolveValue(index, context);
    const readable =
      typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
    return readable ? cfnIndexOfText(String(value)) : undefined;
  }
  return selectIndexPosition(await resolver.resolveValue(index, boundValueScope(context)));
}

async function ref(
  resolver: IntrinsicFunctionResolver,
  name: string,
  context: ResolverContext,
  reads: Reads
): Promise<Value> {
  const declared = context.template.Parameters;
  if (declared != null && Object.hasOwn(declared, name)) {
    if (context.heldNoEcho?.own.has(name)) throw new Abort();
    if (context.parameters === undefined || !Object.hasOwn(context.parameters, name)) {
      throw new Abort();
    }
    const value = context.parameters[name];
    reads.set(name, { definition: declared[name] as ParameterDefinition | undefined, value });
    return literal(
      withheldConditionText(context, name) ?? heldConditionText(context, name) ?? value
    );
  }
  // A pseudo parameter takes no input from the operand.
  if (!name.startsWith('AWS::') || name === 'AWS::NoValue') throw new Abort();
  return literal(await resolver.resolveValue({ Ref: name }, context));
}

async function sub(
  resolver: IntrinsicFunctionResolver,
  args: unknown,
  context: ResolverContext,
  reads: Reads
): Promise<string> {
  const [body, variables] = Array.isArray(args) ? (args as unknown[]) : [args, undefined];
  if (typeof body !== 'string' || (Array.isArray(args) && args.length !== 2)) throw new Abort();
  plain(body);
  const values = new Map<string, string>();
  if (variables !== undefined) {
    if (variables === null || typeof variables !== 'object' || Array.isArray(variables)) {
      throw new Abort();
    }
    for (const [key, value] of Object.entries(variables)) {
      values.set(key, text(await evaluate(resolver, value, context, reads)));
    }
  }
  let out = '';
  let last = 0;
  for (const match of body.matchAll(SUB_VARIABLE)) {
    const name = match[1]!;
    out += body.slice(last, match.index);
    last = match.index + match[0].length;
    if (name.startsWith('!')) {
      out += `\${${name.slice(1)}}`;
      continue;
    }
    const known = values.get(name);
    if (known !== undefined) {
      out += known;
      continue;
    }
    if (name.includes('.')) throw new Abort();
    out += text(await ref(resolver, name, context, reads));
  }
  return plain(out + body.slice(last));
}

async function findInMap(
  resolver: IntrinsicFunctionResolver,
  parts: readonly unknown[],
  context: ResolverContext,
  reads: Reads
): Promise<Value> {
  const [mapNode, topNode, secondNode, options] = parts;
  const mapName = text(await evaluate(resolver, mapNode, context, reads));
  const top = text(await evaluate(resolver, topNode, context, reads));
  const second = text(await evaluate(resolver, secondNode, context, reads));
  if (options !== undefined) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new Abort();
    }
    if (!Object.hasOwn(options, 'DefaultValue') || Object.keys(options).length !== 1) {
      throw new Abort();
    }
  }
  const mappings = context.template.Mappings as Record<string, unknown> | null | undefined;
  const map = mappings != null && Object.hasOwn(mappings, mapName) ? mappings[mapName] : undefined;
  const keys =
    map !== null && typeof map === 'object' && Object.hasOwn(map, top)
      ? (map as Record<string, unknown>)[top]
      : undefined;
  if (keys !== null && typeof keys === 'object' && Object.hasOwn(keys, second)) {
    return literal((keys as Record<string, unknown>)[second]);
  }
  if (options !== undefined) {
    return await evaluate(
      resolver,
      (options as Record<string, unknown>)['DefaultValue'],
      context,
      reads
    );
  }
  throw new Abort();
}
