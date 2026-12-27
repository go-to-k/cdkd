import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { displayMasked, logOperand, logRender, maskValueLeaves } from './masking-display.js';
import type { ResourceState } from '../../types/state.js';
import { hideRepeatedSecretFromLines, maskWhole } from './getatt/secret-echo.js';
import { sourceKeyOf } from './getatt/secrecy.js';
import {
  AccountIdUnavailableError,
  IntrinsicResolutionRefusalError,
} from '../../utils/error-handler.js';
import { derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { isLogRedactedAttribute, stringifyAttributeForLog } from '../../utils/stringify.js';
import {
  type AwsAccountInfo,
  type ResolverContext,
  effectiveAccountInfoRegion,
  embedsAccountId,
  getAccountInfo,
  isStructured,
  NESTED_STACK_RESOURCE_TYPE,
} from './support.js';
import { cachedCreateOnlyPropertyPaths } from '../../provisioning/create-only-properties.js';
import { isCreateOnlyCredentialAttribute } from '../../provisioning/create-only-credential-attributes.js';
import { derivedSecretLeavesOf } from '../secret-redaction/derived-secret-leaves.js';
import { noEchoLeavesOf } from '../secret-redaction/noecho-leaves.js';
import { propertyNamedBy } from '../secret-redaction/repeated-property.js';
import {
  type RecordedSecretValues,
  SECRET_MASK,
  carriesSecretMask,
  hasMaskableValues,
  redactForState,
  withPhysicalNameCopies,
} from '../secret-redaction.js';
import {
  type StaleAttributeHealOutcome,
  StaleAttributeMissSignal,
  readHealedAttribute,
} from '../stale-attribute-heal.js';
import { describeFailureObserved } from './getatt-refusals.js';
import { warnAnomalyDetectorDescriptorServed } from './getatt/anomaly-detector-fallback.js';
import { constructAttribute, noteAttributeSecrecy } from './getatt.js';
import { assembleFlatObjectAttribute } from './getatt/flat-object-attributes.js';
import { needsStaleShapeRead, staleShapeAbsenceIsStale } from './getatt-stale-shape.js';

export function staleRecordRemedy(
  resolver: IntrinsicFunctionResolver,
  outcome: StaleAttributeHealOutcome | undefined,
  context?: ResolverContext
): string {
  const touch =
    `change any property of the resource so its next update re-records the attributes, ` +
    `or re-import it with ${proseQuoted(cdkdRemedy('cdkd import'))}`;
  if (outcome === undefined) {
    return (
      `Run ${proseQuoted(cdkdRemedy('cdkd deploy'))}: it re-reads a stale record's attributes from AWS and heals the ` +
      `record. Otherwise ${touch}.`
    );
  }
  const preview = context?.attributeHealer?.readOnly === true;
  const attempted = preview
    ? `This preview re-read the attributes from AWS`
    : `cdkd tried to re-read the attributes from AWS to heal the record`;
  switch (outcome.kind) {
    case 'failed':
      return (
        `${attempted}, but ` +
        `${describeFailureObserved(resolver, 'the provider read', outcome.error, context)}. ` +
        (preview
          ? `A preview writes nothing to state; 'cdkd deploy' issues the same read and records ` +
            `the attribute once the read returns it. Fix the read (a missing read permission is the ` +
            `usual cause), or ${touch}.`
          : `Fix that (a missing read permission is the usual cause) and deploy again — cdkd ` +
            `retries the read on every deploy until the record is healed — or ${touch}.`)
      );
    case 'not-found':
      return (
        `${attempted}, but AWS reports no ` +
        `resource behind the recorded physical id — it was probably deleted outside cdkd. ` +
        `Check it with ${proseQuoted(cdkdRemedy('cdkd drift'))}, then re-create it (change the resource so it is replaced) ` +
        `or remove it from state.`
      );
    case 'read':
      if ((outcome.withheldKeys?.length ?? 0) > 0) return withheldRemedy(resolver, context);
      return preview
        ? `This preview re-read the resource from AWS and the read reports no usable value ` +
            `for this attribute either; ${touch}.`
        : `cdkd re-read the resource from AWS and the read reports no usable value for this ` +
            `attribute either, so there is nothing to heal the record with; ${touch}.`;
    case 'not-attempted':
      return (
        (preview
          ? `cdkd did not re-read it from AWS for this preview; `
          : `cdkd did not re-read it from AWS (the record was written by this deploy, or this ` +
            `resource type has no read-only lookup); `) + `${touch}.`
      );
  }
}

export function unenrichedRemedy(
  resolver: IntrinsicFunctionResolver,
  resourceType: string,
  attributeName: string,
  outcome: StaleAttributeHealOutcome | undefined,
  context?: ResolverContext
): string {
  const fileIssue =
    `Avoid this Fn::GetAtt, or file an issue at https://github.com/go-to-k/cdkd/issues ` +
    `so cdkd can enrich ${displayMasked(resolver, resourceType, context)}.${displayMasked(resolver, attributeName, context)}.`;
  if (outcome === undefined) {
    // Keep the hint first: the message must end on the attribute name (a test anchors on it).
    return (
      `If this record was written by an older cdkd that did not record the attribute yet, ` +
      `'cdkd deploy' re-reads it from AWS and heals the record. ${fileIssue}`
    );
  }
  if (outcome.kind === 'read') {
    if (healWithheld(resolver, outcome, attributeName)) return withheldRemedy(resolver, context);
    return (
      `cdkd re-read the resource's attributes from AWS and the read reports none by that ` +
      `name. ${fileIssue}`
    );
  }
  return fileIssue;
}

export function healWithheld(
  _resolver: IntrinsicFunctionResolver,
  outcome: Extract<StaleAttributeHealOutcome, { kind: 'read' }>,
  attributeName: string
): boolean {
  const head = attributeName.split('.')[0];
  return outcome.withheldKeys?.some((key) => key === attributeName || key === head) ?? false;
}

export function withheldRemedy(
  _resolver: IntrinsicFunctionResolver,
  context?: ResolverContext
): string {
  const confirm =
    `it could not confirm that this is a read-only attribute of the type, and an ` +
    `unconfirmed value is never used.`;
  if (context?.attributeHealer?.readOnly === true) {
    return (
      `This preview re-read the resource through Cloud Control, but withheld the value: ` +
      `${confirm} Grant the credentials the preview runs with cloudformation:DescribeType ` +
      `and run the diff again (a deploy's own read needs the same permission); if they ` +
      `already have it, the name is a writable property rather ` +
      `than an attribute — reference the value the template sets instead.`
    );
  }
  return (
    `cdkd re-read the resource through Cloud Control, but withheld the value: ${confirm} ` +
    `Grant the deploy role cloudformation:DescribeType and deploy again; if the ` +
    `role already has it, the name is a writable property rather than an attribute — ` +
    `reference the value the template sets instead.`
  );
}

/** The catch is required: a throwing healer must not fail the deploy. */
export async function healStaleAttributes(
  _resolver: IntrinsicFunctionResolver,
  logicalId: string,
  resource: ResourceState,
  context: ResolverContext
): Promise<StaleAttributeHealOutcome | undefined> {
  if (context.attributeHealer === undefined) return undefined;
  try {
    return await context.attributeHealer(logicalId, resource);
  } catch (error) {
    return { kind: 'failed', error };
  }
}

/** A value carrying `SECRET_MASK` is unusable: serving it would send the literal mask to AWS. */
export function usableHealedAttribute(
  _resolver: IntrinsicFunctionResolver,
  outcome: StaleAttributeHealOutcome | undefined,
  attributeName: string,
  resourceType?: string
): unknown {
  if (outcome?.kind !== 'read') return undefined;
  const value =
    readHealedAttribute(outcome.attributes, attributeName) ??
    (resourceType === undefined
      ? undefined
      : assembleFlatObjectAttribute(resourceType, attributeName, outcome.attributes));
  return value === undefined || carriesSecretMask(value) ? undefined : value;
}

export function serveHealedAttribute(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  attributeName: string,
  value: unknown,
  context: ResolverContext,
  resourceType: string
): unknown {
  // Note secrecy BEFORE the log line.
  const noted = noteAttributeSecrecy(resolver, logicalId, attributeName, value, context);
  hideRepeatedSecretFromLines(resolver, logicalId, attributeName, value, context);
  resolver.logger.debug(
    `Resolved Fn::GetAtt from a re-read of AWS (the state record lacked it): ${logRender(resolver, logicalId, context)}.${logRender(resolver, attributeName, context)} resolved to ${logOperand(resolver, stringifyAttributeForLog(attributeName, maskValueLeaves(resolver, value, context), resourceType), context, { structured: isStructured(value), redacted: isLogRedactedAttribute(resourceType, attributeName) })}`
  );
  return noted;
}

/**
 * The heal phase rides a derived context, never a resolver field: one resolver serves resources
 * concurrently.
 */
export async function constructWithStaleRecordHeal(
  resolver: IntrinsicFunctionResolver,
  resource: ResourceState,
  attributeName: string,
  context: ResolverContext,
  logicalId: string
): Promise<unknown> {
  if (context.attributeHealer === undefined) {
    warnAnomalyDetectorDescriptorServed(
      resolver,
      resource,
      logicalId,
      attributeName,
      undefined,
      context
    );
    return constructGuardedAttribute(resolver, resource, attributeName, context, logicalId);
  }
  try {
    return await constructGuardedAttribute(
      resolver,
      resource,
      attributeName,
      { ...context, staleAttributeHeal: { phase: 'probe' } },
      logicalId
    );
  } catch (error) {
    if (!(error instanceof StaleAttributeMissSignal)) throw error;
  }
  const ready = context.deferredReadiness?.awaitReady(
    logicalId,
    `Fn::GetAtt ${displayMasked(resolver, attributeName, context)} needs a value it reports only once ready`
  );
  if (ready !== undefined) {
    await ready;
    const readOutcome = await context.deferredReadiness!.readAfterReady(logicalId, resource);
    const readValue = usableHealedAttribute(
      resolver,
      readOutcome,
      attributeName,
      resource.resourceType
    );
    if (readValue !== undefined) {
      return serveHealedAttribute(
        resolver,
        logicalId,
        attributeName,
        readValue,
        context,
        resource.resourceType
      );
    }
    return constructGuardedAttribute(
      resolver,
      resource,
      attributeName,
      { ...context, staleAttributeHeal: { phase: 'settled', outcome: readOutcome } },
      logicalId
    );
  }
  const outcome = (await healStaleAttributes(resolver, logicalId, resource, context)) ?? {
    kind: 'not-attempted' as const,
  };
  const healed = usableHealedAttribute(resolver, outcome, attributeName, resource.resourceType);
  if (healed !== undefined) {
    return serveHealedAttribute(
      resolver,
      logicalId,
      attributeName,
      healed,
      context,
      resource.resourceType
    );
  }
  warnAnomalyDetectorDescriptorServed(
    resolver,
    resource,
    logicalId,
    attributeName,
    outcome,
    context
  );
  return constructGuardedAttribute(
    resolver,
    resource,
    attributeName,
    { ...context, staleAttributeHeal: { phase: 'settled', outcome } },
    logicalId
  );
}

/**
 * Stand-in account id; NULs cannot occur in a physical id. A value embedding it is never served as
 * is.
 */
const UNKNOWN_ACCOUNT_STAND_IN = '\u0000cdkd-unknown-account\u0000';

/**
 * Ask for the account only if the built value embeds it (not by attribute name). Don't rename
 * `constructAttribute`: gen-sdk-attr-coverage.ts reads it.
 */
export async function constructGuardedAttribute(
  resolver: IntrinsicFunctionResolver,
  resource: ResourceState,
  attributeName: string,
  context: ResolverContext,
  logicalId: string
): Promise<unknown> {
  // Build with the stand-in first, so values without the account never call STS during an outage.
  const region = effectiveAccountInfoRegion(resolver.resolverRegion);
  const standIn: AwsAccountInfo = {
    accountId: UNKNOWN_ACCOUNT_STAND_IN,
    region,
    partition: derivePartitionAndUrlSuffix(region).partition,
  };
  const value = await constructAttribute(
    resolver,
    resource,
    attributeName,
    context,
    logicalId,
    standIn
  );
  if (!embedsAccountId(value, UNKNOWN_ACCOUNT_STAND_IN)) return value;

  let accountId: string;
  try {
    accountId = (await getAccountInfo(resolver.resolverRegion)).accountId;
  } catch (error) {
    if (!(error instanceof AccountIdUnavailableError)) throw error;
    // Don't pass `cause` (`formatError` would print it twice) or `markNonRetryable` (a failed
    // lookup is not cached).
    throw new IntrinsicResolutionRefusalError(
      `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${displayMasked(resolver, resource.resourceType, context)}: ` +
        `the value embeds this deploy's account id. ${error.message}`
    );
  }
  return withAccountId(value, accountId);
}

function withAccountId(value: unknown, accountId: string): unknown {
  if (typeof value === 'string') return value.replaceAll(UNKNOWN_ACCOUNT_STAND_IN, accountId);
  if (Array.isArray(value)) {
    return value.map((entry: unknown) =>
      typeof entry === 'string' ? entry.replaceAll(UNKNOWN_ACCOUNT_STAND_IN, accountId) : entry
    );
  }
  return value;
}

export function healBeforeConstructing(
  _resolver: IntrinsicFunctionResolver,
  context: ResolverContext
): void {
  if (context.staleAttributeHeal?.phase === 'probe') throw new StaleAttributeMissSignal();
}

const OWN_ID_ARN_PREFIX =
  /^arn:aws(?:-[a-z]+)*:[a-z0-9-]+:(?:[a-z]{2}(?:-[a-z]+)+-\d+)?:(?:\d{12})?:(?:[A-Za-z0-9-]+[:/])?$/;

/**
 * Security: accept only the physical id, or an ARN ending in it whose prefix is public fields and
 * survives redaction. Never a NoEcho attribute.
 */
export function isMaskedOwnIdCopy(
  record: ResourceState,
  key: string,
  recorded: unknown,
  healed: unknown,
  producerSecrets?: RecordedSecretValues
): boolean {
  if (recorded !== SECRET_MASK || typeof healed !== 'string') return false;
  const physicalId = record.physicalId as unknown;
  if (typeof physicalId !== 'string' || physicalId === '' || !healed.includes(physicalId)) {
    return false;
  }
  const declared = record.noEchoAttributeNames as unknown;
  if (
    declared !== undefined &&
    !(Array.isArray(declared) && declared.every((n) => typeof n === 'string' && n !== key))
  ) {
    return false;
  }
  if (healed === physicalId) return true;
  if (!healed.endsWith(physicalId)) return false;
  if (!OWN_ID_ARN_PREFIX.test(healed.slice(0, healed.length - physicalId.length))) return false;
  if (producerSecrets === undefined || !hasMaskableValues(producerSecrets)) return false;
  return (
    withPhysicalNameCopies(producerSecrets, [physicalId], () =>
      redactForState(healed, { provenance: 'value-scan', secrets: producerSecrets })
    ) === healed
  );
}

export function healStaleShapeAttribute(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  resource: ResourceState,
  attributeName: string,
  context: ResolverContext
):
  | Promise<
      { readonly kind: 'served'; readonly value: unknown } | { readonly kind: 'absent' } | undefined
    >
  | undefined {
  if (context.attributeHealer === undefined || !needsStaleShapeRead(resource, attributeName)) {
    return undefined;
  }
  return (async () => {
    const outcome = await healStaleAttributes(resolver, logicalId, resource, context);
    if (outcome?.kind !== 'read') return undefined;
    const healed = usableHealedAttribute(resolver, outcome, attributeName, resource.resourceType);
    if (healed !== undefined) {
      return {
        kind: 'served' as const,
        value: serveHealedAttribute(
          resolver,
          logicalId,
          attributeName,
          healed,
          context,
          resource.resourceType
        ),
      };
    }
    if (!staleShapeAbsenceIsStale(resource, attributeName)) return undefined;
    if (outcome.pendingKeys?.includes(attributeName) === true) return undefined;
    const reported =
      readHealedAttribute(outcome.attributes, attributeName) !== undefined ||
      Object.keys(outcome.attributes).some((key) => key.startsWith(`${attributeName}.`)) ||
      healWithheld(resolver, outcome, attributeName) ||
      (outcome.withheldKeys ?? []).some((key) => key.startsWith(`${attributeName}.`));
    return reported ? undefined : { kind: 'absent' as const };
  })();
}

/**
 * Whether the mask stands for text AWS composed around a piece of a reference. AWS returns it again,
 * so a reader is served; a `NoEcho` value is declared as one and is not.
 */
function isComposedSecretAttribute(resource: ResourceState, attributeName: string): boolean {
  const names = resource.noEchoAttributeNames as unknown;
  return (
    (derivedSecretLeavesOf(resource)?.length ?? 0) > 0 &&
    !(Array.isArray(names) && names.includes(attributeName)) &&
    (noEchoLeavesOf(resource)?.length ?? 0) === 0 &&
    propertyNamedBy(resource.properties, attributeName) === undefined &&
    resource.resourceType !== NESTED_STACK_RESOURCE_TYPE &&
    !isCreateOnlyCredentialAttribute(resource.resourceType, attributeName)
  );
}

/** Such an attribute is never a copy of the physical ID, which no in-place update changes. */
async function repeatsMutableProperty(
  resource: ResourceState,
  attributeName: string
): Promise<boolean> {
  if (propertyNamedBy(resource.properties, attributeName) === undefined) return false;
  const createOnly = await cachedCreateOnlyPropertyPaths(resource.resourceType)?.catch(
    () => undefined
  );
  // An empty list is also what an unknown schema gives.
  if (createOnly === undefined || createOnly.length === 0) return false;
  const property = attributeName.split('.')[0];
  return !createOnly.some((path) => path[0] === property);
}

export function healMaskedOwnIdAttribute(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  resource: ResourceState,
  attributeName: string,
  stored: unknown,
  context: ResolverContext
): Promise<unknown> | undefined {
  if (stored !== SECRET_MASK || context.attributeHealer === undefined) return undefined;
  const composed = isComposedSecretAttribute(resource, attributeName);
  // The comparison takes the mask as it is.
  if (composed && context.skipDynamicReferences === true) return undefined;
  return (async () => {
    if (await repeatsMutableProperty(resource, attributeName)) return undefined;
    const outcome = await healStaleAttributes(resolver, logicalId, resource, context);
    const healed = usableHealedAttribute(resolver, outcome, attributeName);
    const producer = context.producerSecrets?.(logicalId);
    if (!isMaskedOwnIdCopy(resource, attributeName, stored, healed, producer)) {
      if (!composed || healed === undefined || context.recordedSecretValues === undefined) {
        return undefined;
      }
      maskWhole(
        resolver,
        healed,
        context.recordedSecretValues,
        context,
        sourceKeyOf(logicalId, attributeName)
      );
    }
    return serveHealedAttribute(
      resolver,
      logicalId,
      attributeName,
      healed,
      context,
      resource.resourceType
    );
  })();
}
