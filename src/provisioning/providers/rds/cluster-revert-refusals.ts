import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { UpdateContext } from '../../../types/resource.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { readableGlobalClusterId, replicationSourceOf } from './shared.js';

const ACCEPT = (): string => proseQuoted(cdkdRemedy('cdkd drift', '--accept'));

export const GLOBAL_CLUSTER_REVERT_REFUSED = `drift --revert cannot restore GlobalClusterIdentifier: cdkd never adds an existing DB cluster to a global cluster, so a cluster detached from it or moved to another out of band keeps its current membership. Replace the cluster (for example with a new DBClusterIdentifier), or record the live membership with ${ACCEPT()}`;

const CREATE_ONLY_READ_BACK = [
  'EngineMode',
  'AvailabilityZones',
  'ClusterScalabilityType',
] as const;

const spelling = (value: unknown): string =>
  JSON.stringify(Array.isArray(value) ? [...value].map(String).sort() : value);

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
