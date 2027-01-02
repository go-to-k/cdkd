import {
  AddRoleToDBClusterCommand,
  RemoveRoleFromDBClusterCommand,
  AddRoleToDBInstanceCommand,
  DBClusterRoleAlreadyExistsFault,
  DBInstanceRoleAlreadyExistsFault,
  RemoveRoleFromDBInstanceCommand,
} from '@aws-sdk/client-rds';
import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { UpdateContext } from '../../../types/resource.js';
import {
  isModifyNotAvailableRefusal,
  modifyDbInstanceWhenAvailable,
} from '../db-instance-modify-retry.js';
import {
  associatedRoleArns,
  associatedRoleKey,
  associatedRoleList,
  isRoleCallNotAvailableRefusal,
  planAssociatedRoleChanges,
  type AssociatedRole,
  type LiveAssociatedRole,
} from '../db-associated-roles.js';
import type { RDSProvider } from '../rds-provider.js';
import { acceptingOwnReplay } from '../ambiguous-create.js';

/** A malformed list must never read as empty: whatever it lacks against the record gets detached. */
export function desiredAssociatedRoles(
  this: RDSProvider,
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId: string | undefined,
  replayingCreate: boolean
): AssociatedRole[] | 'skipped' {
  const instance = resourceType === 'AWS::RDS::DBInstance';
  const roles = associatedRoleList(properties['AssociatedRoles'], {
    featureNameRequired: instance,
  });
  if (roles !== undefined) return roles;
  const expected = instance
    ? 'a list of objects with a RoleArn and a FeatureName'
    : 'a list of objects with a RoleArn';
  if (!replayingCreate) {
    throw markNonRetryable(
      new ProvisioningError(
        `${resourceType} ${logicalId}: AssociatedRoles must be ${expected}; nothing was changed`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  this.logger.warn(
    safeMsg`${logicalId} (${resourceType}): the replayed AssociatedRoles is not ${expected}, so no role is attached`
  );
  return 'skipped';
}

export async function applyAssociatedRoles(
  this: RDSProvider,
  target: 'cluster' | 'instance',
  logicalId: string,
  physicalId: string,
  desired: readonly AssociatedRole[],
  previous: readonly AssociatedRole[],
  mask: ((text: string) => string) | undefined,
  marks: Pick<UpdateContext, 'markUnsettled' | 'markAttempted'> | undefined
): Promise<void> {
  const candidates = planAssociatedRoleChanges(desired, previous);
  if (candidates.toAdd.length === 0 && candidates.toRemove.length === 0) return;
  const label = target === 'cluster' ? 'RDS DBCluster' : 'RDS DBInstance';
  // The resource deadline does not cancel this operation; an unbounded wait would attach after the
  // engine gave up.
  const waitBudgetMs = Math.min(1_800_000, enclosingDeadlineRemainingMs() - 30_000);
  if (waitBudgetMs <= 0) {
    throw new Error(
      `the resource timeout leaves no more time to change the roles of the ${target}; re-run the deploy, or with a longer --resource-timeout`
    );
  }
  if (target === 'cluster') {
    await this.waitForClusterAvailable(logicalId, physicalId, waitBudgetMs, 'changing its roles');
  } else {
    await this.waitForInstanceAvailable(logicalId, physicalId, waitBudgetMs, 'changing its roles');
  }
  const resource =
    target === 'cluster'
      ? await this.describeDBCluster(physicalId)
      : await this.describeDBInstance(physicalId);
  if (resource === undefined) {
    throw new Error(
      `Describe returned no ${target} while planning its role changes; no role was attached or detached`
    );
  }
  const { toAdd, toRemove } = planAssociatedRoleChanges(
    desired,
    previous,
    resource.AssociatedRoles ?? []
  );
  if (toAdd.length === 0 && toRemove.length === 0) return;
  marks?.markUnsettled?.('AssociatedRoles');
  const readStatus =
    target === 'cluster'
      ? async () => (await this.describeDBCluster(physicalId))?.Status
      : async () => (await this.describeDBInstance(physicalId))?.DBInstanceStatus;
  const whenAvailable = (send: () => Promise<unknown>): Promise<void> =>
    modifyDbInstanceWhenAvailable({
      send,
      readStatus,
      sleep: (ms) => this.sleep(ms),
      logger: this.logger,
      label,
      subject: target,
      isRefusal: (error) =>
        isRoleCallNotAvailableRefusal(error) || isModifyNotAvailableRefusal(error),
      logicalId,
      onInterrupt: 'ends-on-interrupt',
      remainingMs: enclosingDeadlineRemainingMs(),
    });
  for (const role of toRemove) {
    // Mark before the call, unlike an attach: an applied detach can still throw.
    marks?.markAttempted?.('AssociatedRoles', [associatedRoleKey(role)]);
    throwIfDeadlineExpired();
    await whenAvailable(() =>
      target === 'cluster'
        ? this.getClient().send(
            new RemoveRoleFromDBClusterCommand({ DBClusterIdentifier: physicalId, ...role })
          )
        : this.getClient().send(
            new RemoveRoleFromDBInstanceCommand({
              DBInstanceIdentifier: physicalId,
              RoleArn: role.RoleArn,
              FeatureName: role.FeatureName,
            })
          )
    );
  }
  for (const role of toAdd) {
    throwIfDeadlineExpired();
    await whenAvailable(() =>
      target === 'cluster'
        ? acceptingOwnReplay(
            new AddRoleToDBClusterCommand({ DBClusterIdentifier: physicalId, ...role }),
            (command) => this.getClient().send(command),
            (error) => error instanceof DBClusterRoleAlreadyExistsFault
          )
        : acceptingOwnReplay(
            new AddRoleToDBInstanceCommand({
              DBInstanceIdentifier: physicalId,
              RoleArn: role.RoleArn,
              FeatureName: role.FeatureName,
            }),
            (command) => this.getClient().send(command),
            (error) => error instanceof DBInstanceRoleAlreadyExistsFault
          )
    );
    marks?.markAttempted?.('AssociatedRoles', [associatedRoleKey(role)]);
  }
  if (process.env['CDKD_NO_WAIT'] === 'true') return;
  const attached = toAdd.map(associatedRoleKey);
  const detached = toRemove.map(associatedRoleKey);
  const settled = (roles: readonly LiveAssociatedRole[] | undefined): boolean => {
    const held = new Set((roles ?? []).map(associatedRoleKey));
    return attached.every((key) => held.has(key)) && detached.every((key) => !held.has(key));
  };
  const change = `IAM role associations (${maskerOrIdentity(mask)(associatedRoleArns([...attached, ...detached]))})`;
  if (target === 'cluster') {
    await this.waitForClusterState(
      logicalId,
      physicalId,
      (cluster) => settled(cluster.AssociatedRoles),
      change
    );
  } else {
    await this.waitForInstanceState(
      logicalId,
      physicalId,
      (instance) => settled(instance.AssociatedRoles),
      change
    );
  }
}
