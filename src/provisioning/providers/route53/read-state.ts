import type { Route53Provider } from '../route53-provider.js';
import {
  GetHostedZoneCommand,
  ListQueryLoggingConfigsCommand,
  ListResourceRecordSetsCommand,
  ListTagsForResourceCommand,
  type RRType,
} from '@aws-sdk/client-route-53';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { canonicalizeRoute53QueryName as canonicalizeQueryName } from '../../composite-id.js';
import type { ResourceNotFound } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { isUsableAttemptedName } from '../../../state/unsettled-properties.js';
import { errorNamed, readGlobalAbsence } from '../../resource-absence.js';
import {
  ACCELERATED_RECOVERY_ON_STATUSES,
  bareHostedZoneId,
  normalizeRecordName,
  parseRecordSetCompositeId,
  declaresNoVpcs,
  declaredVpcIds,
} from './shared.js';

export async function readCurrentState(
  this: Route53Provider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::Route53::HostedZone':
      return this.readHostedZone(physicalId, properties);
    case 'AWS::Route53::RecordSet':
      return this.readRecordSet(physicalId, properties);
    case 'AWS::Route53::RecordSetGroup':
      return this.readRecordSetGroup(physicalId, _logicalId, properties);
    default:
      return undefined;
  }
}

/**
 * A gone zone must throw on the QueryLoggingConfig read, or an unsettled removal skips its delete.
 * Out-of-band VPCs are dropped, else they read as removed.
 */
export async function readUnsettled(
  this: Route53Provider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>,
  recordedProperties?: Record<string, unknown>,
  desiredProperties?: Record<string, unknown>,
  attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::Route53::HostedZone') {
    return this.readCurrentState(physicalId, logicalId, resourceType, recordedProperties);
  }
  const live = await this.readHostedZone(
    physicalId,
    recordedProperties,
    names.has('QueryLoggingConfig')
  );
  if (live === undefined || live === RESOURCE_NOT_FOUND) return live;
  if (!names.has('VPCs') || !Array.isArray(live['VPCs'])) return live;
  const { VPCs: liveVpcs, ...rest } = live;
  if (declaresNoVpcs(desiredProperties?.['VPCs'])) return rest;
  const named = new Set<unknown>([
    ...declaredVpcIds(recordedProperties?.['VPCs']),
    ...declaredVpcIds(desiredProperties?.['VPCs']),
    ...[...(attemptedItems?.get('VPCs') ?? [])].filter(isUsableAttemptedName),
  ]);
  return {
    ...rest,
    VPCs: (liveVpcs as Array<Record<string, unknown>>).filter((vpc) => named.has(vpc['VPCId'])),
  };
}

export function getDriftUnorderedPaths(this: Route53Provider, resourceType: string): string[] {
  return resourceType === 'AWS::Route53::HostedZone' ? ['VPCs'] : [];
}

/**
 * CDK synthesizes TTL as a string but AWS returns a number; fold only plain decimal integers so
 * different values never compare equal.
 */

const DRIFT_RECORD_SET = 'AWS::Route53::RecordSet';
const DRIFT_RECORD_SET_GROUP = 'AWS::Route53::RecordSetGroup';

function integerOf(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalRecord(record: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const key of ['TTL', 'Weight'] as const) {
    const parsed = integerOf(record[key]);
    if (parsed === undefined) continue;
    out ??= { ...record };
    out[key] = parsed;
  }
  const geo = record['GeoProximityLocation'];
  if (isPlainRecord(geo)) {
    const bias = integerOf(geo['Bias']);
    if (bias !== undefined) {
      out ??= { ...record };
      out['GeoProximityLocation'] = { ...geo, Bias: bias };
    }
  }
  const alias = record['AliasTarget'];
  if (isPlainRecord(alias) && typeof alias['DNSName'] === 'string') {
    const name = normalizeRecordName(alias['DNSName']);
    if (name !== alias['DNSName']) {
      out ??= { ...record };
      out['AliasTarget'] = { ...alias, DNSName: name };
    }
  }
  return out ?? record;
}

export function canonicalizeDriftProperties(
  this: Route53Provider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType === DRIFT_RECORD_SET) return canonicalRecord(properties);
  if (resourceType !== DRIFT_RECORD_SET_GROUP) return properties;
  const records = properties['RecordSets'];
  if (!Array.isArray(records)) return properties;
  let changed = false;
  const folded = records.map((record: unknown) => {
    if (!isPlainRecord(record)) return record;
    const canonical = canonicalRecord(record);
    if (canonical !== record) changed = true;
    return canonical;
  });
  return changed ? { ...properties, RecordSets: folded } : properties;
}

export async function readHostedZone(
  this: Route53Provider,
  physicalId: string,
  properties?: Record<string, unknown>,
  throwOnFailedQueryLoggingRead = false
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let resp;
  try {
    resp = await this.getClient().send(new GetHostedZoneCommand({ Id: physicalId }));
  } catch (err) {
    if (err instanceof Error && err.name === 'NoSuchHostedZone') return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!resp.HostedZone) return undefined;

  const result: Record<string, unknown> = {};
  if (resp.HostedZone.Name !== undefined) result['Name'] = resp.HostedZone.Name;
  {
    const cfg: Record<string, unknown> = {
      Comment: resp.HostedZone.Config?.Comment ?? '',
    };
    if (resp.HostedZone.Config?.PrivateZone !== undefined) {
      cfg['PrivateZone'] = resp.HostedZone.Config.PrivateZone;
    }
    result['HostedZoneConfig'] = cfg;
  }
  // Route 53 returns `/delegationset/<id>` and accepts both forms: emit bare unless the
  // declaration spells this id with the prefix.
  if (resp.DelegationSet?.Id !== undefined) {
    const bare = resp.DelegationSet.Id.replace(/^\/delegationset\//, '');
    result['DelegationSetId'] =
      properties?.['DelegationSetId'] === `/delegationset/${bare}`
        ? `/delegationset/${bare}`
        : bare;
  }
  // Route 53 omits AcceleratedRecoveryStatus for never-toggled zones; a false placeholder would be
  // permanent drift.
  const acceleratedRecoveryStatus = resp.HostedZone.Features?.AcceleratedRecoveryStatus;
  if (acceleratedRecoveryStatus !== undefined) {
    result['HostedZoneFeatures'] = {
      EnableAcceleratedRecovery: ACCELERATED_RECOVERY_ON_STATUSES.has(acceleratedRecoveryStatus),
    };
  }

  // Private zones only: AWS rejects VPCs on public zones, and an empty [] there is false drift.
  if (resp.HostedZone.Config?.PrivateZone === true) {
    result['VPCs'] = (resp.VPCs ?? []).map((v) => {
      const out: Record<string, unknown> = {};
      if (v.VPCId !== undefined) out['VPCId'] = v.VPCId;
      if (v.VPCRegion !== undefined) out['VPCRegion'] = v.VPCRegion;
      return out;
    });
  }

  const idTail = physicalId.replace(/^\/hostedzone\//, '');
  try {
    const tagsResp = await this.getClient().send(
      new ListTagsForResourceCommand({ ResourceType: 'hostedzone', ResourceId: idTail })
    );
    const tags = normalizeAwsTagsToCfn(tagsResp.ResourceTagSet?.Tags);
    result['HostedZoneTags'] = tags;
  } catch (err) {
    if (!(err instanceof Error && err.name === 'NoSuchHostedZone')) throw err;
    this.logger.debug(
      `Route53 ListTagsForResource(${idTail}) failed: ${describeAwsFailure(err).detail}`
    );
  }

  // The {} placeholder lets drift see a console-side add. Only NoSuchHostedZone may take it; other
  // failures must throw, not read as "no config".
  try {
    const qlcResp = await this.getClient().send(
      new ListQueryLoggingConfigsCommand({ HostedZoneId: idTail })
    );
    const qlc = qlcResp.QueryLoggingConfigs?.[0];
    if (qlc?.CloudWatchLogsLogGroupArn) {
      result['QueryLoggingConfig'] = {
        CloudWatchLogsLogGroupArn: qlc.CloudWatchLogsLogGroupArn,
      };
    } else {
      result['QueryLoggingConfig'] = {};
    }
  } catch (err) {
    this.logger.debug(
      `Route53 ListQueryLoggingConfigs(${idTail}) failed: ${describeAwsFailure(err).detail}`
    );
    if (
      throwOnFailedQueryLoggingRead ||
      !(err instanceof Error && err.name === 'NoSuchHostedZone')
    ) {
      throw err;
    }
    result['QueryLoggingConfig'] = {};
  }

  return result;
}

export async function readRecordSet(
  this: Route53Provider,
  physicalId: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const identity = await this.resolveRecordSetIdentity(physicalId, properties);
  if (!identity) return undefined;
  // A zone resolved from HostedZoneName alone may be the other split-horizon twin, so a miss in it
  // proves nothing.
  const zoneIsCertain =
    identity.hostedZoneId === parseRecordSetCompositeId(physicalId)?.hostedZoneId ||
    (typeof properties?.['HostedZoneId'] === 'string' &&
      bareHostedZoneId(properties['HostedZoneId']) === bareHostedZoneId(identity.hostedZoneId));
  return this.readRecordSetAt(
    zoneIsCertain ? identity : { ...identity, zoneMayBeAmbiguous: true },
    properties
  );
}

/**
 * Other characters are stored octal-escaped, which the query does not reproduce, so a miss for
 * such a name proves nothing.
 */
const POSITIONABLE_RECORD_NAME = /^[a-z0-9_.*|-]+$/;

const ABSENCE_SCAN_MAX_PAGES = 10;

/**
 * Read the whole name+type run without StartRecordIdentifier (its ordering is undocumented); only
 * seeing the run end proves absence.
 */
async function recordProvablyAbsent(
  this: Route53Provider,
  hostedZoneId: string,
  name: string,
  type: string,
  setIdentifier: string | undefined
): Promise<boolean> {
  if (!POSITIONABLE_RECORD_NAME.test(name.toLowerCase())) return false;
  const queryName = canonicalizeQueryName(name);
  const wantedName = normalizeRecordName(name);
  let start: { name: string; type: string; identifier?: string } = {
    name: queryName,
    type,
  };
  for (let page = 0; page < ABSENCE_SCAN_MAX_PAGES; page++) {
    const resp = await this.getClient().send(
      new ListResourceRecordSetsCommand({
        HostedZoneId: hostedZoneId,
        StartRecordName: start.name,
        StartRecordType: start.type as RRType,
        ...(start.identifier !== undefined && { StartRecordIdentifier: start.identifier }),
        MaxItems: 100,
      })
    );
    for (const r of resp.ResourceRecordSets ?? []) {
      if (r.Name === undefined || normalizeRecordName(r.Name) !== wantedName || r.Type !== type) {
        return true;
      }
      if (r.SetIdentifier === setIdentifier) return false;
    }
    if (resp.IsTruncated !== true) return true;
    if (resp.NextRecordName === undefined || resp.NextRecordType === undefined) return false;
    start = {
      name: resp.NextRecordName,
      type: resp.NextRecordType,
      ...(resp.NextRecordIdentifier !== undefined && { identifier: resp.NextRecordIdentifier }),
    };
  }
  return false;
}

const HOSTED_ZONE_ID = /^(\/hostedzone\/)?Z[A-Z0-9]+$/;

/**
 * The id omits SetIdentifier and names no group records: any same name+type record counts as
 * present; a group is gone only with its zone.
 */
export async function readRecordAbsence(
  this: Route53Provider,
  physicalId: string,
  resourceType: string
): Promise<boolean | undefined> {
  const isNoSuchZone = (error: unknown): boolean => errorNamed(error, 'NoSuchHostedZone');
  if (resourceType === 'AWS::Route53::RecordSetGroup') {
    const parts = physicalId.split('|');
    const zone = parts[0] ?? '';
    if (parts.length !== 2 || !parts[1] || !HOSTED_ZONE_ID.test(zone)) return undefined;
    return readGlobalAbsence(async () => {
      await this.getClient().send(new GetHostedZoneCommand({ Id: zone }));
      return undefined;
    }, isNoSuchZone);
  }
  if (resourceType !== 'AWS::Route53::RecordSet') return undefined;
  const parsed = parseRecordSetCompositeId(physicalId);
  if (!parsed || !HOSTED_ZONE_ID.test(parsed.hostedZoneId) || !/^[A-Z]+$/.test(parsed.type)) {
    return undefined;
  }
  const { hostedZoneId, name, type } = parsed;
  if (!POSITIONABLE_RECORD_NAME.test(name.toLowerCase())) return undefined;
  return readGlobalAbsence(async () => {
    const resp = await this.getClient().send(
      new ListResourceRecordSetsCommand({
        HostedZoneId: hostedZoneId,
        StartRecordName: canonicalizeQueryName(name),
        StartRecordType: type as RRType,
        MaxItems: 1,
      })
    );
    const first = resp.ResourceRecordSets?.[0];
    if (first === undefined) return resp.IsTruncated === true ? undefined : true;
    const same =
      first.Name !== undefined &&
      normalizeRecordName(first.Name) === normalizeRecordName(name) &&
      first.Type === type;
    return !same;
  }, isNoSuchZone);
}

export async function readRecordSetAt(
  this: Route53Provider,
  identity: { hostedZoneId: string; name: string; type: string; zoneMayBeAmbiguous?: true },
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const { hostedZoneId, name, type } = identity;
  // Records sharing name+type differ only by SetIdentifier, so match it when usable; else `drift
  // --revert` can hand a sibling to update().
  const recordedSetIdentifier = properties?.['SetIdentifier'];
  const matchSetIdentifier =
    properties !== undefined &&
    (recordedSetIdentifier === undefined ||
      (typeof recordedSetIdentifier === 'string' && !recordedSetIdentifier.includes('{{resolve:')));
  const setIdentifier =
    typeof recordedSetIdentifier === 'string' ? recordedSetIdentifier : undefined;

  let resp;
  try {
    resp = await this.getClient().send(
      new ListResourceRecordSetsCommand({
        HostedZoneId: hostedZoneId,
        // Encode the start key: AWS orders on the stored (escaped) name, so a raw `*` can page
        // past the record.
        StartRecordName: canonicalizeQueryName(name),
        StartRecordType: type as RRType,
        ...(matchSetIdentifier &&
          setIdentifier !== undefined && { StartRecordIdentifier: setIdentifier }),
        // More than 1 because a name can carry escapes the helper does not encode.
        MaxItems: 5,
      })
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'NoSuchHostedZone') return RESOURCE_NOT_FOUND;
    throw err;
  }

  const wantedName = normalizeRecordName(name);
  const recordSet = resp.ResourceRecordSets?.find(
    (r) =>
      r.Name !== undefined &&
      normalizeRecordName(r.Name) === wantedName &&
      r.Type === type &&
      (!matchSetIdentifier || r.SetIdentifier === setIdentifier)
  );
  // A miss in this bounded window is not proof of deletion: answer unknown unless a full scan of
  // the name+type run proves absence.
  if (!recordSet) {
    return matchSetIdentifier &&
      identity.zoneMayBeAmbiguous !== true &&
      (await recordProvablyAbsent.call(this, hostedZoneId, name, type, setIdentifier))
      ? RESOURCE_NOT_FOUND
      : undefined;
  }

  const result: Record<string, unknown> = {
    HostedZoneId: hostedZoneId,
    Name: name,
    Type: type,
  };
  // AWS rejects TTL/ResourceRecords beside AliasTarget, so alias records must not carry them, even
  // empty.
  if (!recordSet.AliasTarget) {
    if (recordSet.TTL !== undefined) result['TTL'] = recordSet.TTL;
    result['ResourceRecords'] = (recordSet.ResourceRecords ?? [])
      .map((r) => r.Value)
      .filter((v): v is string => typeof v === 'string');
  }
  if (recordSet.AliasTarget) {
    const at: Record<string, unknown> = {};
    if (recordSet.AliasTarget.HostedZoneId !== undefined) {
      at['HostedZoneId'] = recordSet.AliasTarget.HostedZoneId;
    }
    if (recordSet.AliasTarget.DNSName !== undefined) {
      at['DNSName'] = recordSet.AliasTarget.DNSName;
    }
    if (recordSet.AliasTarget.EvaluateTargetHealth !== undefined) {
      at['EvaluateTargetHealth'] = recordSet.AliasTarget.EvaluateTargetHealth;
    }
    result['AliasTarget'] = at;
  }
  if (recordSet.SetIdentifier !== undefined) result['SetIdentifier'] = recordSet.SetIdentifier;
  if (recordSet.Weight !== undefined) result['Weight'] = recordSet.Weight;
  if (recordSet.Region !== undefined) result['Region'] = recordSet.Region;
  if (recordSet.Failover !== undefined) result['Failover'] = recordSet.Failover;
  if (recordSet.MultiValueAnswer !== undefined) {
    result['MultiValueAnswer'] = recordSet.MultiValueAnswer;
  }
  if (recordSet.HealthCheckId !== undefined) result['HealthCheckId'] = recordSet.HealthCheckId;
  if (recordSet.GeoLocation) {
    const geo: Record<string, unknown> = {};
    if (recordSet.GeoLocation.ContinentCode !== undefined) {
      geo['ContinentCode'] = recordSet.GeoLocation.ContinentCode;
    }
    if (recordSet.GeoLocation.CountryCode !== undefined) {
      geo['CountryCode'] = recordSet.GeoLocation.CountryCode;
    }
    if (recordSet.GeoLocation.SubdivisionCode !== undefined) {
      geo['SubdivisionCode'] = recordSet.GeoLocation.SubdivisionCode;
    }
    result['GeoLocation'] = geo;
  }
  if (recordSet.GeoProximityLocation) {
    const gpl: Record<string, unknown> = {};
    if (recordSet.GeoProximityLocation.AWSRegion !== undefined) {
      gpl['AWSRegion'] = recordSet.GeoProximityLocation.AWSRegion;
    }
    if (recordSet.GeoProximityLocation.LocalZoneGroup !== undefined) {
      gpl['LocalZoneGroup'] = recordSet.GeoProximityLocation.LocalZoneGroup;
    }
    if (recordSet.GeoProximityLocation.Coordinates) {
      const coords: Record<string, unknown> = {};
      if (recordSet.GeoProximityLocation.Coordinates.Latitude !== undefined) {
        coords['Latitude'] = recordSet.GeoProximityLocation.Coordinates.Latitude;
      }
      if (recordSet.GeoProximityLocation.Coordinates.Longitude !== undefined) {
        coords['Longitude'] = recordSet.GeoProximityLocation.Coordinates.Longitude;
      }
      gpl['Coordinates'] = coords;
    }
    if (recordSet.GeoProximityLocation.Bias !== undefined) {
      gpl['Bias'] = recordSet.GeoProximityLocation.Bias;
    }
    result['GeoProximityLocation'] = gpl;
  }
  if (recordSet.CidrRoutingConfig) {
    const crc: Record<string, unknown> = {};
    if (recordSet.CidrRoutingConfig.CollectionId !== undefined) {
      crc['CollectionId'] = recordSet.CidrRoutingConfig.CollectionId;
    }
    if (recordSet.CidrRoutingConfig.LocationName !== undefined) {
      crc['LocationName'] = recordSet.CidrRoutingConfig.LocationName;
    }
    result['CidrRoutingConfig'] = crc;
  }
  if (recordSet.AZAffinity) {
    const aza: Record<string, unknown> = {};
    if (recordSet.AZAffinity.LocationType !== undefined) {
      aza['LocationType'] = recordSet.AZAffinity.LocationType;
    }
    if (recordSet.AZAffinity.LocationId !== undefined) {
      aza['LocationId'] = recordSet.AZAffinity.LocationId;
    }
    result['AZAffinity'] = aza;
  }
  return result;
}
