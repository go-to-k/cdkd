import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { displayMasked } from '../masking-display.js';
import { resolveDynamicReferences } from '../dynamic-refs.js';
import { withoutConsumptionStamps } from '../../secret-redaction/consumed-references.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX,
  type ResolverContext,
  carriesDynamicReference,
} from '../support.js';
import { classifyReplaySecretRegion } from '../../secret-region-classification.js';
import {
  carriesSecretMask,
  dynamicReferenceTokens,
  MIN_NEEDLE_LENGTH,
  splitGetAttStringForm,
  wholeStringLeavesOf,
} from '../../secret-redaction.js';
import {
  type TokenResolution,
  recordedTokenRoutes,
  recordedTokenVersions,
  reresolveByRecordedRoutes,
} from '../recorded-reference-routes.js';
import { recordedProvenanceOf } from '../../reference-provenance-record.js';
import { trimsOfValue } from '../../trimmed-references.js';
import { reresolveCrossStackValue } from '../cross-stack.js';

/**
 * Re-resolve only region-proven tokens, with a bag to record into: a cross-region expression can
 * silently read a same-named secret here.
 */
export async function reresolveRecordedReferences(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  logicalId: string,
  context: ResolverContext,
  origin: string,
  sourceKey: string | undefined
): Promise<unknown> {
  return await withoutConsumptionStamps(() =>
    reresolveRecordedReferencesUnstamped(resolver, value, logicalId, context, origin, sourceKey)
  );
}

async function reresolveRecordedReferencesUnstamped(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  logicalId: string,
  context: ResolverContext,
  origin: string,
  sourceKey: string | undefined
): Promise<unknown> {
  if (!carriesDynamicReference(value) || carriesSecretMask(value)) return value;
  if (context.recordedSecretValues === undefined) return value;
  const notReresolvingLine = (): void =>
    resolver.logger.debug(
      safeMsg`Not re-resolving the reference(s) in ${displayMasked(resolver, origin, context)}: the template of ${displayMasked(resolver, logicalId, context)} does not spell them, and this stack may read a stack in another region, so the region that resolved them is unknown`
    );
  const servingAsRecordedLine = (): void =>
    resolver.logger.warn(
      safeMsg`Serving ${displayMasked(resolver, origin, context)} as recorded, with its {{resolve:...}} reference(s) unresolved: cdkd cannot confirm the secret still holds the value ${displayMasked(resolver, logicalId, context)} was deployed with, because its physical id does not contain it. Either the secret changed since then (update ${displayMasked(resolver, logicalId, context)} so cdkd deploys it with the new value), or the value is not part of its name (a custom resource's Data, a name shorter than four characters), and cdkd sends the recorded reference as before.`
    );
  const record = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]
    : undefined;
  // The attribute is not known here: only a token trimmed at every attribute holding it is trimmed.
  const trims = trimsOfValue(record?.attributes, '/attributes', (token) =>
    recordedProvenanceOf(record, token)
  );
  if (trims !== undefined) context = { ...context, referenceTrims: trims };
  const routes = recordedTokenRoutes(value, record);
  if (routes !== undefined) {
    return await reresolveByRecordedRoutes(
      resolver,
      value,
      logicalId,
      context,
      origin,
      sourceKey,
      routes,
      {
        region: undefined,
        proofs: {
          regionProven: (tokens) =>
            referencesProvenLocal(tokens, logicalId, context) ||
            referencesRegionProven(tokens, context, resolver.resolverRegion),
          onRegionUnproven: notReresolvingLine,
          generationProven: (tokens, routeOf) =>
            referencesMatchPhysicalId(resolver, tokens, logicalId, context, routeOf),
          onGenerationUnproven: () => {
            if (context.provenanceCapture !== true) servingAsRecordedLine();
          },
        },
      }
    );
  }
  if (
    !referencesProvenLocal(value, logicalId, context) &&
    !referencesRegionProven(value, context, resolver.resolverRegion)
  ) {
    notReresolvingLine();
    return value;
  }
  // A secret rotated after the producer deployed leaves it NO_CHANGE under the old name, so the
  // value must still match the physical id.
  if (!(await referencesMatchPhysicalId(resolver, value, logicalId, context))) {
    if (context.provenanceCapture) return value;
    servingAsRecordedLine();
    return value;
  }
  const readVersions = recordedTokenVersions(value, record);
  return await reresolveCrossStackValue(
    resolver,
    value,
    undefined,
    readVersions === undefined ? context : { ...context, recordedReadVersions: readVersions },
    origin,
    sourceKey
  );
}

export async function referencesMatchPhysicalId(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  logicalId: string,
  context: ResolverContext,
  routeOf?: (token: string) => TokenResolution
): Promise<boolean> {
  const record = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]
    : undefined;
  const physicalId = typeof record?.physicalId === 'string' ? record.physicalId.toLowerCase() : '';
  for (const leaf of wholeStringLeavesOf(value)) {
    for (const token of dynamicReferenceTokens(leaf)) {
      const route = routeOf?.(token);
      const plaintext =
        route === undefined
          ? await resolveDynamicReferences(resolver, token, context)
          : await resolveDynamicReferences(route.resolver, token, route.context);
      if (plaintext.includes('{{resolve:')) continue;
      if (plaintext.length < MIN_NEEDLE_LENGTH) return false;
      if (!physicalId.includes(plaintext.toLowerCase())) return false;
    }
  }
  return true;
}

function referencesRegionProven(value: unknown, context: ResolverContext, region: string): boolean {
  const evidence = context.secretRegionEvidence?.();
  if (evidence?.complete !== true) return false;
  return [...wholeStringLeavesOf(value)].every((leaf) =>
    dynamicReferenceTokens(leaf).every(
      (token) => classifyReplaySecretRegion(token, region, evidence.regions).kind !== 'ambiguous'
    )
  );
}

function readsAnotherStack(node: Record<string, unknown>): boolean {
  if (Object.hasOwn(node, 'Fn::ImportValue') || Object.hasOwn(node, 'Fn::GetStackOutput')) {
    return true;
  }
  if (!Object.hasOwn(node, 'Fn::GetAtt')) return false;
  const getAtt = node['Fn::GetAtt'];
  const attributeName =
    typeof getAtt === 'string'
      ? splitGetAttStringForm(getAtt)?.attributeName
      : Array.isArray(getAtt)
        ? getAtt[1]
        : undefined;
  return (
    typeof attributeName !== 'string' ||
    attributeName.startsWith(NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX)
  );
}

function takenIfBranch(node: object, context: ResolverContext): { branch: unknown } | undefined {
  if (Array.isArray(node) || !Object.hasOwn(node, 'Fn::If')) return undefined;
  const args = (node as Record<string, unknown>)['Fn::If'];
  if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') return undefined;
  const conditions = context.conditions;
  if (conditions === undefined || !Object.hasOwn(conditions, args[0])) return undefined;
  const verdict = conditions[args[0]];
  if (typeof verdict !== 'boolean') return undefined;
  return { branch: verdict ? args[1] : args[2] };
}

function referencesProvenLocal(
  value: unknown,
  logicalId: string,
  context: ResolverContext
): boolean {
  const resources = context.template.Resources ?? {};
  if (!Object.hasOwn(resources, logicalId)) return false;
  const literals: string[] = [];
  let crossStack = false;
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      if (node.includes('{{resolve:')) literals.push(node);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (!Array.isArray(node) && readsAnotherStack(node as Record<string, unknown>))
      crossStack = true;
    const taken = takenIfBranch(node, context);
    if (taken !== undefined) {
      walk(taken.branch);
      return;
    }
    for (const child of Object.values(node as Record<string, unknown>)) walk(child);
  };
  walk(resources[logicalId]?.Properties);
  if (crossStack) return false;
  return [...wholeStringLeavesOf(value)].every((leaf) =>
    dynamicReferenceTokens(leaf).every((token) => literals.some((l) => l.includes(token)))
  );
}
