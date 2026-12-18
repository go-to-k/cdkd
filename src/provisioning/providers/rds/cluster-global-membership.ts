import { DescribeGlobalClustersCommand } from '@aws-sdk/client-rds';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { RDSProvider } from '../rds-provider.js';
import { isRestoredRecord } from './cluster-restore.js';

/**
 * go-to-k/cdkd#5639: whether the live cluster's global cluster is
 * `desiredId` (`undefined`: none). Every global cluster is listed, as a
 * cluster can be in at most one. A failed read is `unreadable`, carrying
 * the failure's class, which callers keep apart from an answer: an add keeps
 * its refusal on either.
 */
export async function liveGlobalClusterMembership(
  this: RDSProvider,
  physicalId: string,
  desiredId: string | undefined
): Promise<{ kind: 'answered'; member: boolean } | { kind: 'unreadable'; summary: string }> {
  try {
    const arn = (await this.describeDBCluster(physicalId))?.DBClusterArn;
    if (typeof arn !== 'string' || arn === '') {
      return { kind: 'unreadable', summary: 'DescribeDBClusters reported no cluster ARN' };
    }
    let liveId: string | undefined;
    let marker: string | undefined;
    do {
      const page = await this.getClient().send(
        new DescribeGlobalClustersCommand({ ...(marker !== undefined && { Marker: marker }) })
      );
      const holder = (page.GlobalClusters ?? []).find((global) =>
        (global.GlobalClusterMembers ?? []).some((member) => member.DBClusterArn === arn)
      );
      if (holder !== undefined) {
        liveId = holder.GlobalClusterIdentifier;
        break;
      }
      marker = page.Marker;
    } while (marker);
    // A global cluster id in any spelling AWS takes: an ARN ends in it, and
    // case does not count.
    const idOf = (id: string | undefined): string | undefined =>
      id === undefined ? undefined : (id.split(':').pop() ?? id).toLowerCase();
    return { kind: 'answered', member: idOf(liveId) === idOf(desiredId) };
  } catch (error) {
    const failure = describeAwsFailure(error);
    this.logger.debug(
      safeMsg`Could not read an RDS cluster's global cluster membership: ${failure.summary}`
    );
    return { kind: 'unreadable', summary: failure.summary };
  }
}

/**
 * Whether a detach from `globalClusterId` is to be skipped: only for a
 * restored record, and only when AWS answers that the cluster is not that
 * global cluster's member. A restored cluster a global cluster adopted later
 * (its `SourceDBClusterIdentifier`), or an unreadable membership, still
 * detaches, as before.
 */
export async function restoredOutsideGlobalCluster(
  this: RDSProvider,
  properties: Record<string, unknown> | undefined,
  physicalId: string,
  globalClusterId: string,
  acceptedDrops: ReadonlySet<string>
): Promise<boolean> {
  if (!isRestoredRecord(properties, acceptedDrops)) return false;
  const live = await liveGlobalClusterMembership.call(this, physicalId, globalClusterId);
  return live.kind === 'answered' && !live.member;
}
