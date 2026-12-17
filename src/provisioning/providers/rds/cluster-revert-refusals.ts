import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { UpdateContext } from '../../../types/resource.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { readableGlobalClusterId, replicationSourceOf } from './shared.js';

/**
 * go-to-k/cdkd#8448: `cdkd drift` reads a DB cluster's replica source, engine
 * mode, zones, scalability type and global cluster back, so it reports a change
 * made to one out of band. No call restores any of them (ModifyDBCluster has no
 * member for the first four; cdkd never adds an existing cluster to a global
 * cluster), so `drift --revert` refuses before any write: a write of the other
 * keys would leave the revert's own check to call these "not applied by AWS",
 * and a kept previous side would record the read's absence and hide the
 * difference. Each names the revert's remedies; a deploy of the unchanged
 * template plans no change (go-to-k/cdkd#7362).
 */
const ACCEPT = (): string => proseQuoted(cdkdRemedy('cdkd drift', '--accept'));

/** The refusal `planGlobalClusterUpdate` throws on a revert of a membership AWS no longer holds. */
export const GLOBAL_CLUSTER_REVERT_REFUSED = `drift --revert cannot restore GlobalClusterIdentifier: cdkd never adds an existing DB cluster to a global cluster, so a cluster detached from it or moved to another out of band keeps its current membership. Replace the cluster (for example with a new DBClusterIdentifier), or record the live membership with ${ACCEPT()}`;

/** The create-only members a revert compares against the live read (`previousProperties`). */
const CREATE_ONLY_READ_BACK = [
  'EngineMode',
  'AvailabilityZones',
  'ClusterScalabilityType',
] as const;

/** One spelling per value: a zone list compares as a set. */
const spelling = (value: unknown): string =>
  JSON.stringify(Array.isArray(value) ? [...value].map(String).sort() : value);

/**
 * Throws when a `drift --revert` (`desiredFromAwsReadback`) asks for a replica
 * source or a create-only member the live cluster does not hold. Any other
 * caller, and a revert that changes none of them, passes.
 */
export function refuseUnrestorableRevert(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  context: UpdateContext | undefined
): void {
  if (context?.desiredFromAwsReadback !== true) return;
  const refuse = (reason: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        `${resourceType} ${logicalId}: drift --revert cannot restore ${reason}`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  };
  if (
    replicationSourceOf(properties) !== undefined &&
    readableGlobalClusterId(previousProperties['ReplicationSourceIdentifier']) &&
    replicationSourceOf(properties) !== replicationSourceOf(previousProperties)
  ) {
    refuse(
      `ReplicationSourceIdentifier: ModifyDBCluster has no such member, so a cluster promoted or re-pointed out of band cannot be made a replica of its recorded source again. Replace the cluster, or record the live value with ${ACCEPT()}`
    );
  }
  // A malformed desired value is the update's own warn-and-keep case.
  const usable = (key: string, value: unknown): boolean =>
    key === 'AvailabilityZones'
      ? Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')
      : typeof value === 'string';
  const unrestorable = CREATE_ONLY_READ_BACK.filter(
    (key) =>
      usable(key, properties[key]) &&
      spelling(properties[key]) !== spelling(previousProperties[key])
  );
  if (unrestorable.length > 0) {
    refuse(
      `${unrestorable.join(', ')}: ModifyDBCluster has no such member, so a cluster changed there out of band keeps the live value. Replace the cluster, or record the live value with ${ACCEPT()}`
    );
  }
}
