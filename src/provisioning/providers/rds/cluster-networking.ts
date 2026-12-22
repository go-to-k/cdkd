import type { DBCluster } from '@aws-sdk/client-rds';
import type { UpdateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { instanceValueChanged } from './instance-members.js';

/**
 * RDS refuses a cluster with both VPC networking and an internet access gateway on, so a mode
 * change flips the pair.
 */
export const CLUSTER_NETWORKING_KEYS = [
  'EnableVPCNetworking',
  'EnableInternetAccessGateway',
] as const;

type NetworkingKey = (typeof CLUSTER_NETWORKING_KEYS)[number];
export type ClusterNetworkingMembers = Partial<Record<NetworkingKey, boolean>>;

export function networkingFlag(value: unknown): boolean | undefined | 'malformed' {
  if (value == null) return undefined;
  return coerceCfnBoolean(value) ?? 'malformed';
}

export const usableNetworkingFlag = (value: unknown): boolean =>
  typeof networkingFlag(value) === 'boolean';

/** Never split the flag pair: if either declared flag is malformed, send neither. */
export function clusterNetworkingCreateMembers(
  properties: Record<string, unknown>
): ClusterNetworkingMembers {
  const members: ClusterNetworkingMembers = {};
  for (const key of CLUSTER_NETWORKING_KEYS) {
    const flag = networkingFlag(properties[key]);
    if (flag === 'malformed') return {};
    if (flag !== undefined) members[key] = flag;
  }
  return members;
}

export function clusterNetworkingMalformed(properties: Record<string, unknown>): boolean {
  return CLUSTER_NETWORKING_KEYS.some((key) => networkingFlag(properties[key]) === 'malformed');
}

/**
 * Removal sends nothing (CFn parity; a VPC move is an outage). Rollback does restore the mode,
 * unlike CFn, to avoid leftover gateway exposure.
 */
export function clusterNetworkingModifyMembers(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): ClusterNetworkingMembers {
  if (clusterNetworkingMalformed(properties)) return {};
  const changed = CLUSTER_NETWORKING_KEYS.some((key) =>
    instanceValueChanged(properties, previousProperties, key, context)
  );
  if (changed) return clusterNetworkingCreateMembers(properties);
  const declares = (bag: Record<string, unknown>): boolean =>
    CLUSTER_NETWORKING_KEYS.some((key) => bag[key] != null);
  if (context?.replayingState !== true || declares(properties) || !declares(previousProperties)) {
    return {};
  }
  const observed = context.restoredObservedProperties ?? {};
  const engine = properties['Engine'];
  const defaults: ClusterNetworkingMembers =
    typeof engine === 'string' && engine.toLowerCase() === 'aurora-postgresql'
      ? clusterNetworkingDefaults(properties)
      : {};
  const members: ClusterNetworkingMembers = {};
  for (const key of CLUSTER_NETWORKING_KEYS) {
    const value = typeof observed[key] === 'boolean' ? observed[key] : defaults[key];
    if (value !== undefined && networkingFlag(previousProperties[key]) !== value) {
      members[key] = value;
    }
  }
  return members;
}

const RESTORE_SOURCE_KEYS = [
  'SnapshotIdentifier',
  'SourceDBClusterIdentifier',
  'SourceDbClusterResourceId',
];

export function clusterNetworkingDefaults(
  properties: Record<string, unknown>
): Required<ClusterNetworkingMembers> {
  const restored = RESTORE_SOURCE_KEYS.some((key) => {
    const value = properties[key];
    return typeof value === 'string' && value !== '';
  });
  const express = !restored && coerceCfnBoolean(properties['WithExpressConfiguration']) === true;
  return { EnableVPCNetworking: !express, EnableInternetAccessGateway: express };
}

export function clusterNetworkingCombinationRefusal(
  properties: Record<string, unknown>,
  logicalId: string,
  update?: { previousProperties: Record<string, unknown>; sent: ClusterNetworkingMembers }
): string | undefined {
  if (update !== undefined && Object.keys(update.sent).length === 0) return undefined;
  const defaults = clusterNetworkingDefaults(properties);
  const effective = (key: NetworkingKey): boolean | undefined => {
    if (update !== undefined) {
      const sent = update.sent[key];
      if (sent !== undefined) return sent;
      const previous = networkingFlag(update.previousProperties[key]);
      return typeof previous === 'boolean' ? previous : undefined;
    }
    const declared = networkingFlag(properties[key]);
    return typeof declared === 'boolean' ? declared : defaults[key];
  };
  const gateway = effective('EnableInternetAccessGateway') === true;
  if (gateway && effective('EnableVPCNetworking') === true) {
    return safeMsg`AWS::RDS::DBCluster ${logicalId}: the cluster would have both VPC networking and an internet access gateway (a flag the template leaves out takes RDS's default for this cluster), which RDS refuses: "can't enable Internet Access Gateway on a cluster with VPC networking enabled". Declare EnableVPCNetworking: false beside EnableInternetAccessGateway: true, or set EnableInternetAccessGateway to false.`;
  }
  const subnetGroup = properties['DBSubnetGroupName'];
  if (update === undefined && gateway && typeof subnetGroup === 'string' && subnetGroup !== '') {
    return safeMsg`AWS::RDS::DBCluster ${logicalId}: EnableInternetAccessGateway is true beside a DBSubnetGroupName, which RDS refuses: a cluster on an internet access gateway has no VPC association. Remove DBSubnetGroupName, or set EnableInternetAccessGateway to false.`;
  }
  return undefined;
}

export function clusterNetworkingRemovalWarning(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  logicalId: string
): string | undefined {
  if (context?.replayingState === true || context?.desiredFromAwsReadback === true) {
    return undefined;
  }
  const removed = CLUSTER_NETWORKING_KEYS.filter(
    (key) => properties[key] == null && typeof networkingFlag(previousProperties[key]) === 'boolean'
  );
  if (removed.length === 0) return undefined;
  const verb = removed.length === 1 ? 'is' : 'are';
  return safeMsg`DBCluster ${logicalId}: ${removed.join(' and ')} ${verb} no longer declared; cdkd sends no change, so the cluster keeps its current network mode (an internet access gateway stays on if it was on). To move it into a VPC, declare EnableVPCNetworking: true and EnableInternetAccessGateway: false.`;
}

export function clusterNetworkingApplied(
  sent: ClusterNetworkingMembers
): (cluster: DBCluster) => boolean {
  return (cluster) => {
    const pending = cluster.PendingModifiedValues;
    if (
      pending?.VPCNetworkingEnabled !== undefined ||
      pending?.InternetAccessGatewayEnabled !== undefined
    ) {
      return false;
    }
    // The gateway flag is reported only on Aurora PostgreSQL; an unreported flag has nothing to
    // wait on.
    return (
      (sent.EnableVPCNetworking === undefined ||
        cluster.VPCNetworkingEnabled === undefined ||
        cluster.VPCNetworkingEnabled === sent.EnableVPCNetworking) &&
      (sent.EnableInternetAccessGateway === undefined ||
        cluster.InternetAccessGatewayEnabled === undefined ||
        cluster.InternetAccessGatewayEnabled === sent.EnableInternetAccessGateway)
    );
  };
}

export function clusterNetworkingReadback(cluster: DBCluster): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const vpc = cluster.PendingModifiedValues?.VPCNetworkingEnabled ?? cluster.VPCNetworkingEnabled;
  const gateway =
    cluster.PendingModifiedValues?.InternetAccessGatewayEnabled ??
    cluster.InternetAccessGatewayEnabled;
  if (vpc !== undefined) out['EnableVPCNetworking'] = vpc;
  if (gateway !== undefined) out['EnableInternetAccessGateway'] = gateway;
  return out;
}
