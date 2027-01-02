import { isDeepStrictEqual } from 'node:util';
import { isIntrinsicShaped } from '../../provisioning/create-only-properties.js';
import {
  isMaskLeaf,
  mentionsDynamicReference,
  mentionsMask,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { sameLambdaFunctionAddress } from '../../utils/lambda-function-name.js';
import { coerceCfnBoolean } from '../../provisioning/config-shape.js';
import type { ReplacementSiblings } from './types.js';

export function vpcInstanceTenancyChangeReplaces(oldValue: unknown, newValue: unknown): boolean {
  const tenancyOf = (v: unknown): string => (v == null ? 'default' : String(v));
  return tenancyOf(newValue) !== 'default' && tenancyOf(newValue) !== tenancyOf(oldValue);
}

export function instanceSecurityGroupIdsChangeReplaces(
  oldValue: unknown,
  newValue: unknown,
  siblings?: ReplacementSiblings
): boolean {
  if (siblings === undefined) return false;
  // A reorder of the same groups is no change (EC2Provider agrees); replacing would destroy the
  // instance for nothing.
  if (Array.isArray(oldValue) && Array.isArray(newValue)) {
    const before = new Set(oldValue.map(String));
    const after = new Set(newValue.map(String));
    if (before.size === after.size && [...before].every((g) => after.has(g))) return false;
  }
  return siblings.newProperties['SubnetId'] == null;
}

/**
 * A value missing from the record must not replace: older records could drop a declared Tenancy;
 * EC2Provider checks live.
 */
export function instanceTenancyChangeReplaces(oldValue: unknown, newValue: unknown): boolean {
  if (oldValue == null) return false;
  if (newValue == null) return true;
  const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));
  const before = text(oldValue);
  const after = text(newValue);
  if (before === after) return false;
  return before === 'default' || after === 'default';
}

export function instancePrivateDnsNameOptionsChangeReplaces(
  oldValue: unknown,
  newValue: unknown
): boolean {
  return oldValue != null && newValue == null;
}

export function instanceBlockDeviceMappingsChangeReplaces(
  oldValue: unknown,
  newValue: unknown
): boolean {
  return !blockDeviceMappingsDifferOnlyInDeleteOnTermination(oldValue, newValue);
}

export function blockDeviceMappingsDifferOnlyInDeleteOnTermination(
  oldValue: unknown,
  newValue: unknown
): boolean {
  if (!Array.isArray(oldValue) || !Array.isArray(newValue)) return false;
  if (oldValue.length !== newValue.length) return false;
  const strip = (m: unknown): unknown => {
    if (m === null || typeof m !== 'object' || Array.isArray(m)) return m;
    const out: Record<string, unknown> = { ...(m as Record<string, unknown>) };
    const ebs = out['Ebs'];
    if (ebs !== null && typeof ebs === 'object' && !Array.isArray(ebs)) {
      const rest: Record<string, unknown> = { ...(ebs as Record<string, unknown>) };
      delete rest['DeleteOnTermination'];
      out['Ebs'] = rest;
    }
    return out;
  };
  return oldValue.every((m, i) =>
    isDeepStrictEqual(scalarsAsStrings(strip(m)), scalarsAsStrings(strip(newValue[i])))
  );
}

export function scalarsAsStrings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scalarsAsStrings);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, scalarsAsStrings(v)])
    );
  }
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;
}

/**
 * Both presence toggles replace: AWS rejects adding DurableConfig, and an omitted one is silently
 * kept on update.
 */
export function durableConfigPresenceToggled(oldValue: unknown, newValue: unknown): boolean {
  return (oldValue == null) !== (newValue == null);
}

/**
 * Adding is refused by UpdateAgentRuntime and omitting silently keeps the template ARN; '' is the
 * unset readback.
 */
export function workloadIdentityTemplatePresenceToggled(
  oldValue: unknown,
  newValue: unknown
): boolean {
  const absent = (v: unknown): boolean => v == null || v === '';
  return absent(oldValue) !== absent(newValue);
}

/**
 * A query makes the group dynamic, and AWS converts neither kind into the other; a new query
 * updates in place.
 */
export function thingGroupKindChanged(oldQuery: unknown, newQuery: unknown): boolean {
  return (oldQuery == null) !== (newQuery == null);
}

/**
 * Re-spelling one function (name/ARN) must not replace: the old half's delete would remove the new
 * config. Both undefined = probe.
 */
export function eventInvokeConfigFunctionChanged(oldValue: unknown, newValue: unknown): boolean {
  if (oldValue === undefined && newValue === undefined) return true;
  if (typeof oldValue === 'string' && typeof newValue === 'string') {
    return !sameLambdaFunctionAddress(oldValue, newValue);
  }
  return JSON.stringify(oldValue) !== JSON.stringify(newValue);
}

export function attributeTypeChangedForSharedAttribute(
  oldValue: unknown,
  newValue: unknown
): boolean {
  const toTypeMap = (value: unknown): Map<string, string> => {
    const map = new Map<string, string>();
    if (Array.isArray(value)) {
      for (const def of value) {
        if (def && typeof def === 'object') {
          const name = (def as Record<string, unknown>)['AttributeName'];
          const type = (def as Record<string, unknown>)['AttributeType'];
          if (typeof name === 'string' && typeof type === 'string') {
            map.set(name, type);
          }
        }
      }
    }
    return map;
  };

  const oldTypes = toTypeMap(oldValue);
  const newTypes = toTypeMap(newValue);
  for (const [name, oldType] of oldTypes) {
    const newType = newTypes.get(name);
    if (newType !== undefined && newType !== oldType) {
      return true;
    }
  }
  return false;
}

export function dynamoDbLocalSecondaryIndexesRemoved(
  oldValue: unknown,
  newValue: unknown
): boolean {
  const declares = (value: unknown): boolean => Array.isArray(value) && value.length > 0;
  return (
    declares(oldValue) &&
    (newValue === undefined ||
      newValue === null ||
      (Array.isArray(newValue) && newValue.length === 0))
  );
}

export function logGroupClassChanged(oldValue: unknown, newValue: unknown): boolean {
  const effective = (value: unknown): unknown =>
    value === undefined || value === null || value === '' ? 'STANDARD' : value;
  return JSON.stringify(effective(oldValue)) !== JSON.stringify(effective(newValue));
}

/**
 * A name AWS cannot clear in place: removing or emptying it replaces, a rename does not. An
 * unresolved reference counts as a name, and the deploy judges the resolved value again. A recorded
 * mask may hide an empty name, so it proves nothing to clear.
 */
export function nameCleared(oldValue: unknown, newValue: unknown): boolean {
  const unnamed = (value: unknown): boolean => value == null || value === '';
  return !unnamed(oldValue) && !isMaskLeaf(oldValue) && unnamed(newValue);
}

export function budgetNameChanged(oldValue: unknown, newValue: unknown): boolean {
  const nameOf = (value: unknown): string | undefined => {
    if (value === null || typeof value !== 'object') return undefined;
    const name = (value as Record<string, unknown>)['BudgetName'];
    // The provider generates a name for an empty one.
    return typeof name === 'string' && name !== '' ? name : undefined;
  };
  const oldName = nameOf(oldValue);
  const newName = nameOf(newValue);
  if (oldName === undefined && newName === undefined) return false;
  return oldName !== newName;
}

export function iamRolePathChanged(oldValue: unknown, newValue: unknown): boolean {
  const effective = (value: unknown): unknown =>
    value === undefined || value === null || value === '' ? '/' : value;
  const oldPath = effective(oldValue);
  const newPath = effective(newValue);
  if (typeof oldPath === 'string' && typeof newPath === 'string') return oldPath !== newPath;
  return !isDeepStrictEqual(oldPath, newPath);
}

/**
 * The recorded id is `<database>|<table>`, after `<catalog>|` on the Cloud Control route. Without
 * the recorded database in front (an import may name another), only the last part is known.
 */
function glueTableIsNamed(name: string, siblings: ReplacementSiblings | undefined): boolean {
  const id = siblings?.physicalId?.toLowerCase() ?? '';
  const database = siblings?.oldProperties['DatabaseName'];
  if (typeof database === 'string') {
    // Lower-casing can change the length (`İ`), so measure the folded prefix.
    const prefix = `${database.toLowerCase()}|`;
    if (id.startsWith(prefix)) return id.slice(prefix.length) === name;
  }
  return id.endsWith(`|${name}`);
}

/**
 * Glue lowercases table names. CloudFormation also replaces the table when the name is added or
 * removed. Any doubt must answer false: a wrong true plans a DELETE of a table nobody renamed.
 */
export function glueTableNameChanged(
  oldValue: unknown,
  newValue: unknown,
  siblings?: ReplacementSiblings
): boolean {
  // `null`: no name declared. `undefined`: cannot tell.
  const nameOf = (value: unknown, topLevel: unknown): string | null | undefined => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    // The whole block stays an intrinsic when any part of it cannot resolve yet.
    if (isIntrinsicShaped(value)) return undefined;
    // CloudFormation generates a name for an empty one too.
    const name = [(value as Record<string, unknown>)['Name'], topLevel].find(
      (n) => n !== undefined && n !== null && n !== ''
    );
    if (name === undefined) return null;
    return typeof name === 'string' ? name.toLowerCase() : undefined;
  };
  const oldName = nameOf(oldValue, siblings?.oldProperties['Name']);
  const newName = nameOf(newValue, siblings?.newProperties['Name']);
  if (oldName === undefined || newName === undefined) return false;
  if (oldName === null && newName !== null) {
    // A hidden name may be the current one. The provider refuses a real rename before any write.
    if (mentionsMask(newName) || mentionsDynamicReference(newName)) return false;
    return !glueTableIsNamed(newName, siblings);
  }
  // A removed name that cdkd would generate again: the table already has it.
  if (newName === null && oldName !== null) return siblings?.generatedName?.() !== oldName;
  return oldName !== newName;
}

export function natZoneAddressesAddedToAutomaticGateway(
  oldValue: unknown,
  newValue: unknown
): boolean {
  const declares = (value: unknown): boolean =>
    value != null && !(Array.isArray(value) && value.length === 0);
  return !declares(oldValue) && declares(newValue);
}

export function ecsServiceLaunchTypeSetOrChanged(oldValue: unknown, newValue: unknown): boolean {
  return newValue != null && !isDeepStrictEqual(oldValue, newValue);
}

const EMR_INSTANCES_IN_PLACE_MEMBERS = [
  'TerminationProtected',
  'UnhealthyNodeReplacement',
] as const;
const EMR_GROUP_IN_PLACE_MEMBERS = ['InstanceCount', 'AutoScalingPolicy'] as const;
const EMR_FLEET_IN_PLACE_MEMBERS = ['TargetOnDemandCapacity', 'TargetSpotCapacity'] as const;

function withoutKeys(value: unknown, keys: readonly string[]): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const key of keys) delete copy[key];
  return copy;
}

/** Task groups/fleets are compared in list order; a reorder classifies as replacement (unmeasured). */
function emrInstancesReplacingPart(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const instances = withoutKeys(value, EMR_INSTANCES_IN_PLACE_MEMBERS) as Record<string, unknown>;
  // CloudFormation reads an omitted member as true, so only a move to or from false replaces.
  const keepAlive = instances['KeepJobFlowAliveWhenNoSteps'];
  if (keepAlive == null || coerceCfnBoolean(keepAlive) === true) {
    delete instances['KeepJobFlowAliveWhenNoSteps'];
  }
  const strip = (key: string, keys: readonly string[]): void => {
    if (!(key in instances)) return;
    const member = instances[key];
    instances[key] = Array.isArray(member)
      ? member.map((entry) => withoutKeys(entry, keys))
      : withoutKeys(member, keys);
  };
  strip('CoreInstanceGroup', EMR_GROUP_IN_PLACE_MEMBERS);
  strip('TaskInstanceGroups', EMR_GROUP_IN_PLACE_MEMBERS);
  strip('CoreInstanceFleet', EMR_FLEET_IN_PLACE_MEMBERS);
  strip('TaskInstanceFleets', EMR_FLEET_IN_PLACE_MEMBERS);
  return instances;
}

/**
 * A side that is not a string list must answer false: a wrong true deletes a stateful cluster that
 * is not moving.
 */
export function elastiCachePreferredAvailabilityZonesMovedToDisjoint(
  oldValue: unknown,
  newValue: unknown
): boolean {
  if (!Array.isArray(oldValue) || !Array.isArray(newValue)) return false;
  if (oldValue.length === 0 || newValue.length === 0) return false;
  if (![...oldValue, ...newValue].every((z) => typeof z === 'string')) return false;
  return !newValue.some((z) => oldValue.includes(z));
}

function elastiCacheLeftSingleAzWithoutZones(siblings: ReplacementSiblings | undefined): boolean {
  if (siblings === undefined) return false;
  const { oldProperties: prev, newProperties: next } = siblings;
  return (
    prev['Engine'] === 'memcached' &&
    next['Engine'] === 'memcached' &&
    prev['PreferredAvailabilityZone'] == null &&
    next['PreferredAvailabilityZone'] == null &&
    next['PreferredAvailabilityZones'] == null &&
    (next['AZMode'] == null || next['AZMode'] === 'single-az')
  );
}

function elastiCacheMovedSingleToCrossAz(siblings: ReplacementSiblings | undefined): boolean {
  if (siblings === undefined) return false;
  const { oldProperties: prev, newProperties: next } = siblings;
  const zones = next['PreferredAvailabilityZones'];
  return (
    prev['Engine'] === 'memcached' &&
    next['Engine'] === 'memcached' &&
    prev['AZMode'] === 'single-az' &&
    next['AZMode'] === 'cross-az' &&
    prev['PreferredAvailabilityZone'] == null &&
    next['PreferredAvailabilityZone'] == null &&
    prev['PreferredAvailabilityZones'] == null &&
    Array.isArray(zones) &&
    zones.every((z) => typeof z === 'string') &&
    new Set(zones).size >= 2 &&
    isDeepStrictEqual(prev['NumCacheNodes'], next['NumCacheNodes']) &&
    zones.length === Number(next['NumCacheNodes'])
  );
}

export function elastiCacheAzModeRemovedFromSingleAz(
  oldValue: unknown,
  newValue: unknown,
  siblings?: ReplacementSiblings
): boolean {
  return (
    oldValue === 'single-az' && newValue == null && elastiCacheLeftSingleAzWithoutZones(siblings)
  );
}

export function elastiCachePreferredAvailabilityZonesRemovedFromSingleAz(
  oldValue: unknown,
  newValue: unknown,
  siblings?: ReplacementSiblings
): boolean {
  return (
    Array.isArray(oldValue) &&
    oldValue.length > 0 &&
    newValue == null &&
    siblings?.oldProperties['AZMode'] === 'single-az' &&
    elastiCacheLeftSingleAzWithoutZones(siblings)
  );
}

export function elastiCachePreferredAvailabilityZonesReplaced(
  oldValue: unknown,
  newValue: unknown,
  siblings?: ReplacementSiblings
): boolean {
  return (
    elastiCachePreferredAvailabilityZonesMovedToDisjoint(oldValue, newValue) ||
    elastiCachePreferredAvailabilityZonesRemovedFromSingleAz(oldValue, newValue, siblings) ||
    (oldValue == null && newValue != null && elastiCacheMovedSingleToCrossAz(siblings))
  );
}

/** Both undefined is the promoted-dependent probe (a referenced resource is replaced): answer true. */
export function emrClusterInstancesReplaced(oldValue: unknown, newValue: unknown): boolean {
  if (oldValue === undefined && newValue === undefined) return true;
  return !isDeepStrictEqual(
    emrInstancesReplacingPart(oldValue),
    emrInstancesReplacingPart(newValue)
  );
}

/**
 * Mirrors CloudFormation's RDS handler case rules; unlike it, an absent Engine never replaces
 * (that would destroy the database).
 */
const AURORA = 'aurora';
const AURORA_MYSQL = 'aurora-mysql';
const DEPRECATED_ORACLE_SE_ENGINES: ReadonlySet<string> = new Set(['oracle-se', 'oracle-se1']);
const ORACLE_SE2 = 'oracle-se2';
const ORACLE_CDB_CONVERSIONS: ReadonlyMap<string, string> = new Map([
  ['oracle-ee', 'oracle-ee-cdb'],
  ['oracle-se2', 'oracle-se2-cdb'],
]);
const ORACLE_CDB_ENGINES: ReadonlySet<string> = new Set(ORACLE_CDB_CONVERSIONS.values());

function enginePair(oldValue: unknown, newValue: unknown): [string, string] | undefined {
  return typeof oldValue === 'string' && typeof newValue === 'string'
    ? [oldValue, newValue]
    : undefined;
}

export function dbClusterEngineChangeReplaces(oldValue: unknown, newValue: unknown): boolean {
  const pair = enginePair(oldValue, newValue);
  if (pair === undefined) return false;
  const [before, after] = pair;
  return !(before === after || (before === AURORA && after === AURORA_MYSQL));
}

export function dbInstanceEngineChangeIsInPlace(oldValue: unknown, newValue: unknown): boolean {
  const pair = enginePair(oldValue, newValue);
  if (pair === undefined) return false;
  const [before, after] = pair;
  const from = before.toLowerCase();
  const to = after.toLowerCase();
  return (
    before === after ||
    (before === AURORA && after === AURORA_MYSQL) ||
    (DEPRECATED_ORACLE_SE_ENGINES.has(from) && to === ORACLE_SE2) ||
    ORACLE_CDB_CONVERSIONS.get(from) === to ||
    (from === to && ORACLE_CDB_ENGINES.has(to))
  );
}

export function dbInstanceEngineChangeReplaces(oldValue: unknown, newValue: unknown): boolean {
  if (enginePair(oldValue, newValue) === undefined) return false;
  return !dbInstanceEngineChangeIsInPlace(oldValue, newValue);
}

export function recordSetGroupRecordZoneChanged(
  oldValue: unknown,
  newValue: unknown,
  siblings?: ReplacementSiblings
): boolean {
  const groupZone = (props: Readonly<Record<string, unknown>> | undefined): boolean =>
    props?.['HostedZoneId'] !== undefined || props?.['HostedZoneName'] !== undefined;
  if (groupZone(siblings?.oldProperties) || groupZone(siblings?.newProperties)) return false;
  const recordZone = (value: unknown): Record<string, unknown> | undefined => {
    if (!Array.isArray(value)) return undefined;
    for (const record of value) {
      if (record === null || typeof record !== 'object' || Array.isArray(record)) continue;
      const r = record as Record<string, unknown>;
      if (r['HostedZoneId'] !== undefined || r['HostedZoneName'] !== undefined) return r;
    }
    return undefined;
  };
  const before = recordZone(oldValue);
  const after = recordZone(newValue);
  if (before === undefined || after === undefined) return false;
  return route53ZoneReferenceChanged(undefined, undefined, {
    oldProperties: before,
    newProperties: after,
  });
}

export function route53ZoneReferenceChanged(
  _oldValue: unknown,
  _newValue: unknown,
  siblings?: ReplacementSiblings
): boolean {
  if (!siblings) return true;
  const read = (props: Readonly<Record<string, unknown>>) => {
    const id = props['HostedZoneId'];
    const name = props['HostedZoneName'];
    return {
      id: typeof id === 'string' ? id.replace(/^\/hostedzone\//, '') : id,
      // A respelled zone (trailing dot, case) is not a move: it must update in place rather than
      // collide.
      name: typeof name === 'string' ? name.replace(/\.$/, '').toLowerCase() : name,
    };
  };
  const before = read(siblings.oldProperties);
  const after = read(siblings.newProperties);
  const readable = (v: unknown) => v === undefined || typeof v === 'string';
  if (![before.id, before.name, after.id, after.name].every(readable)) return true;
  if (before.id !== undefined && after.id !== undefined) return before.id !== after.id;
  if (before.id === undefined && after.id === undefined) return before.name !== after.name;
  return false;
}

export function ssmDocumentChangeReplaces(
  _oldValue: unknown,
  _newValue: unknown,
  siblings?: ReplacementSiblings
): boolean {
  return siblings?.newProperties['UpdateMethod'] !== 'NewVersion';
}

export function thingTypeReplacingMemberChanged(oldValue: unknown, newValue: unknown): boolean {
  const intrinsic = (value: unknown): boolean =>
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).some((key) => key === 'Ref' || key.startsWith('Fn::'));
  if (intrinsic(oldValue) || intrinsic(newValue)) return !isDeepStrictEqual(oldValue, newValue);
  const member = (value: unknown, key: string): unknown =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)[key]
      : undefined;
  // IoT stores SearchableAttributes as an unordered set, so a reorder must not replace.
  const asMultiset = (value: unknown): unknown =>
    Array.isArray(value) ? value.map((element) => JSON.stringify(element)).sort() : value;
  return (
    !isDeepStrictEqual(
      member(oldValue, 'ThingTypeDescription'),
      member(newValue, 'ThingTypeDescription')
    ) ||
    !isDeepStrictEqual(
      asMultiset(member(oldValue, 'SearchableAttributes')),
      asMultiset(member(newValue, 'SearchableAttributes'))
    )
  );
}

export function networkFirewallVpcEndpointVpcChanged(
  oldValue: unknown,
  newValue: unknown
): boolean {
  const intrinsic = (value: unknown): boolean =>
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).some((key) => key === 'Ref' || key.startsWith('Fn::'));
  if (intrinsic(oldValue) || intrinsic(newValue)) return !isDeepStrictEqual(oldValue, newValue);
  const vpcId = (value: unknown): unknown =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)['VpcId']
      : undefined;
  return !isDeepStrictEqual(vpcId(oldValue), vpcId(newValue));
}
