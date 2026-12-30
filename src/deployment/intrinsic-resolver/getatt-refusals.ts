import { isLogMuted } from '../../utils/log-mute.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { describeAwsFailure, verbosePointerSentence } from '../../utils/aws-failure-text.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { displayMasked, logOperand } from './masking-display.js';
import { displaySafe } from '../../utils/display-safe.js';
import { IntrinsicResolutionRefusalError } from '../../utils/error-handler.js';
import { type ResolverContext, quotedRender } from './support.js';
import { markNonRetryable } from '../retryable-errors.js';
import type { ResourceState } from '../../types/state.js';
import { StaleAttributeMissSignal } from '../stale-attribute-heal.js';
import { noteAttributeSecrecy } from './getatt/secrecy.js';
import { getPropertyCoverage } from '../../provisioning/property-coverage.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../../provisioning/primary-identifier-snapshot.generated.js';
import { TOP_LEVEL_PROPERTIES } from '../../provisioning/top-level-required.generated.js';
import { isUnexposedRecordedIdentity } from '../unexposed-identity-attribute.js';
import {
  isAttributeOutsideSchema,
  isUnlistedWritableAttribute,
  recordedWritableValue,
} from '../getatt-schema-attributes.js';
import {
  healWithheld,
  staleRecordRemedy,
  unenrichedRemedy,
  withheldRemedy,
} from './getatt-heal.js';

/**
 * Not `markNonRetryable`: a later attempt may succeed. No `cause`: `formatError` would print AWS's
 * text, which names the caller.
 */
export function refuseUnservedAttribute(
  resolver: IntrinsicFunctionResolver,
  site: {
    logicalId: string;
    attributeName: string;
    resourceType: string;
    physicalId: string;
    context: ResolverContext;
    observed: string;
    remedy: string;
  }
): never {
  const { logicalId, attributeName, resourceType, physicalId, context, observed, remedy } = site;
  throw new IntrinsicResolutionRefusalError(
    `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${displayMasked(resolver, resourceType, context)}: ` +
      `${observed}. The physical id ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }), '"')} is not a usable ` +
      `${displayMasked(resolver, attributeName, context)}, so cdkd refuses to substitute it. ${remedy}`
  );
}

export function refuseUnconstructibleAttribute(
  resolver: IntrinsicFunctionResolver,
  site: {
    logicalId: string;
    attributeName: string;
    resourceType: string;
    context: ResolverContext;
    why: string;
    remedyWhenHealCompleted?: string;
  }
): never {
  const { logicalId, attributeName, resourceType, context, why, remedyWhenHealCompleted } = site;
  const healOutcome =
    context.staleAttributeHeal?.phase === 'settled'
      ? context.staleAttributeHeal.outcome
      : undefined;
  const healCompleted =
    (healOutcome?.kind === 'read' && (healOutcome.withheldKeys?.length ?? 0) === 0) ||
    healOutcome?.kind === 'not-attempted';
  const remedy =
    remedyWhenHealCompleted !== undefined && healCompleted
      ? remedyWhenHealCompleted
      : staleRecordRemedy(resolver, healOutcome, context);
  throw markNonRetryable(
    new IntrinsicResolutionRefusalError(
      `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${displayMasked(resolver, resourceType, context)}: ` +
        `the state record holds no value for it and ${why}, so cdkd refuses to substitute ` +
        `one. ${remedy}`
    )
  );
}

export function refuseUndefinedAttribute(
  resolver: IntrinsicFunctionResolver,
  site: {
    logicalId: string;
    attributeName: string;
    resourceType: string;
    context: ResolverContext;
    defined: string;
  }
): never {
  const { logicalId, attributeName, resourceType, context, defined } = site;
  throw markNonRetryable(
    new IntrinsicResolutionRefusalError(
      `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${displayMasked(resolver, resourceType, context)}: ` +
        `CloudFormation defines no such attribute for this type (its attributes: ${defined}), ` +
        `and rejects the template. Reference one of those attributes instead.`
    )
  );
}

export function describeFailureObserved(
  resolver: IntrinsicFunctionResolver,
  read: string,
  err: unknown,
  context?: ResolverContext
): string {
  // `displaySafe`, not `stripControlChars`: the latter keeps U+2028/U+2029, which render as line
  // breaks.
  const name =
    displaySafe(err instanceof Error && err.name ? err.name : 'Error', { asciiOnly: true })
      .slice(0, 64)
      .trim() || 'Error';
  const status = (err as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata
    ?.httpStatusCode;
  const errorClass =
    typeof status === 'number' && Number.isInteger(status) ? `${name}, HTTP ${status}` : name;
  resolver.logger.debug(
    `${read} failed (${errorClass}): ${logOperand(resolver, describeAwsFailure(err).detail, context, { render: 'plain' })}`
  );
  return verbosePointerSentence()
    ? `${read} failed (${errorClass}); re-run with --verbose for the AWS error text`
    : `${read} failed (${errorClass}); the AWS error text is in the debug output above`;
}

export function isPhysicalIdIdentifier(
  resourceType: string,
  primaryIdentifier: ReadonlySet<string>,
  attribute: string
): boolean {
  if (IDENTIFIER_NOT_PHYSICAL_ID_TYPES.has(resourceType)) return false;
  return primaryIdentifier.has(attribute);
}

const IDENTIFIER_NOT_PHYSICAL_ID_TYPES: ReadonlySet<string> = new Set([
  'AWS::CodeCommit::Repository',
  'AWS::EC2::Route',
  'AWS::EC2::VPCGatewayAttachment',
]);

export function isOwnArnAttribute(resourceType: string, attributeName: string): boolean {
  const typeName = resourceType.split('::').pop() ?? '';
  const lower = attributeName.toLowerCase();
  return lower === 'arn' || lower === `${typeName.toLowerCase()}arn`;
}

/**
 * For DocDB, CloudFormation accepts the change set but rejects the output on execution, so
 * re-measure that case by executing the change set.
 * cfn-verdict: getatt-cfn-rejected-attributes (dated in scripts/cfn-verdicts.ts, #8006)
 */
export const CFN_REJECTED_GETATT_ATTRIBUTES: ReadonlySet<string> = new Set([
  'AWS::CloudFormation::WaitCondition.Id',
  'AWS::CloudFormation::WaitConditionHandle.Id',
  'AWS::DocDB::DBCluster.Id',
  'AWS::ElasticLoadBalancingV2::ListenerCertificate.Id',
  'AWS::IAM::UserToGroupAddition.Id',
  'AWS::Route53::RecordSetGroup.Id',
  'AWS::CloudFormation::Stack.ChangeSetId',
  'AWS::CloudFormation::Stack.CreationTime',
  'AWS::CloudFormation::Stack.LastUpdateTime',
  'AWS::CloudFormation::Stack.Outputs',
  'AWS::CloudFormation::Stack.ParentId',
  'AWS::CloudFormation::Stack.RootId',
  'AWS::CloudFormation::Stack.StackId',
  'AWS::CloudFormation::Stack.StackStatus',
]);

function isCcIdentifier(resourceType: string, attribute: string): boolean {
  const fields = PRIMARY_IDENTIFIER_SNAPSHOT.get(resourceType);
  return fields?.length === 1 && fields[0] === `/properties/${attribute}`;
}

/**
 * Each equals `Ref` on real CloudFormation. An attribute CloudFormation rejects belongs in the
 * refusal set even if it matches `Ref` in cdkd.
 */
export const PHYSICAL_ID_ATTRIBUTES: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::Account.Id',
  'AWS::Budgets::Budget.Id',
  'AWS::EC2::NetworkAclEntry.Id',
  'AWS::EC2::SecurityGroup.Id',
  'AWS::EC2::SubnetRouteTableAssociation.Id',
  'AWS::EC2::VPNGatewayRoutePropagation.Id',
  'AWS::EFS::MountTarget.Id',
  'AWS::IAM::Policy.Id',
  'AWS::SQS::QueuePolicy.Id',
]);

/**
 * Correct values for KNOWN attributes must not route through here; give them explicit `case`s in
 * the per-type handlers.
 */
export function guardedPhysicalIdFallback(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  attributeName: string,
  resourceType: string,
  physicalId: string,
  context?: ResolverContext
): unknown {
  // A writable property of an SDK-created resource answers its recorded value before any verdict;
  // the probe-context raise must precede the shape test.
  {
    const own =
      context?.resources !== undefined && Object.hasOwn(context.resources, logicalId)
        ? context.resources[logicalId]
        : undefined;
    const readOnly = getPropertyCoverage(resourceType)?.readOnly;
    const served =
      own?.provisionedBy !== 'cc-api' && readOnly !== undefined
        ? recordedWritableValue(resourceType, attributeName, readOnly, own)
        : undefined;
    if (served !== undefined && served !== 'absent') {
      return context === undefined
        ? served.value
        : noteAttributeSecrecy(resolver, logicalId, attributeName, served.value, context);
    }
  }
  if (context?.staleAttributeHeal?.phase === 'probe') throw new StaleAttributeMissSignal();
  const healOutcome =
    context?.staleAttributeHeal?.phase === 'settled'
      ? context.staleAttributeHeal.outcome
      : undefined;
  const recordMayBeStale = healOutcome?.kind === 'failed' || healOutcome?.kind === 'not-found';
  const loggedType = displayMasked(resolver, resourceType, context);
  const expectsArnShape = /(?:Arn|ARN)$/.test(attributeName) && !physicalId.startsWith('arn:');
  const expectsUrlShape = /(?:Url|URL)$/.test(attributeName) && !/^https?:\/\//.test(physicalId);
  if (expectsArnShape || expectsUrlShape) {
    const expectedShape = expectsArnShape ? 'an ARN (arn:...)' : 'a URL (http(s)://...)';
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${loggedType}: ` +
          (recordMayBeStale
            ? `the state record holds no value for it, and the physical ID `
            : `attributes are not enriched for this resource type, and the physical ID `) +
          `fallback ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }), '"')} is not ${expectedShape}. CloudFormation would return ` +
          `a different value here, so falling back to the physical ID would silently ` +
          `produce a wrong value (e.g. in stack Outputs). ` +
          (recordMayBeStale
            ? staleRecordRemedy(resolver, healOutcome, context)
            : unenrichedRemedy(resolver, resourceType, attributeName, healOutcome, context))
      )
    );
  }
  const topAttribute = attributeName.split('.')[0] ?? attributeName;
  // `Object.hasOwn`: `logicalId` is template text (`constructor`, `__proto__`).
  const resources = context?.resources;
  const record =
    resources !== undefined && Object.hasOwn(resources, logicalId)
      ? resources[logicalId]
      : undefined;
  // A read that answered without the attribute only warns below: the schema lists attributes some
  // reads never return. One that failed or withheld it proves nothing about the physical id. The
  // declared value is no answer either: it may be a secret, or spelled differently by AWS.
  const readWithheld =
    healOutcome?.kind === 'read' && healWithheld(resolver, healOutcome, attributeName);
  const ccReadUnanswered =
    record?.provisionedBy === 'cc-api' &&
    (recordMayBeStale || readWithheld) &&
    TOP_LEVEL_PROPERTIES.get(resourceType)?.includes(topAttribute) === true &&
    !isCcIdentifier(resourceType, attributeName);
  if (resolver.strictGetAtt) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${loggedType}: ` +
          (recordMayBeStale
            ? `the state record holds no value for it, and --strict-getatt `
            : `attributes are not enriched for this resource type, and --strict-getatt `) +
          `rejects the physical ID fallback ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }), '"')} (which may not be the value ` +
          `CloudFormation would return). ${ccReadUnanswered || isAttributeOutsideSchema(resourceType, attributeName) ? '' : 'Drop --strict-getatt to fall back with a warning. '}` +
          (recordMayBeStale
            ? staleRecordRemedy(resolver, healOutcome, context)
            : unenrichedRemedy(resolver, resourceType, attributeName, healOutcome, context))
      )
    );
  }
  // Keep after the heal: a record or re-read may still hold a name an older schema had.
  if (isAttributeOutsideSchema(resourceType, attributeName)) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${loggedType}: ` +
          `the type's schema declares no property ${displayMasked(resolver, attributeName, context)} (a CloudFormation deploy stops with ` +
          `"Requested attribute ... does not exist in schema"), and the physical ID is not its value. ` +
          `Read an attribute the type declares, or use Ref.`
      )
    );
  }
  const coverage = getPropertyCoverage(resourceType);
  if (
    record?.provisionedBy !== 'cc-api' &&
    coverage !== undefined &&
    (coverage.readOnly.has(topAttribute) ||
      isUnlistedWritableAttribute(resourceType, topAttribute, coverage.readOnly)) &&
    !isPhysicalIdIdentifier(resourceType, coverage.primaryIdentifier, topAttribute) &&
    !PHYSICAL_ID_ATTRIBUTES.has(`${resourceType}.${attributeName}`) &&
    !(isOwnArnAttribute(resourceType, attributeName) && physicalId.startsWith('arn:'))
  ) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${loggedType}: ` +
          (recordMayBeStale
            ? `the state record holds no value for it, and its physical ID `
            : healOutcome?.kind === 'read'
              ? `the provider's re-read of the resource reports no value for it (one still creating has none yet), and its physical ID `
              : `cdkd does not record it for this resource type, and its physical ID `) +
          `${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }), '"')} is not the value CloudFormation returns, ` +
          `so serving it would silently produce a wrong value. ` +
          (recordMayBeStale
            ? staleRecordRemedy(resolver, healOutcome, context)
            : unenrichedRemedy(resolver, resourceType, attributeName, healOutcome, context))
      )
    );
  }
  if (ccReadUnanswered) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${loggedType}: ` +
          `the state record holds no value for it, and its physical ID ` +
          `${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }), '"')} is not the value CloudFormation returns, ` +
          `so serving it would silently produce a wrong value. ` +
          staleRecordRemedy(resolver, healOutcome, context)
      )
    );
  }
  if (!isLogMuted()) resolver.physicalIdFallbackCount++;
  if (recordMayBeStale) {
    resolver.logger.warn(
      `The state record for ${displayMasked(resolver, logicalId, context)} (${loggedType}) holds no ` +
        `${displayMasked(resolver, attributeName, context)}, returning physical ID. ` +
        staleRecordRemedy(resolver, healOutcome, context)
    );
    return physicalId;
  }
  const withheld =
    healOutcome?.kind === 'read' && healWithheld(resolver, healOutcome, attributeName)
      ? `. ${withheldRemedy(resolver, context)}`
      : '';
  resolver.logger.warn(
    `Unknown attribute ${displayMasked(resolver, attributeName, context)} for resource type ${loggedType}, returning physical ID${withheld}`
  );
  return physicalId;
}

/**
 * CloudFormation answers empty Address/Port for these; cdkd deliberately refuses. No string
 * `Engine` means no verdict.
 */
function endpointTheEngineLacks(
  resource: ResourceState,
  attributeName: string
): string | undefined {
  if (resource.resourceType !== 'AWS::ElastiCache::CacheCluster') return undefined;
  const engine = resource.properties?.['Engine'];
  if (typeof engine !== 'string') return undefined;
  const top = attributeName.split('.')[0];
  const isMemcached = engine.toLowerCase() === 'memcached';
  if (top === 'RedisEndpoint' && isMemcached) return 'RedisEndpoint';
  if (top === 'ConfigurationEndpoint' && !isMemcached) return 'ConfigurationEndpoint';
  return undefined;
}

export function refuseEndpointTheEngineLacks(
  resolver: IntrinsicFunctionResolver,
  resource: ResourceState,
  logicalId: string,
  attributeName: string,
  context: ResolverContext | undefined
): void {
  const lacking = endpointTheEngineLacks(resource, attributeName);
  if (lacking === undefined) return;
  const engine = String(resource.properties?.['Engine']);
  const other = lacking === 'RedisEndpoint' ? 'ConfigurationEndpoint' : 'RedisEndpoint';
  throw markNonRetryable(
    new IntrinsicResolutionRefusalError(
      `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ` +
        `${displayMasked(resolver, attributeName, context)}]: the cache cluster's engine is ` +
        `${logOperand(resolver, engine, context, { render: 'plain' })}, which has no ${lacking}. CloudFormation answers an ` +
        `empty Address and Port for it; cdkd refuses instead of passing an empty endpoint on. ` +
        `Reference ${other} instead.`
    )
  );
}

/** Check before reading attributes or healing; `cdkd orphan` needs it too. */
export function isRejectedGetAtt(resourceType: string, attributeName: string): boolean {
  // cfn-verdict: getatt-cfn-rejected-attributes (dated in scripts/cfn-verdicts.ts, #8006)
  return CFN_REJECTED_GETATT_ATTRIBUTES.has(`${resourceType}.${attributeName}`);
}

export function refuseRejectedGetAtt(
  resolver: IntrinsicFunctionResolver,
  resourceType: string,
  logicalId: string,
  attributeName: string,
  context: ResolverContext | undefined
): void {
  if (isRejectedGetAtt(resourceType, attributeName)) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${displayMasked(resolver, resourceType, context)}: ` +
          `CloudFormation does not support this attribute in Fn::GetAtt. ` +
          (resourceType === 'AWS::CloudFormation::Stack'
            ? `Remove the reference; a nested stack supports only Outputs.<Key> attributes.`
            : `Remove the reference.`)
      )
    );
  }
}

/**
 * Refuse before reading the record, strict or not. The committed schema lists too few attributes
 * to refuse arbitrary ones.
 */
export function refuseUnexposedRecordedIdentity(
  resolver: IntrinsicFunctionResolver,
  resourceType: string,
  logicalId: string,
  attributeName: string,
  context: ResolverContext | undefined
): void {
  if (!isUnexposedRecordedIdentity(resourceType, attributeName)) return;
  throw markNonRetryable(
    new IntrinsicResolutionRefusalError(
      `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ` +
        `${displayMasked(resolver, attributeName, context)}] for ${displayMasked(resolver, resourceType, context)}: ` +
        `CloudFormation does not expose ${displayMasked(resolver, attributeName, context)} as an attribute ` +
        `of this type and rejects the template. cdkd records it for its own identity checks only. ` +
        `Read an attribute the type exposes, or use Ref.`
    )
  );
}
