import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import {
  displayLeaf,
  displayMasked,
  logOperand,
  logRender,
  maskValueLeaves,
} from './masking-display.js';
import { outputNameLogText } from './masking.js';
import type { ResourceState } from '../../types/state.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { IntrinsicResolutionRefusalError } from '../../utils/error-handler.js';
import {
  isLogRedactedAttribute,
  stringifyAttributeForLog,
  stringifyValue,
} from '../../utils/stringify.js';
import {
  type AwsAccountInfo,
  NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX,
  NESTED_STACK_RESOURCE_TYPE,
  type ResolverContext,
  carriesDynamicReference,
  isImpossibleEmptyStoredAttribute,
  isStalePlaceholderArnAttribute,
  isStructured,
  nestedStackChildRegionFromLocalArn,
  quotedRender,
} from './support.js';
import { markNonRetryable } from '../retryable-errors.js';
import { childTemplateLoader } from '../nested-output-templates.js';
import { getCurrentNestedStackContext } from '../../provisioning/nested-stack-context.js';
import {
  hidesOutputText,
  mayHoldMask,
  readsNothingHidden,
} from '../secret-redaction/user-asterisks.js';
import { ranOutputHidesText } from '../secret-redaction/masked-sources.js';
import { producerStateOnce } from './cross-stack/producer-state.js';
import {
  carriesSecretMask,
  crossStackSourceKey,
  splitGetAttStringForm,
} from '../secret-redaction.js';
import { type StaleAttributeHealOutcome } from '../stale-attribute-heal.js';
import { NOT_CONSTRUCTED, constructAttributeForCoreTypes } from './getatt-construct-core.js';
import { HOSTED_ZONE_CHANGE_HISTORY_ATTRIBUTE } from '../../provisioning/providers/route53/change-history.js';
import { recordedTokenRoutes, reresolveByRecordedRoutes } from './recorded-reference-routes.js';
import { constructAttributeForAppTypes } from './getatt-construct-app.js';
import { constructAttributeForComputeTypes } from './getatt-construct-compute.js';
import {
  constructWithStaleRecordHeal,
  healMaskedOwnIdAttribute,
  healStaleAttributes,
  healStaleShapeAttribute,
  serveHealedAttribute,
  staleRecordRemedy,
  usableHealedAttribute,
} from './getatt-heal.js';
import {
  guardedPhysicalIdFallback,
  refuseEndpointTheEngineLacks,
  refuseRejectedGetAtt,
  refuseUnexposedRecordedIdentity,
} from './getatt-refusals.js';
import { isOwnershipKey } from '../../provisioning/providers/lakeformation-data-lake-settings/settings-merge.js';
import { SECRET_MASK } from '../secret-redaction/pairs.js';
import { reresolveCrossStackValue } from './cross-stack.js';
import { rebuildMaskedAttribute } from './getatt/rebuild-masked.js';
import { recordProducerCredentialNeedles } from './cross-stack/producer-credentials.js';
import { withoutConsumptionStamps } from '../secret-redaction/consumed-references.js';
import { mayCarryUnjudgedCredential } from '../../provisioning/nested-output-credentials.js';
import { safeMsg } from '../../utils/display-safe.js';
import { lookupResourceRecord } from './refs.js';
import {
  noteAttributeSecrecy,
  recordCredentialAttributeRead,
  recordSecretNamedRead,
  sourceKeyOf,
} from './getatt/secrecy.js';
import {
  evaluateRecordedSecretEcho,
  leavesRepeatedReference,
  noteFreshSecretEcho,
  holdsShortSecret,
  noteServedReferences,
  sentAsReferenceText,
  settleLiveSecretEcho,
} from './getatt/secret-echo.js';
import { isPhysicalNameText, nameFromPhysicalId } from './getatt/physical-name-text.js';
import { pushUnresolvedRead, referenceTokensIn } from './getatt/unresolved-reads.js';
import { reresolveRecordedReferences } from './getatt/reresolve.js';
import { assembleFlatObjectAttribute } from './getatt/flat-object-attributes.js';
import { liveWritableAttribute } from './getatt/writable-live.js';

export {
  noteAttributeSecrecy,
  publicNoEchoTokens,
  pushRedactedAttributeRead,
  recordSecretNamedRead,
} from './getatt/secrecy.js';
export { referencesMatchPhysicalId, reresolveRecordedReferences } from './getatt/reresolve.js';

/**
 * True for attributes that must not be served from state: they change on the live resource after
 * create and nothing re-records them.
 */
export function isAlwaysLiveAttribute(resourceType: string, attributeName: string): boolean {
  if (!Object.hasOwn(ALWAYS_LIVE_ATTRIBUTES, resourceType)) return false;
  return ALWAYS_LIVE_ATTRIBUTES[resourceType]!.some((entry) =>
    entry.endsWith('.*')
      ? attributeName === entry.slice(0, -2) || attributeName.startsWith(entry.slice(0, -1))
      : attributeName === entry
  );
}

/** `Name.*` means `Name` and every dotted member of it. */
export const ALWAYS_LIVE_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'AWS::ElasticLoadBalancingV2::TargetGroup': ['LoadBalancerArns'],
  'AWS::EC2::VPC': ['Ipv6CidrBlocks', 'CidrBlockAssociations'],
  'AWS::Route53::HostedZone': [HOSTED_ZONE_CHANGE_HISTORY_ATTRIBUTE],
  'AWS::EC2::Instance': ['PublicIp', 'PublicDnsName'],
  'AWS::EC2::Subnet': ['Ipv6CidrBlocks', 'NetworkAclAssociationId', 'BlockPublicAccessStates.*'],
});

export async function resolveGetAtt(
  resolver: IntrinsicFunctionResolver,
  getAtt: [string, unknown] | string,
  context: ResolverContext
): Promise<unknown> {
  let logicalId: string;
  let attributeName: string;

  if (Array.isArray(getAtt)) {
    // CloudFormation allows a `Ref` to a non-list parameter as the attribute name, so resolve it
    // before any string operation.
    const [rawLogicalId, rawAttributeName] = getAtt;
    logicalId = rawLogicalId;
    const resolved = await resolver.resolveValue(rawAttributeName, context);
    // A Number parameter is a string to CloudFormation wherever it is referenced.
    const resolvedAttributeName = typeof resolved === 'number' ? String(resolved) : resolved;
    if (typeof resolvedAttributeName !== 'string') {
      throw markNonRetryable(
        new Error(
          `Fn::GetAtt attribute name for ${displayMasked(resolver, logicalId, context)} must resolve to a string, got ${typeof resolvedAttributeName}: ${logOperand(resolver, stringifyValue(maskValueLeaves(resolver, resolvedAttributeName, context)), context, { render: String })}`
        )
      );
    }
    attributeName = resolvedAttributeName;
  } else {
    const split = splitGetAttStringForm(getAtt);
    if (split === undefined) {
      // Non-retryable: retry classifiers match substrings, so a template name like
      // `ThrottlingWidget` would make this refusal look transient.
      throw markNonRetryable(
        new Error(
          `Invalid Fn::GetAtt format: ${logOperand(resolver, getAtt, context, { render: 'plain' })}`
        )
      );
    }
    logicalId = split.logicalId;
    attributeName = split.attributeName;
  }

  const resource = lookupResourceRecord(resolver, logicalId, 'Fn::GetAtt', context);
  if (!resource) {
    // `cdkd scrub` matches this message by regex (abandoned-scan.ts); keep the wording in sync.
    throw markNonRetryable(
      new Error(`Resource ${displayMasked(resolver, logicalId, context)} not found for Fn::GetAtt`)
    );
  }

  // Record before any branch below, so a refusal that renders the physical id is masked too.
  recordSecretNamedRead(logicalId, undefined, context);

  // Must run before the flat-member assembly and the heal, even when an older record holds a
  // value.
  refuseEndpointTheEngineLacks(resolver, resource, logicalId, attributeName, context);
  refuseRejectedGetAtt(resolver, resource.resourceType, logicalId, attributeName, context);
  refuseUnexposedRecordedIdentity(
    resolver,
    resource.resourceType,
    logicalId,
    attributeName,
    context
  );

  const skipCachedAttribute =
    isOwnershipKey(resource.resourceType, attributeName) ||
    isAlwaysLiveAttribute(resource.resourceType, attributeName);

  if (!skipCachedAttribute && resource.attributes !== undefined) {
    // `Object.hasOwn`: `attributeName` is free-form template text, so `constructor` must not read
    // Object.prototype.
    const storedValue = Object.hasOwn(resource.attributes, attributeName)
      ? resource.attributes[attributeName]
      : assembleFlatObjectAttribute(resource.resourceType, attributeName, resource.attributes);
    const staleShapeRead =
      storedValue === undefined
        ? undefined
        : healStaleShapeAttribute(resolver, logicalId, resource, attributeName, context);
    const staleShape = staleShapeRead === undefined ? undefined : await staleShapeRead;
    if (staleShape?.kind === 'served') return staleShape.value;
    // A security group record without a template `VpcId` may hold ''; treat it as absent for this
    // one attribute only.
    const flatValue =
      staleShape?.kind === 'absent' ||
      isImpossibleEmptyStoredAttribute(
        resource.resourceType,
        attributeName,
        storedValue,
        resource.physicalId
      )
        ? undefined
        : storedValue;
    if (flatValue !== undefined) {
      if (isStalePlaceholderArnAttribute(resource.resourceType, attributeName, flatValue)) {
        const outcome = await healStaleAttributes(resolver, logicalId, resource, context);
        const healed = usableHealedAttribute(resolver, outcome, attributeName);
        if (
          healed !== undefined &&
          !isStalePlaceholderArnAttribute(resource.resourceType, attributeName, healed)
        ) {
          return serveHealedAttribute(
            resolver,
            logicalId,
            attributeName,
            healed,
            context,
            resource.resourceType
          );
        }
        rejectPlaceholderArnAttribute(
          resolver,
          resource,
          attributeName,
          flatValue,
          logicalId,
          context,
          outcome
        );
      }
      const name =
        flatValue === SECRET_MASK ? nameFromPhysicalId(resource, attributeName) : undefined;
      if (name !== undefined) return name;
      const echoed = await evaluatedEcho(
        resolver,
        logicalId,
        resource,
        attributeName,
        flatValue,
        context
      );
      if (echoed !== undefined) return echoed.value;
      const ownIdRead = healMaskedOwnIdAttribute(
        resolver,
        logicalId,
        resource,
        attributeName,
        flatValue,
        context
      );
      if (ownIdRead !== undefined) {
        const ownId = await ownIdRead;
        if (ownId !== undefined) return ownId;
      }
      if (
        resource.resourceType === 'AWS::Route53::HostedZone' &&
        attributeName === 'NameServers' &&
        typeof flatValue === 'string'
      ) {
        const nameServers = flatValue === '' ? [] : flatValue.split(',');
        const notedNameServers = noteAttributeSecrecy(
          resolver,
          logicalId,
          attributeName,
          nameServers,
          context
        );
        resolver.logger.debug(
          `Normalized legacy Fn::GetAtt attribute: ${logRender(resolver, logicalId, context)}.${logRender(resolver, attributeName, context)} normalized to ${logOperand(resolver, stringifyAttributeForLog(attributeName, maskValueLeaves(resolver, nameServers, context), resource.resourceType), context, { structured: isStructured(nameServers), redacted: isLogRedactedAttribute(resource.resourceType, attributeName) })}`
        );
        return notedNameServers;
      }
      const reresolvesNestedReference =
        resource.resourceType === NESTED_STACK_RESOURCE_TYPE &&
        attributeName.startsWith(NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX) &&
        carriesDynamicReference(flatValue);
      if (
        context.producerCredentialSink !== undefined &&
        mayCarryUnjudgedCredential(resource, attributeName) &&
        typeof context.stackName === 'string' &&
        context.stackName !== ''
      ) {
        const childStackName = `${context.stackName}~${logicalId}`;
        await recordProducerCredentialNeedles(
          context,
          flatValue,
          {
            stackName: childStackName,
            region:
              nestedStackChildRegionFromLocalArn(resource.physicalId) ??
              resolver.resolverRegion ??
              '',
          },
          () =>
            resolver.logger.warn(
              safeMsg`Could not read the state of the nested child of ${displayMasked(resolver, logicalId, context)} for its credentials; a credential its output carries is not masked in this diff (go-to-k/cdkd#7409)`
            )
        );
      }
      // Note secrecy BEFORE the log line: the note is what lets that line mask a `NoEcho` value.
      const notedFlatValue = reresolvesNestedReference
        ? flatValue
        : noteAttributeSecrecy(
            resolver,
            logicalId,
            attributeName,
            flatValue,
            context,
            await hidesNestedOutput(
              resolver,
              logicalId,
              resource,
              attributeName,
              flatValue,
              context
            )
          );
      resolver.logger.debug(
        `Resolved Fn::GetAtt from attributes: ${logRender(resolver, logicalId, context)}.${logRender(resolver, attributeName, context)} resolved to ${logOperand(resolver, stringifyAttributeForLog(attributeName, maskValueLeaves(resolver, flatValue, context), resource.resourceType), context, { structured: isStructured(flatValue), redacted: isLogRedactedAttribute(resource.resourceType, attributeName) })}`
      );
      // `sourceKey` comes from the RAW GetAtt argument, as the persist path derives it. Resolve in
      // the child's region: secret names are regional.
      if (reresolvesNestedReference) {
        const childRegion = nestedStackChildRegionFromLocalArn(resource.physicalId);
        const nestedOrigin = `nested stack ${logicalId} ${displayLeaf(resolver, attributeName, context)}`;
        const nestedSourceKey = crossStackSourceKey({ 'Fn::GetAtt': getAtt });
        const routes =
          context.recordedSecretValues === undefined || carriesSecretMask(flatValue)
            ? undefined
            : recordedTokenRoutes(flatValue, resource);
        const read = (): Promise<unknown> =>
          routes !== undefined
            ? reresolveByRecordedRoutes(
                resolver,
                flatValue,
                logicalId,
                context,
                nestedOrigin,
                nestedSourceKey,
                routes,
                { region: childRegion }
              )
            : reresolveCrossStackValue(
                resolver,
                flatValue,
                childRegion,
                context,
                nestedOrigin,
                nestedSourceKey
              );
        // Which text of the output is the secret is known, as for any other attribute. Not where an
        // intrinsic names the output: two outputs may hold one value under different references.
        const placed =
          nestedSourceKey === undefined ? undefined : await withoutConsumptionStamps(read);
        // No needle finds a short secret in the output, so the call around it is masked whole.
        const served =
          placed === undefined || holdsShortSecret(flatValue, context) ? await read() : placed;
        noteServedReferences(flatValue, context);
        return served;
      }
      return await servedFromRecord(
        attributeName,
        resolver,
        notedFlatValue,
        logicalId,
        context,
        `${logicalId}.${displayLeaf(resolver, attributeName, context)}`,
        crossStackSourceKey({ 'Fn::GetAtt': getAtt })
      );
    }

    if (attributeName.includes('.')) {
      const parts = attributeName.split('.');
      let cursor: unknown = resource.attributes;
      for (const part of parts) {
        if (
          cursor &&
          typeof cursor === 'object' &&
          Object.hasOwn(cursor as Record<string, unknown>, part)
        ) {
          cursor = (cursor as Record<string, unknown>)[part];
        } else {
          cursor = undefined;
          break;
        }
      }
      if (cursor !== undefined) {
        const echoed = await evaluatedEcho(
          resolver,
          logicalId,
          resource,
          attributeName,
          cursor,
          context
        );
        if (echoed !== undefined) return echoed.value;
        const notedCursor = noteAttributeSecrecy(
          resolver,
          logicalId,
          attributeName,
          cursor,
          context
        );
        resolver.logger.debug(
          `Resolved Fn::GetAtt from nested attributes: ${logRender(resolver, logicalId, context)}.${logRender(resolver, attributeName, context)} resolved to ${logOperand(resolver, stringifyAttributeForLog(attributeName, maskValueLeaves(resolver, cursor, context), resource.resourceType), context, { structured: isStructured(cursor), redacted: isLogRedactedAttribute(resource.resourceType, attributeName) })}`
        );
        return await servedFromRecord(
          attributeName,
          resolver,
          notedCursor,
          logicalId,
          context,
          `${logicalId}.${displayLeaf(resolver, attributeName, context)}`,
          crossStackSourceKey({ 'Fn::GetAtt': getAtt })
        );
      }
    }
  }

  // The fallback would be the synthetic `arn:cdkd-local:...` id, which passes the ARN-shape guard:
  // refuse by type and `Outputs.` prefix.
  if (
    resource.resourceType === NESTED_STACK_RESOURCE_TYPE &&
    attributeName.startsWith(NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX)
  ) {
    // Mask whole `Outputs.<name>` keys, not sliced names: log twins are registered under the whole
    // key.
    const declared = Object.keys(resource.attributes ?? {})
      .filter((k) => k.startsWith(NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX))
      .sort()
      .map((k) => displayMasked(resolver, outputNameLogText(resolver, k, context), context));
    const declaredText = declared.length > 0 ? declared.join(', ') : '(none)';
    const loggedLogicalId = displayMasked(resolver, logicalId, context);
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${loggedLogicalId}, ${displayMasked(resolver, attributeName, context)}]: the nested stack ` +
          `${quotedRender(loggedLogicalId, "'")} declares no output named ` +
          `${quotedRender(logOperand(resolver, outputNameLogText(resolver, attributeName, context), context, { render: 'plain' }), "'")}. ` +
          `Its outputs are ${logOperand(resolver, declaredText, context, { render: 'plain' })}. ` +
          `Check the output name in the nested stack's template, and deploy the child ` +
          `stack again if you have just added it.`
      )
    );
  }

  const live = await liveWritableAttribute(resolver, resource, logicalId, attributeName, context);
  if (live !== undefined) {
    return settledEcho(resolver, logicalId, resource, attributeName, live.value, context);
  }

  let value = await constructWithStaleRecordHeal(
    resolver,
    resource,
    attributeName,
    context,
    logicalId
  );
  recordSecretNamedRead(logicalId, value, context);
  recordCredentialAttributeRead(resource.resourceType, attributeName, value, context);
  value = await settledEcho(resolver, logicalId, resource, attributeName, value, context);
  resolver.logger.debug(
    `Resolved Fn::GetAtt: ${logRender(resolver, logicalId, context)}.${logRender(resolver, attributeName, context)} resolved to ${logOperand(resolver, stringifyAttributeForLog(attributeName, maskValueLeaves(resolver, value, context), resource.resourceType), context, { structured: isStructured(value), redacted: isLogRedactedAttribute(resource.resourceType, attributeName) })}`
  );
  return value;
}

function hidesNestedOutput(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  resource: ResourceState,
  attributeName: string,
  value: unknown,
  context: ResolverContext
): Promise<boolean> {
  if (
    resource.resourceType !== NESTED_STACK_RESOURCE_TYPE ||
    !attributeName.startsWith(NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX)
  ) {
    return Promise.resolve(false);
  }
  const name = attributeName.slice(NESTED_STACK_OUTPUT_ATTRIBUTE_PREFIX.length);
  if (!mayHoldMask(value)) return Promise.resolve(false);
  // The state read below may be the one before this run.
  const ran = ranOutputHidesText(context.producerSecrets?.(logicalId), attributeName);
  if (ran !== undefined) return Promise.resolve(ran);
  const child = childTemplateLoader(getCurrentNestedStackContext()?.nestedTemplates)?.(logicalId);
  if (child !== undefined && readsNothingHidden(child.template, resource.properties)) {
    return Promise.resolve(false);
  }
  return hidesOutputText(name, value, () => {
    if (!context.stackName) return Promise.resolve(undefined);
    const stack = {
      stackName: `${context.stackName}~${logicalId}`,
      region: nestedStackChildRegionFromLocalArn(resource.physicalId) ?? '',
    };
    return producerStateOnce(resolver.resolverRegion, context, stack, () => undefined);
  });
}

/** AWS takes a `{{resolve:...}}` text as the value itself, so a resource must not be sent one. */
async function servedFromRecord(
  attributeName: string,
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  logicalId: string,
  context: ResolverContext,
  display: string,
  sourceKey: string | undefined
): Promise<unknown> {
  const served = await reresolveRecordedReferences(
    resolver,
    value,
    logicalId,
    context,
    display,
    sourceKey
  );
  const producer = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]
    : undefined;
  if (!isPhysicalNameText(served, producer, context.recordedSecretValues)) {
    noteServedReferences(value, context);
  }
  if (
    leavesRepeatedReference(served, context) &&
    !(await sentAsReferenceText(resolver, logicalId, served, context))
  ) {
    pushUnresolvedRead(resolver, context, {
      kind: 'attribute',
      logicalId,
      key: displayMasked(resolver, attributeName, context),
      unresolvedReferences: referenceTokensIn(served),
      display,
    });
  }
  return served;
}

async function settledEcho(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  resource: ResourceState,
  attributeName: string,
  value: unknown,
  context: ResolverContext
): Promise<unknown> {
  const sourceKey = sourceKeyOf(logicalId, attributeName);
  if (noteFreshSecretEcho(resolver, logicalId, attributeName, value, context, sourceKey)) {
    return value;
  }
  return settleLiveSecretEcho(
    resolver,
    logicalId,
    attributeName,
    value,
    resource,
    context,
    sourceKey
  );
}

async function evaluatedEcho(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  resource: ResourceState,
  attributeName: string,
  recorded: unknown,
  context: ResolverContext
): Promise<{ value: unknown } | undefined> {
  if (context.noEchoAttributeOverrides?.has(logicalId)) return undefined;
  const rebuilt = await rebuildMaskedAttribute(
    resolver,
    logicalId,
    resource,
    attributeName,
    recorded,
    context,
    sourceKeyOf(logicalId, attributeName)
  );
  if (rebuilt !== undefined) return rebuilt;
  const echoed = await evaluateRecordedSecretEcho(
    resolver,
    logicalId,
    attributeName,
    recorded,
    resource,
    context,
    sourceKeyOf(logicalId, attributeName)
  );
  if (echoed === undefined) return undefined;
  resolver.logger.debug(
    safeMsg`Resolved Fn::GetAtt from the property it repeats: ${logRender(resolver, logicalId, context)}.${logRender(resolver, attributeName, context)}`
  );
  return echoed;
}

/**
 * Throws rather than falling back like `Ref`: a non-ARN under an ARN attribute would deploy a
 * wrong value.
 */
export function rejectPlaceholderArnAttribute(
  resolver: IntrinsicFunctionResolver,
  resource: ResourceState,
  attributeName: string,
  value: unknown,
  logicalId: string,
  context?: ResolverContext,
  // `healOutcome` undefined means no healer on this context, so nothing was re-read.
  healOutcome?: StaleAttributeHealOutcome
): void {
  if (!isStalePlaceholderArnAttribute(resource.resourceType, attributeName, value)) return;
  throw markNonRetryable(
    new IntrinsicResolutionRefusalError(
      `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ` +
        `${resource.resourceType}: the recorded value ${quotedRender(logOperand(resolver, stringifyValue(maskValueLeaves(resolver, value, context)), context, { render: String }), '"')} is a placeholder ` +
        `written by an older cdkd version — its region and account ` +
        `fields are literal wildcards, so it is not a usable ARN. ` +
        staleRecordRemedy(resolver, healOutcome, context)
    )
  );
}

/**
 * scripts/gen-sdk-attr-coverage.ts reads this function and its `constructAttributeFor*` helpers by
 * name.
 */
export async function constructAttribute(
  resolver: IntrinsicFunctionResolver,
  resource: ResourceState,
  attributeName: string,
  context: ResolverContext,
  logicalId: string,
  accountInfo: AwsAccountInfo
): Promise<unknown> {
  const { resourceType, physicalId } = resource;
  // Canonicalize the region here: IAM matching and SigV4 are case-sensitive, and a Cloud Assembly
  // can carry a raw region.
  const { accountId, partition } = accountInfo;
  const region = canonicalizeRegion(accountInfo.region);
  const constructAttributeForCoreTypesResult = await constructAttributeForCoreTypes(
    resolver,
    resource,
    attributeName,
    context,
    logicalId,
    resourceType,
    physicalId,
    accountId,
    partition,
    region
  );
  if (constructAttributeForCoreTypesResult !== NOT_CONSTRUCTED)
    return constructAttributeForCoreTypesResult;
  const constructAttributeForAppTypesResult = await constructAttributeForAppTypes(
    resolver,
    resource,
    attributeName,
    context,
    logicalId,
    resourceType,
    physicalId,
    accountId,
    partition,
    region
  );
  if (constructAttributeForAppTypesResult !== NOT_CONSTRUCTED)
    return constructAttributeForAppTypesResult;
  const constructAttributeForComputeTypesResult = await constructAttributeForComputeTypes(
    resolver,
    attributeName,
    context,
    logicalId,
    resourceType,
    physicalId,
    accountId,
    partition,
    region
  );
  if (constructAttributeForComputeTypesResult !== NOT_CONSTRUCTED)
    return constructAttributeForComputeTypesResult;

  return guardedPhysicalIdFallback(
    resolver,
    logicalId,
    attributeName,
    resourceType,
    physicalId,
    context
  );
}
