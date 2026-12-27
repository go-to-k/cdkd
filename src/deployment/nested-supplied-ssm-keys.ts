import { isDeepStrictEqual } from 'node:util';
import { TemplateParser } from '../analyzer/template-parser.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { isReadableBag, type ResourceState, type StackState } from '../types/state.js';
import { boundParameterText, isSsmParameterType } from '../utils/parameter-types.js';
import type { ResolverContext } from './intrinsic-resolver/context.js';
import type { IntrinsicFunctionResolver } from './intrinsic-function-resolver.js';
import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';

const asBag = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && isReadableBag(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Whether a nested row passes any value to an SSM-typed parameter of its child. */
export function passesSsmKey(template: CloudFormationTemplate, given: unknown): boolean {
  const declared = asBag(given);
  if (declared === undefined) return false;
  return Object.entries(template.Parameters ?? {}).some(
    ([name, definition]) =>
      Object.hasOwn(declared, name) &&
      isSsmParameterType((definition as { Type?: unknown } | undefined)?.Type)
  );
}

/**
 * What the row sent each parameter of its child, as text: the template's literal, else the
 * row's record. A masked one is left out.
 */
function sentTexts(
  template: CloudFormationTemplate,
  given: unknown,
  row: ResourceState | undefined
): Map<string, string> {
  const declared = asBag(given) ?? {};
  const recorded = asBag(asBag(row?.properties)?.['Parameters']) ?? {};
  const texts = new Map<string, string>();
  for (const name of Object.keys(template.Parameters ?? {})) {
    if (!Object.hasOwn(declared, name)) continue;
    const literal = declared[name];
    const value = typeof literal === 'string' ? literal : recorded[name];
    if (typeof value === 'string' && !holdsMaskLeaf(value)) texts.set(name, value);
  }
  return texts;
}

const SENTINEL = '\u0000cdkd-9468-unbound\u0000';

/**
 * Whether a resource of the child still holds what an earlier cdkd sent for it when it bound each
 * SSM-typed parameter the row passes to the key text itself, where that key made a difference.
 */
export async function holdsSuppliedSsmKey(args: {
  template: CloudFormationTemplate;
  given: unknown;
  row: ResourceState | undefined;
  state: StackState;
  ownDefaults: Record<string, unknown>;
  resolver: IntrinsicFunctionResolver;
  stackName: string;
}): Promise<boolean> {
  const { template, state, resolver } = args;
  const sent = sentTexts(template, args.given, args.row);
  const keyed = new Map(
    [...sent].filter(([name]) =>
      isSsmParameterType((template.Parameters?.[name] as { Type?: unknown } | undefined)?.Type)
    )
  );
  if (keyed.size === 0) return false;
  const parser = new TemplateParser();
  const bind = (key: (name: string, text: string) => string): Record<string, unknown> => {
    const parameters: Record<string, unknown> = { ...args.ownDefaults };
    for (const [name, text] of sent) {
      const type = String((template.Parameters?.[name] as { Type?: unknown } | undefined)?.Type);
      parameters[name] = keyed.has(name)
        ? key(name, text)
        : resolver.coerceParameterValue(text, type);
    }
    return parameters;
  };
  // An earlier cdkd bound the key text, trimmed or (before the trim) as given.
  const earlier = [bind((_, text) => boundParameterText(text)), bind((_, text) => text)];
  const unbound = bind(() => SENTINEL);
  const resolveIn = async (
    parameters: Record<string, unknown>,
    node: unknown
  ): Promise<unknown> => {
    const base = { template, resources: state.resources, parameters } as ResolverContext;
    let conditions: Record<string, boolean>;
    try {
      conditions = await resolver.evaluateConditions({
        ...base,
        evaluateRefusedConditionSection: true,
      });
    } catch {
      return undefined;
    }
    try {
      return await resolver.resolve(structuredClone(node), {
        ...base,
        conditions,
        stackName: args.stackName,
        skipDynamicReferences: true,
        recordedSecretValues: new Map(),
      });
    } catch {
      return undefined;
    }
  };
  for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
    const properties = asBag(resource?.Properties);
    const record = Object.hasOwn(state.resources, logicalId)
      ? asBag(state.resources[logicalId]?.properties)
      : undefined;
    if (properties === undefined || record === undefined) continue;
    for (const [key, node] of Object.entries(properties)) {
      const read = parser.extractReferences(node);
      if (![...keyed.keys()].some((name) => read.has(name))) continue;
      if (!Object.hasOwn(record, key) || holdsMaskLeaf(record[key])) continue;
      const without = await resolveIn(unbound, node);
      for (const parameters of earlier) {
        const sentThen = await resolveIn(parameters, node);
        if (sentThen === undefined || isDeepStrictEqual(sentThen, without)) continue;
        if (isDeepStrictEqual(sentThen, record[key])) return true;
      }
    }
  }
  return false;
}
