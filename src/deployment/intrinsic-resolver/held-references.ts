import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { declaresNoEcho } from '../noecho-declared.js';
import { dynamicReferenceTokens } from '../secret-redaction.js';
import { standsForInheritedSecret } from '../secret-redaction/nested-stack/reread.js';
import { type HeldListItem, recordHeldList } from '../secret-redaction/held-lists.js';
import type { ResolverContext } from './context.js';
import { resolveDynamicReferencesWithLogTwin } from './dynamic-refs.js';
import { recordLeafResolution } from './masking.js';

/**
 * Conditions compare the text, as before: resolving there could flip a verdict, and so delete
 * resources, on an unchanged template.
 */
export function resolvesHeldReferences(context: ResolverContext): boolean {
  return context.conditionResolver === undefined && context.keepHeldText !== true;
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

/** A value the parent already resolved is final: its text must not be read as a reference again. */
function alreadyResolvedByParent(text: string, context: ResolverContext): boolean {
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

/** Resolve the references in text a parameter or a mapping holds, as the template's own text. */
export async function resolveHeldReferences(
  resolver: IntrinsicFunctionResolver,
  held: unknown,
  context: ResolverContext,
  source: object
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
    !alreadyResolvedByParent(value, context);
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

export function readsHeldText(node: unknown): boolean {
  return (
    node !== null &&
    typeof node === 'object' &&
    (Object.hasOwn(node, 'Ref') || Object.hasOwn(node, 'Fn::FindInMap'))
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
): Promise<{ value: unknown; held: boolean }> {
  const split =
    node !== null && typeof node === 'object'
      ? (node as Record<string, unknown>)['Fn::Split']
      : undefined;
  const origin: unknown = Array.isArray(split) ? split[1] : node;
  const ref = readsHeldText(origin) ? (origin as Record<string, unknown>)['Ref'] : undefined;
  const held =
    readsHeldText(origin) &&
    !(typeof ref === 'string' && parameterKeepsReferenceText(context.template, ref));
  const value = await resolver.resolveValue(
    node,
    held ? { ...context, keepHeldText: true } : context
  );
  return { value, held };
}
