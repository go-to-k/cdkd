import type { Route53Provider } from '../route53-provider.js';
import { Route53Client, type ResourceRecordSet } from '@aws-sdk/client-route-53';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { hasReplayMayCollide } from '../../../deployment/retryable-errors.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import { neverReachedAws } from '../../never-reached-aws.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generateResourceName } from '../../resource-name.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { normalizeRecordName } from './shared.js';

export const RECORD_SET_GROUP_TYPE = 'AWS::Route53::RecordSetGroup';

export const RECORD_IDENTITY_FIELDS = ['Name', 'Type', 'SetIdentifier'] as const;

/** Must cover every field `buildResourceRecordSet` sends; a DELETE must match them exactly. */
export const RECORD_VALUE_FIELDS = [
  'TTL',
  'ResourceRecords',
  'AliasTarget',
  'Weight',
  'Region',
  'Failover',
  'MultiValueAnswer',
  'HealthCheckId',
  'GeoLocation',
  'GeoProximityLocation',
  'CidrRoutingConfig',
  'AZAffinity',
] as const;

export function recordSetGroupCompositeId(hostedZoneId: string, groupName: string): string {
  return `${hostedZoneId}|${groupName}`;
}

export const GROUP_NAME_MAX_LENGTH = 255;

export function generatedGroupName(logicalId: string): string {
  return generateResourceName(logicalId, { maxLength: GROUP_NAME_MAX_LENGTH });
}

/** A logical id holds no hyphen, so a segment match cannot be a fragment. */
export function namesThisGroup(name: string, logicalId: string): boolean {
  return name === logicalId || name.split('-').includes(logicalId);
}

/** The name must be this group's: two non-empty segments do not prove a cdkd id. */
export function parseRecordSetGroupCompositeId(
  physicalId: string,
  logicalId: string
): { hostedZoneId: string; groupName: string } | undefined {
  const parts = physicalId.split('|');
  if (parts.length !== 2) return undefined;
  const [hostedZoneId, groupName] = parts;
  if (!hostedZoneId || !groupName || !namesThisGroup(groupName, logicalId)) return undefined;
  return { hostedZoneId, groupName };
}

export function existingGroupName(physicalId: string, logicalId: string): string {
  const parsed = parseRecordSetGroupCompositeId(physicalId, logicalId);
  if (parsed) return parsed.groupName;
  if (!physicalId.includes('|')) return physicalId;
  const parts = physicalId.split('|');
  return parts.length === 2 && parts[1] ? parts[1] : logicalId;
}

export function groupRecordSets(
  properties: Record<string, unknown> | undefined
): { records: Record<string, unknown>[] } | { refusal: string } {
  const raw = properties?.['RecordSets'];
  if (raw === undefined || raw === null) return { records: [] };
  if (!Array.isArray(raw)) return { refusal: 'RecordSets is not a list' };
  const records: Record<string, unknown>[] = [];
  for (const [index, entry] of raw.entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return { refusal: `RecordSets[${index}] is not an object` };
    }
    records.push(entry as Record<string, unknown>);
  }
  return { records };
}

export function recordSetKey(record: Record<string, unknown>): string | undefined {
  const comparable = (value: unknown): value is string =>
    typeof value === 'string' &&
    value !== '' &&
    !value.includes('{{resolve:') &&
    !isRedactedRecordedValue(value);
  const name = record['Name'];
  const type = record['Type'];
  const setIdentifier = record['SetIdentifier'];
  if (!comparable(name) || !comparable(type)) return undefined;
  if (setIdentifier !== undefined && !comparable(setIdentifier)) return undefined;
  return JSON.stringify([normalizeRecordName(name), type, setIdentifier ?? '']);
}

export function groupZoneProperties(
  properties: Record<string, unknown>,
  records: Record<string, unknown>[]
): { zone: Record<string, unknown> } | { refusal: string } {
  const zone: Record<string, unknown> = {};
  for (const key of ['HostedZoneId', 'HostedZoneName'] as const) {
    const groupValue = properties[key];
    let value: unknown = groupValue;
    for (const [index, record] of records.entries()) {
      const recordValue = record[key];
      if (recordValue === undefined) continue;
      if (value === undefined) {
        value = recordValue;
        continue;
      }
      if (JSON.stringify(recordValue) !== JSON.stringify(value)) {
        return {
          refusal:
            `RecordSets[${index}].${key} differs from the ${key} the rest of the group uses; ` +
            `every record of a RecordSetGroup must be in one hosted zone`,
        };
      }
    }
    if (value !== undefined) zone[key] = value;
  }
  return { zone };
}

export function recordBag(record: Record<string, unknown>): Record<string, unknown> {
  const { HostedZoneId: _zoneId, HostedZoneName: _zoneName, ...rest } = record;
  return rest;
}

export function groupRefusalError(
  message: string,
  logicalId: string,
  physicalId: string | undefined
): ProvisioningError {
  return new ProvisioningError(message, RECORD_SET_GROUP_TYPE, logicalId, physicalId);
}

export function sameRecordSet(a: ResourceRecordSet, b: ResourceRecordSet): boolean {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])])
    );
  };
  const spell = (r: ResourceRecordSet) =>
    JSON.stringify(
      canonical({
        ...r,
        Name: normalizeRecordName(r.Name ?? ''),
        ...(r.AliasTarget && {
          AliasTarget: {
            ...r.AliasTarget,
            DNSName: normalizeRecordName(r.AliasTarget.DNSName ?? ''),
          },
        }),
      })
    );
  return spell(a) === spell(b);
}

/**
 * No SDK replay on 5xx; errors after an ambiguous attempt are marked, since an earlier attempt may
 * have committed the batch.
 */
const updateBatchClients = new WeakMap<Route53Provider, Route53Client>();
export function updateBatchClient(provider: Route53Provider): Route53Client {
  let client = updateBatchClients.get(provider);
  if (!client) {
    client = withoutServerErrorRetries(
      new Route53Client({
        ...ambientClientDefaults(),
        ...(provider.providerRegion ? { region: provider.providerRegion } : {}),
      })
    );
    updateBatchClients.set(provider, client);
  }
  return client;
}

/**
 * Only a client refusal, or a send that reached no endpoint, with no earlier ambiguous attempt in
 * the same send proves nothing applied; a throttle is not ambiguous.
 */
export function provesNothingApplied(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ((error as { $fault?: unknown }).$fault !== 'client' && !neverReachedAws(error)) return false;
  return !hasReplayMayCollide(error);
}

export function isRecordValuesMismatchRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'InvalidChangeBatch' &&
    /values provided do not match the current values/i.test(error.message)
  );
}

export function isRecordNotFoundRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'InvalidChangeBatch' &&
    /but it was not found/i.test(error.message)
  );
}

export const groupSubject = {
  noun: 'record set group',
  remedy: 'set HostedZoneId explicitly',
};
