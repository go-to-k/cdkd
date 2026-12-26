import type { RecordedSecretValues } from '../secret-redaction.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { unreadableNoEchoError } from '../held-noecho-references.js';
import { declaresNoEcho } from '../noecho-declared.js';
import { boundParameterText } from '../../utils/parameter-types.js';
import { dynamicReferenceTokens, SECRET_MASK } from '../secret-redaction.js';
import { standsForInheritedSecret } from '../secret-redaction/nested-stack/reread.js';
import { type HeldListItem, recordHeldList } from '../secret-redaction/held-lists.js';
import type { ResolverContext } from './context.js';
import type { ParameterDefinition } from './support.js';
import { resolveDynamicReferencesWithLogTwin } from './dynamic-refs.js';
import { recordLeafResolution, rememberLogTwin } from './masking.js';
import { recordNoEchoParameterValue } from './parameter-secrets.js';

/** Conditions compare the text of their own stack's parameters, as CloudFormation does. */
export function resolvesHeldReferences(context: ResolverContext): boolean {
  return context.conditionResolver === undefined && context.keepHeldText === undefined;
}

export function declaresParameter(
  template: { Parameters?: unknown } | undefined,
  name: string
): boolean {
  const declared = template?.Parameters;
  return declared !== null && typeof declared === 'object' && Object.hasOwn(declared, name);
}

export function parameterKeepsReferenceText(
  template: { Parameters?: unknown } | undefined,
  name: string
): boolean {
  const declared = template?.Parameters;
  return (
    declared !== null &&
    typeof declared === 'object' &&
    Object.hasOwn(declared, name) &&
    declaresNoEcho((declared as Record<string, unknown>)[name])
  );
}

/** What a read of a NoEcho parameter yields: `value` is what the parameters hold. */
export function heldNoEchoValue(
  resolver: IntrinsicFunctionResolver,
  name: string,
  value: unknown,
  context: ResolverContext
): unknown {
  const text = context.heldNoEcho?.own.get(name);
  if (text === undefined) return value;
  if (!resolvesHeldReferences(context)) {
    recordNoEchoParameterValue(resolver, NOECHO_DEFINITION, text, context);
    // A condition decides over the trimmed text, as CloudFormation does.
    return context.conditionResolver === undefined || typeof text !== 'string'
      ? text
      : boundParameterText(text);
  }
  const failure = context.heldNoEcho?.failed.get(name);
  if (failure !== undefined && !servesText(context)) throw failure;
  hideInLog(resolver, value, context);
  return value;
}

const NOECHO_DEFINITION: ParameterDefinition = { Type: 'String', NoEcho: true };

const servesText = (context: ResolverContext): boolean =>
  context.skipDynamicReferences === true || context.serveUnreadNoEcho === true;

/** The held NoEcho parameter whose text `node` yields. */
function heldNoEchoNameOf(node: unknown, context: ResolverContext): string | undefined {
  if (node === null || typeof node !== 'object') return undefined;
  const name = (node as Record<string, unknown>)['Ref'];
  return typeof name === 'string' && context.heldNoEcho?.own.has(name) === true ? name : undefined;
}

/** Resolves the text a NoEcho parameter holds; nothing records or prints its reference. */
export async function resolveNoEchoText(
  resolver: IntrinsicFunctionResolver,
  name: string,
  text: unknown,
  context: ResolverContext,
  /** Filled with the secrets it read; they never reach the bag of `context`. */
  secrets: RecordedSecretValues = new Map()
): Promise<unknown> {
  if (Array.isArray(text)) {
    const items: unknown[] = [];
    for (const item of text) {
      items.push(await resolveNoEchoText(resolver, name, item, context, secrets));
    }
    return items;
  }
  if (typeof text !== 'string' || !text.includes('{{resolve:')) return text;
  try {
    let resolved = text;
    for (const token of dynamicReferenceTokens(text)) {
      const { result } = await resolveDynamicReferencesWithLogTwin(
        resolver,
        token,
        token,
        { ...context, recordedSecretValues: secrets },
        { tokenLogText: token, nameLogText: () => SECRET_MASK }
      );
      resolved = resolved.replace(token, () => result);
    }
    return resolved;
  } catch (error) {
    throw unreadableNoEchoError(name, text, error);
  }
}

/** Masks the value in debug lines at any length, also where it is joined to other text. */
function hideInLog(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  context: ResolverContext
): void {
  for (const item of Array.isArray(value) ? value : [value]) {
    if (typeof item === 'string') rememberLogTwin(resolver, context, item, SECRET_MASK);
  }
}

async function resolvePickedNoEcho(
  resolver: IntrinsicFunctionResolver,
  name: string,
  picked: unknown,
  context: ResolverContext
): Promise<unknown> {
  if (!resolvesHeldReferences(context) || context.skipDynamicReferences === true) return picked;
  let resolved: unknown;
  try {
    resolved = await resolveNoEchoText(resolver, name, picked, context);
  } catch (error) {
    if (context.serveUnreadNoEcho === true) return picked;
    throw error;
  }
  recordNoEchoParameterValue(resolver, NOECHO_DEFINITION, resolved, context);
  hideInLog(resolver, resolved, context);
  return resolved;
}

/** Resolves a part the caller took out of the text `resolveKeepingHeldText` returned. */
export async function resolvePickedText(
  resolver: IntrinsicFunctionResolver,
  picked: unknown,
  from: { held: boolean; noEcho?: string | undefined },
  context: ResolverContext,
  source: object
): Promise<unknown> {
  if (from.noEcho !== undefined) {
    return await resolvePickedNoEcho(resolver, from.noEcho, picked, context);
  }
  return from.held ? await resolveHeldReferences(resolver, picked, context, source) : picked;
}

/** A value the parent already resolved is final: its text must not be read as a reference again. */
export function alreadyResolvedByParent(text: string, context: ResolverContext): boolean {
  for (const plaintext of context.inheritedSecrets?.keys() ?? []) {
    if (plaintext.includes('{{resolve:') && text.includes(plaintext)) return true;
  }
  return (
    context.skipDynamicReferences === true &&
    dynamicReferenceTokens(text).some(
      (token) =>
        context.secretStandInTokens?.has(token) === true ||
        standsForInheritedSecret(context.inheritedSecrets, token)
    )
  );
}

/** Whether `node` reads a mapping entry, or a part of one: no parent stack gave that text. */
function readsOwnMapping(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  const {
    'Fn::FindInMap': lookup,
    'Fn::Select': select,
    'Fn::Split': split,
  } = node as Record<string, unknown>;
  if (Array.isArray(lookup)) return lookup[3] === undefined;
  const from: unknown = select ?? split;
  return Array.isArray(from) && readsOwnMapping(from[1]);
}

/** Resolve the references in text a parameter or a mapping holds, as the template's own text. */
export async function resolveHeldReferences(
  resolver: IntrinsicFunctionResolver,
  held: unknown,
  context: ResolverContext,
  source: object,
  ownText: boolean = readsOwnMapping(source)
): Promise<unknown> {
  if (!resolvesHeldReferences(context)) return held;
  const pass = (text: string) =>
    resolveDynamicReferencesWithLogTwin(resolver, text, text, {
      ...context,
      provenanceThroughParameter: true,
    });
  const resolvable = (value: unknown): value is string =>
    typeof value === 'string' &&
    value.includes('{{resolve:') &&
    (ownText || !alreadyResolvedByParent(value, context));
  if (Array.isArray(held)) {
    if (!held.some(resolvable)) return held;
    const items: HeldListItem[] = [];
    for (const item of held) {
      if (!resolvable(item)) {
        items.push({ resolved: item, persisted: item });
        continue;
      }
      const { result, substitutions } = await pass(item);
      let persisted = item;
      for (const { token, value, secret } of substitutions) {
        if (!secret) persisted = persisted.replace(token, () => value);
      }
      items.push({ resolved: result, persisted });
    }
    if (context.recordedSecretValues !== undefined) {
      recordHeldList(context.recordedSecretValues, source, items);
    }
    return items.map((item) => item.resolved);
  }
  if (!resolvable(held)) return held;
  const { result, substitutions, complete } = await pass(held);
  if (result !== held) {
    recordLeafResolution(resolver, context, source, {
      input: held,
      output: result,
      substitutions,
      complete,
    });
  }
  return result;
}

/** Whether the node yields only text a parameter or a mapping holds, not an id or an attribute. */
export function readsHeldText(node: unknown, template: ResolverContext['template']): boolean {
  if (node === null || typeof node !== 'object') return false;
  const { Ref: ref, 'Fn::FindInMap': lookup } = node as Record<string, unknown>;
  if (typeof ref === 'string') {
    return declaresParameter(template, ref) && !parameterKeepsReferenceText(template, ref);
  }
  if (!Array.isArray(lookup)) return false;
  const fallback = (lookup[3] as { DefaultValue?: unknown } | undefined)?.DefaultValue;
  return (
    fallback === undefined || typeof fallback === 'string' || readsHeldText(fallback, template)
  );
}

/**
 * The text a parameter or a mapping holds, or the resolved value of `node`. The caller picks or
 * splits the text first and resolves what is left, as CloudFormation resolves references last.
 */
export async function resolveKeepingHeldText(
  resolver: IntrinsicFunctionResolver,
  node: unknown,
  context: ResolverContext
): Promise<{ value: unknown; held: boolean; noEcho?: string | undefined }> {
  const split =
    node !== null && typeof node === 'object'
      ? (node as Record<string, unknown>)['Fn::Split']
      : undefined;
  const origin: unknown = Array.isArray(split) ? split[1] : node;
  const noEcho = heldNoEchoNameOf(origin, context);
  const held = noEcho !== undefined || readsHeldText(origin, context.template);
  const value = await resolver.resolveValue(
    node,
    held && context.keepHeldText === undefined ? { ...context, keepHeldText: true } : context
  );
  return { value, held, noEcho };
}
