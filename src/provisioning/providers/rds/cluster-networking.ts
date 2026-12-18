import type { DBCluster } from '@aws-sdk/client-rds';
import type { UpdateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { instanceValueChanged } from './instance-members.js';

/**
 * go-to-k/cdkd#8475: an `AWS::RDS::DBCluster`'s network mode, two booleans
 * CreateDBCluster, both restore calls and ModifyDBCluster take under the CFn
 * names: `EnableVPCNetworking` (`false` takes the cluster out of its VPC) and
 * `EnableInternetAccessGateway` (`true` connects it over the internet). RDS
 * refuses a cluster using both, so a move is the pair flipped together, and
 * `WithExpressConfiguration` flips both defaults (no VPC, a gateway).
 */
export const CLUSTER_NETWORKING_KEYS = [
  'EnableVPCNetworking',
  'EnableInternetAccessGateway',
] as const;

type NetworkingKey = (typeof CLUSTER_NETWORKING_KEYS)[number];
export type ClusterNetworkingMembers = Partial<Record<NetworkingKey, boolean>>;

/**
 * A networking flag read off a bag: `undefined` when absent, the flag (a
 * boolean or its CFn string spelling, any case), or `'malformed'`.
 */
export function networkingFlag(value: unknown): boolean | undefined | 'malformed' {
  if (value == null) return undefined;
  return coerceCfnBoolean(value) ?? 'malformed';
}

export const usableNetworkingFlag = (value: unknown): boolean =>
  typeof networkingFlag(value) === 'boolean';

/**
 * The declared flags, as a create or restore sends them. A pair is never
 * split: when either declared flag is malformed (refused on a template path,
 * skipped with a warning on a replay), neither is sent.
 */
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

/** Whether either declared flag is malformed, which sends neither (see {@link clusterNetworkingCreateMembers}). */
export function clusterNetworkingMalformed(properties: Record<string, unknown>): boolean {
  return CLUSTER_NETWORKING_KEYS.some((key) => networkingFlag(properties[key]) === 'malformed');
}

/**
 * The flags an update sends: when either changed (`instanceValueChanged`),
 * every declared one, since RDS reads the two as one move.
 *
 * A template removal sends nothing and the cluster keeps its network mode:
 * moving a cluster into or out of its VPC is an outage cdkd never applies
 * unasked. This is CloudFormation parity (go-to-k/cdkd#8475, us-east-1,
 * 2026-12-18): on a non-express Aurora PostgreSQL cluster, a CloudFormation
 * update removing both flags kept the live mode, the default one and a
 * non-default one (VPC networking off, gateway on) alike, its ModifyDBCluster
 * sending neither field. An express-configuration cluster cannot be measured
 * (every CloudFormation create failed with a handler 500).
 * {@link clusterNetworkingRemovalWarning} names what the cluster kept.
 *
 * A rollback replay restoring a record that declares neither flag, over a
 * forward deploy that declared one, sends the restored record's observed mode
 * (`UpdateContext.restoredObservedProperties`), else RDS's default for the
 * record's kind on an Aurora PostgreSQL record (the one engine taking the
 * flags); a flag equal to what the forward deploy declared is not sent.
 * THIS DIVERGES FROM CloudFormation, deliberately, by maintainer decision:
 * CloudFormation's rollback sends neither flag and leaves the moved mode
 * (go-to-k/cdkd#8475 comment 7831168987), but a cluster left on an internet
 * access gateway the restored template never asked for is new exposure, which
 * parity never justifies. A replay whose forward modify never took effect
 * re-sends the mode the cluster already holds (a no-op modify, unmeasured).
 * A malformed flag anywhere sends neither (the pair is never split).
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

/** A restore's source keys: a restored cluster takes no express configuration. */
const RESTORE_SOURCE_KEYS = [
  'SnapshotIdentifier',
  'SourceDBClusterIdentifier',
  'SourceDbClusterResourceId',
];

/**
 * RDS's defaults when a create declares neither flag, read back on
 * go-to-k/cdkd#8475 for created clusters: VPC networking on and no gateway, or
 * the reverse for a cluster created `WithExpressConfiguration`. That a restore
 * takes no express configuration (so the non-express default) is INFERRED:
 * no restored cluster was read back.
 */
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

/**
 * A network combination RDS refuses, as a refusal naming the cause and the fix
 * (cdkd reports an AWS refusal by its class alone), or `undefined`. Each is
 * read on the EFFECTIVE mode: a flag the call does not send holds, on a
 * create, RDS's default for the cluster kind ({@link clusterNetworkingDefaults};
 * MEASURED as a refusal on a create declaring one flag, go-to-k/cdkd#8475
 * comment 7832505897: the gateway alone on a non-express cluster and VPC
 * networking alone on an express one; the restore default stays inferred)
 * and, on an update, the previous template's value; an
 * update whose previous template did not declare it is left to RDS, since a
 * removal or an out-of-band move may have left any mode.
 *
 * - VPC networking and a gateway both on: measured on go-to-k/cdkd#8475, on a
 *   create (400 InvalidRequest, "Amazon RDS can't enable Internet Access
 *   Gateway on a cluster with VPC networking enabled") and on an update ("Aurora
 *   can't enable VPC networking while Internet Access Gateway is also enabled").
 *   On an update it is checked only when a flag is sent: an unchanged pair is
 *   never sent.
 * - On a create (`update` absent), a gateway beside a `DBSubnetGroupName`:
 *   measured on a create ("Amazon RDS can't associate a VPC because Internet
 *   Access Gateway is enabled"); the restore arm is INFERRED, since both
 *   restore calls send the same members. An update never sends the
 *   create-only `DBSubnetGroupName`. `VpcSecurityGroupIds` / `NetworkType`
 *   beside a gateway are documented as not to be sent but unmeasured, so they
 *   are left to RDS.
 */
export function clusterNetworkingCombinationRefusal(
  properties: Record<string, unknown>,
  logicalId: string,
  update?: { previousProperties: Record<string, unknown>; sent: ClusterNetworkingMembers }
): string | undefined {
  if (update !== undefined && Object.keys(update.sent).length === 0) return undefined;
  const defaults = clusterNetworkingDefaults(properties);
  // `undefined`: unknown (an update's unsent flag the previous template did
  // not declare: a removal or an out-of-band move may have left any mode).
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

/**
 * The warning a template removal owes: the flags the previous template
 * declared and this one does not are not sent, so the cluster keeps its
 * network mode, an internet access gateway included, and declared-only drift
 * will not report it. `undefined` when nothing was removed, and on a
 * rollback replay or a `drift --revert`, whose bags are not templates (a
 * replay restores the pre-deploy mode, {@link clusterNetworkingModifyMembers}).
 */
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

/**
 * Whether a cluster reports the flags `sent` with no network change pending
 * (`PendingModifiedValues`), the condition an update waits on so a same-deploy
 * read, and the drift baseline, see the new mode.
 */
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
    // A flag the describe does not report (the gateway is Aurora
    // PostgreSQL only) has nothing to wait on, as the backtrack wait reads
    // an unreported window.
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

/**
 * The readback: each flag RDS reports, a pending value first (the update is
 * sent with `ApplyImmediately`, so the pending one is what the cluster takes).
 * Drift compares them only where the template declares them.
 */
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
