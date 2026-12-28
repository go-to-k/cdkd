import { isDeepStrictEqual } from 'node:util';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import type { ReadCurrentStateContext } from '../types/resource.js';
import { hasOwnKey, ownValue } from '../utils/own-keys.js';
import { coerceCfnBoolean } from './config-shape.js';
import { isMajorEngineChange } from './providers/db-transition.js';

type Bag = Record<string, unknown>;

const CLUSTER_OF: Readonly<Record<string, string>> = {
  'AWS::RDS::DBInstance': 'AWS::RDS::DBCluster',
  'AWS::Neptune::DBInstance': 'AWS::Neptune::DBCluster',
  'AWS::DocDB::DBInstance': 'AWS::DocDB::DBCluster',
};

/** Member key to cluster key: AWS copies the cluster's value to every member. */
const COPIED_FROM_CLUSTER: Readonly<Record<string, string>> = {
  VPCSecurityGroups: 'VpcSecurityGroupIds',
  Port: 'Port',
  BackupRetentionPeriod: 'BackupRetentionPeriod',
  PreferredBackupWindow: 'PreferredBackupWindow',
  StorageType: 'StorageType',
  NetworkType: 'NetworkType',
  EnableIAMDatabaseAuthentication: 'EnableIAMDatabaseAuthentication',
  EnablePerformanceInsights: 'PerformanceInsightsEnabled',
  PerformanceInsightsKMSKeyId: 'PerformanceInsightsKmsKeyId',
  PerformanceInsightsRetentionPeriod: 'PerformanceInsightsRetentionPeriod',
  DatabaseInsightsMode: 'DatabaseInsightsMode',
};

/** An instance can also be set on its own, so only what the cluster's template declares counts. */
const INSTANCE_SETTABLE: ReadonlySet<string> = new Set([
  'EnablePerformanceInsights',
  'PerformanceInsightsKMSKeyId',
  'PerformanceInsightsRetentionPeriod',
  'DatabaseInsightsMode',
]);

/** Left out of a read once Performance Insights is off. */
const FEATURE_MEMBERS: readonly string[] = [
  'PerformanceInsightsKMSKeyId',
  'PerformanceInsightsRetentionPeriod',
];

/** Such as `default.neptune1.4` and `default:aurora-mysql-8-0`; only AWS can use the prefix. */
const DEFAULT_GROUP = /^(default([.:]).*?)(\d+(?:[.-]\d+)*)$/;

/**
 * A DB instance's recorded baseline as the last update of its cluster left it: that update moves
 * values of the instance, whose own record the deploy does not touch.
 */
export function withClusterDecidedValues(
  resourceType: string,
  properties: Bag | undefined,
  baseline: Bag,
  aws: Bag,
  siblings: ReadCurrentStateContext['siblings']
): Bag {
  const clusterType = hasOwnKey(CLUSTER_OF, resourceType) ? CLUSTER_OF[resourceType] : undefined;
  // The live membership: a restore ignores a declared `DBClusterIdentifier`.
  const clusterId = ownValue(aws, 'DBClusterIdentifier');
  if (clusterType === undefined || typeof clusterId !== 'string' || clusterId === '') {
    return baseline;
  }
  const cluster = Object.values(siblings ?? {}).find(
    ({ resourceType: type, physicalId }) =>
      type === clusterType &&
      typeof physicalId === 'string' &&
      physicalId.toLowerCase() === clusterId.toLowerCase()
  );
  if (cluster === undefined) return baseline;
  const observed = cluster.observedProperties;
  const held = observed ?? cluster.properties;
  // A value AWS still holds as recorded stays: the record can be newer than the cluster's.
  const undeclared = (key: string): boolean => {
    const value = ownValue(properties ?? {}, key);
    return (
      hasOwnKey(baseline, key) &&
      (value == null || value === '') &&
      !isDeepStrictEqual(baseline[key], ownValue(aws, key))
    );
  };

  const out = { ...baseline };
  const version = textOf(ownValue(held, 'EngineVersion'));
  if (version !== '' && !isUnresolved(version)) {
    const engine = ownValue(held, 'Engine');
    const before = ownValue(baseline, 'EngineVersion');
    // A template may name only the start of a version.
    const now =
      [before, ownValue(aws, 'EngineVersion')]
        .map(textOf)
        .find((full) => full.startsWith(`${version}.`)) ?? version;
    if (undeclared('EngineVersion')) out['EngineVersion'] = now;
    for (const key of ['DBParameterGroupName', 'OptionGroupName']) {
      if (!undeclared(key)) continue;
      const moved = movedDefaultGroup(textOf(ownValue(baseline, key)), now);
      const named =
        key === 'DBParameterGroupName' &&
        (moved !== undefined || isMajorEngineChange(before, now, engine))
          ? textOf(ownValue(cluster.properties, 'DBInstanceParameterGroupName'))
          : '';
      if (isUnresolved(named)) continue;
      // RDS stores the name in lower case.
      const next = named !== '' ? named.toLowerCase() : moved;
      if (next !== undefined) out[key] = next;
    }
  }
  for (const [key, clusterKey] of Object.entries(COPIED_FROM_CLUSTER)) {
    if (!undeclared(key)) continue;
    const live = ownValue(aws, key);
    const settable = INSTANCE_SETTABLE.has(key);
    const own = ownValue(settable ? cluster.properties : held, clusterKey);
    if (live === undefined) {
      const enabled = ownValue(cluster.properties, 'PerformanceInsightsEnabled');
      if (FEATURE_MEMBERS.includes(key) && coerceCfnBoolean(enabled) === false) delete out[key];
    } else if (isCopy(own, live)) {
      out[key] = live;
    } else if (observed !== undefined && own !== undefined && !settable && !isUnresolved(own)) {
      out[key] = own;
    }
  }
  return isDeepStrictEqual(out, baseline) ? baseline : out;
}

/** The new engine version's default group, or undefined when `group` already is of that version. */
function movedDefaultGroup(group: string, version: string): string | undefined {
  const [, prefix, separator, family] = DEFAULT_GROUP.exec(group) ?? [];
  if (prefix === undefined || family === undefined) return undefined;
  const [major = '', minor = '0'] = version.split('.');
  // PostgreSQL families have one part, and so has Neptune's before 1.2.
  const onePart =
    prefix.includes('postgres') || (prefix.includes('neptune') && major === '1' && +minor < 2);
  const next = onePart ? major : `${major}${separator === ':' ? '-' : '.'}${minor}`;
  return next === family ? undefined : `${prefix}${next}`;
}

/** Never a value to expect or to send. */
function isUnresolved(value: unknown): boolean {
  return valueMentionsDynamicReference(value) || mentionsMask(value);
}

function isCopy(own: unknown, live: unknown): boolean {
  if (Array.isArray(own) && Array.isArray(live)) {
    return isDeepStrictEqual(new Set(own as unknown[]), new Set(live as unknown[]));
  }
  const text = textOf(own);
  return text !== '' && text.toLowerCase() === textOf(live).toLowerCase();
}

function textOf(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : '';
}
