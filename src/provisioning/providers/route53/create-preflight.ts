/**
 * The create pre-flights of the three Route 53 types (go-to-k/cdkd#7627):
 * every check each create makes on the bag before its first AWS call, run by
 * both `create()` and `refuseCreate` (before a destroy-then-create
 * replacement's delete). A module of its own, so the companion modules'
 * exports stay one-per-delegator.
 */
import type { Route53Provider } from '../route53-provider.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { CreateContext } from '../../../types/resource.js';
import { readConfigString, replayWarn, requireConfigString } from '../../config-shape.js';
import { refuseCfnUnresolvableZoneName } from './shared.js';
import {
  groupRecordSets,
  groupRefusalError,
  groupSubject,
  groupZoneProperties,
  recordSetKey,
} from './record-set-group-shape.js';

/**
 * The call-free head of {@link resolveHostedZoneId}: the template's own
 * `HostedZoneId` when it declares one, `undefined` when only a
 * `HostedZoneName` is left to look up, and the "Either ... is required"
 * refusal when it names neither. Shared with the create pre-flights
 * (go-to-k/cdkd#7627), which run it before a replacement's delete.
 */
export function templateHostedZoneId(
  properties: Record<string, unknown>,
  logicalId: string,
  resourceType: string,
  physicalId: string | undefined,
  noun: string
): string | undefined {
  // Guard the TYPE, not just presence: an unresolved intrinsic
  // (`Fn::ImportValue` / `Fn::GetAtt` / a Parameter `Ref`) is an OBJECT and
  // therefore truthy, so an unguarded read stringifies it to
  // `[object Object]` and sends that to AWS as a zone id.
  const hostedZoneId = properties['HostedZoneId'];
  if (typeof hostedZoneId === 'string' && hostedZoneId) return hostedZoneId;
  const hostedZoneName = properties['HostedZoneName'];
  if (typeof hostedZoneName === 'string' && hostedZoneName) return undefined;
  throw new ProvisioningError(
    `Either HostedZoneId or HostedZoneName is required for ${noun} ${logicalId}`,
    resourceType,
    logicalId,
    physicalId
  );
}

// ─── AWS::Route53::HostedZone ──────────────────────────────────────

/** What `hostedZoneCreatePreflight` read off the bag, for the create to send. */
export interface HostedZoneCreatePreflight {
  name: string;
  delegationSetId: string | undefined;
  createComment: string;
}

/**
 * The error `createHostedZone`'s catch throws for a failure that is not
 * already a ProvisioningError, shared with {@link hostedZoneCreatePreflight}
 * so a refusal raised from the pre-flight reads byte-identically.
 */
export function wrapHostedZoneCreateError(
  provider: Route53Provider,
  mask: ((text: string) => string) | undefined,
  error: unknown,
  logicalId: string,
  resourceType: string
): ProvisioningError {
  const cause = error instanceof Error ? error : undefined;
  return error instanceof ProvisioningError
    ? error
    : provider.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create hosted zone ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
}

/**
 * `createHostedZone`'s pre-flight: every check it makes on the bag before any
 * AWS call, and the values the create sends. It makes no call, so a
 * destroy-then-create replacement runs it BEFORE deleting the old zone
 * (`refuseCreate`, go-to-k/cdkd#7627).
 */
export function hostedZoneCreatePreflight(
  this: Route53Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined,
  context?: CreateContext
): HostedZoneCreatePreflight {
  const name = properties['Name'] as string;
  if (!name) {
    throw new ProvisioningError(
      `Name is required for hosted zone ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  // go-to-k/cdkd#2762: create-only (declaring it used to route the zone
  // through Cloud Control). Sent as declared; Route 53 accepts both the bare
  // id and its `/delegationset/` form (measured us-east-1, 2026-10-27). A
  // non-string is refused, not dropped: dropping it would give the zone a
  // fresh set of name servers, which cannot be changed afterwards.
  let delegationSetId: string | undefined;
  try {
    delegationSetId =
      requireConfigString(
        properties['DelegationSetId'],
        '',
        'AWS::Route53::HostedZone DelegationSetId',
        replayWarn(this.logger, context)
      ) || undefined;
  } catch (error) {
    throw new ProvisioningError(
      `Hosted zone ${logicalId}: ${describeAwsFailure(error).detail}`,
      resourceType,
      logicalId,
      undefined,
      error instanceof Error ? error : undefined
    );
  }

  let createComment: string;
  try {
    const hostedZoneConfig = properties['HostedZoneConfig'] as Record<string, unknown> | undefined;
    // Refuse a malformed container rather than silently dropping the comment
    // (issue #1493): the truthiness gate in the create indexes it, so a
    // string / array / unresolved intrinsic would yield `undefined` and no
    // comment. Wrapped as the create's catch wraps it.
    createComment = readConfigString(
      hostedZoneConfig,
      'Comment',
      '',
      'AWS::Route53::HostedZone HostedZoneConfig'
    );
  } catch (error) {
    throw wrapHostedZoneCreateError(this, mask, error, logicalId, resourceType);
  }
  return { name, delegationSetId, createComment };
}

// ─── AWS::Route53::RecordSet ───────────────────────────────────────

/**
 * `createRecordSet`'s pre-flight: every check it makes on the bag before any
 * AWS call. It makes no call, so a destroy-then-create replacement runs it
 * BEFORE deleting the old record (`refuseCreate`, go-to-k/cdkd#7627). The
 * zone lookup by `HostedZoneName` is a call, so only the template's own zone
 * keys are checked here.
 */
export function recordSetCreatePreflight(
  this: Route53Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  replayingState: boolean
): void {
  refuseCfnUnresolvableZoneName(
    this,
    properties['HostedZoneName'],
    'Record set',
    logicalId,
    resourceType,
    undefined,
    replayingState
  );
  templateHostedZoneId(properties, logicalId, resourceType, undefined, 'record set');
}

// ─── AWS::Route53::RecordSetGroup ──────────────────────────────────

/** The usable entries of `RecordSets` (none when it is not a list). */
export function listedRecords(properties: Record<string, unknown>): Record<string, unknown>[] {
  const parsed = groupRecordSets(properties);
  return 'refusal' in parsed ? [] : parsed.records;
}

// cfn-verdict: route53-record-set-group-shapes (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * The group shapes CloudFormation refuses (go-to-k/cdkd#6540, measured):
 * - a zone key on a `RecordSets` entry ("Encountered unsupported property
 *   HostedZoneName" / "... HostedZoneId");
 * - a group naming neither or both of `HostedZoneId` / `HostedZoneName`
 *   ("Exactly one of HostedZoneId and HostedZoneName must be specified");
 * - an empty or absent `RecordSets` ("Property RecordSets cannot be empty.");
 * - a group `HostedZoneName` other than the zone's exact spelling.
 * Template paths only; a state record warns.
 */
export function refuseCfnGroupZoneShape(
  provider: Route53Provider,
  properties: Record<string, unknown>,
  records: Record<string, unknown>[],
  logicalId: string,
  resourceType: string,
  physicalId: string | undefined,
  stateBorne: boolean
): void {
  const refuse = (message: string) => {
    if (stateBorne) provider.logger.warn(safeMsg`${message}. Proceeding for this state replay.`);
    else throw groupRefusalError(message, logicalId, physicalId);
  };
  const index = records.findIndex(
    (record) => record['HostedZoneName'] !== undefined || record['HostedZoneId'] !== undefined
  );
  // cfn-verdict: route53-record-set-group-shapes (dated in scripts/cfn-verdicts.ts, #8006)
  if (index >= 0) {
    refuse(
      `Record set group ${logicalId}: RecordSets[${index}] declares a hosted zone, which ` +
        `CloudFormation refuses as an unsupported property of a group's record; name the zone ` +
        `on the group`
    );
  }
  const zoneKeys = ['HostedZoneId', 'HostedZoneName'].filter((k) => properties[k] !== undefined);
  if (zoneKeys.length !== 1) {
    refuse(
      `Record set group ${logicalId}: exactly one of HostedZoneId and HostedZoneName must be ` +
        `specified (the group names ${zoneKeys.length === 0 ? 'neither' : 'both'})`
    );
  }
  // Only an absent or empty list is "empty"; a malformed one keeps
  // `desiredGroup`'s own message.
  const listed = properties['RecordSets'];
  if (listed === undefined || listed === null || (Array.isArray(listed) && listed.length === 0)) {
    refuse(`Record set group ${logicalId}: RecordSets cannot be empty`);
  }
  refuseCfnUnresolvableZoneName(
    provider,
    properties['HostedZoneName'],
    'Record set group',
    logicalId,
    resourceType,
    physicalId,
    stateBorne
  );
}

/**
 * The group's records and zone properties from a DESIRED bag, refusing a
 * malformed list or a record cdkd cannot identify before any AWS call.
 */
export function desiredGroup(
  properties: Record<string, unknown>,
  logicalId: string,
  physicalId: string | undefined
): { records: Record<string, unknown>[]; zone: Record<string, unknown> } {
  const parsed = groupRecordSets(properties);
  if ('refusal' in parsed) {
    throw groupRefusalError(
      `Record set group ${logicalId}: ${parsed.refusal}`,
      logicalId,
      physicalId
    );
  }
  for (const [index, record] of parsed.records.entries()) {
    if (recordSetKey(record) === undefined) {
      throw groupRefusalError(
        `Record set group ${logicalId}: RecordSets[${index}] needs a plain string Name and Type ` +
          `(and SetIdentifier, when set) to be written`,
        logicalId,
        physicalId
      );
    }
  }
  const zone = groupZoneProperties(properties, parsed.records);
  if ('refusal' in zone) {
    throw groupRefusalError(
      `Record set group ${logicalId}: ${zone.refusal}`,
      logicalId,
      physicalId
    );
  }
  return { records: parsed.records, zone: zone.zone };
}

/**
 * `createRecordSetGroup`'s pre-flight: every check it makes on the bag before
 * any AWS call, and the records and zone keys the create then uses. It makes
 * no call, so a destroy-then-create replacement runs it BEFORE deleting the
 * old records (`refuseCreate`, go-to-k/cdkd#7627). The zone lookup by
 * `HostedZoneName` is a call, so only the template's own zone keys are
 * checked here.
 */
export function recordSetGroupCreatePreflight(
  this: Route53Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  replayingState: boolean
): { records: Record<string, unknown>[]; zone: Record<string, unknown> } {
  // CloudFormation's own refusals first, then cdkd's shape checks.
  refuseCfnGroupZoneShape(
    this,
    properties,
    listedRecords(properties),
    logicalId,
    resourceType,
    undefined,
    replayingState
  );
  const group = desiredGroup(properties, logicalId, undefined);
  templateHostedZoneId(group.zone, logicalId, resourceType, undefined, groupSubject.noun);
  return group;
}
