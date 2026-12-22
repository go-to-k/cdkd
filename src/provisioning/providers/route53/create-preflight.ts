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

export function templateHostedZoneId(
  properties: Record<string, unknown>,
  logicalId: string,
  resourceType: string,
  physicalId: string | undefined,
  noun: string
): string | undefined {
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

export interface HostedZoneCreatePreflight {
  name: string;
  delegationSetId: string | undefined;
  createComment: string;
}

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

  // Refuse a non-string DelegationSetId rather than drop it: a zone's name servers cannot be
  // changed afterwards.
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

export function listedRecords(properties: Record<string, unknown>): Record<string, unknown>[] {
  const parsed = groupRecordSets(properties);
  return 'refusal' in parsed ? [] : parsed.records;
}

// cfn-verdict: route53-record-set-group-shapes (dated in scripts/cfn-verdicts.ts, #8006)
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

export function recordSetGroupCreatePreflight(
  this: Route53Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  replayingState: boolean
): { records: Record<string, unknown>[]; zone: Record<string, unknown> } {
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
