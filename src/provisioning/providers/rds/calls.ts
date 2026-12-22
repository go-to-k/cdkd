import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import {
  DescribeDBClustersCommand,
  EnableHttpEndpointCommand,
  DisableHttpEndpointCommand,
  DescribeDBInstancesCommand,
  DescribeDBInstanceAutomatedBackupsCommand,
  DescribeDBSubnetGroupsCommand,
  RDSClient,
  StartDBInstanceAutomatedBackupsReplicationCommand,
  StopDBInstanceAutomatedBackupsReplicationCommand,
  ListTagsForResourceCommand,
  AddTagsToResourceCommand,
  RemoveTagsFromResourceCommand,
} from '@aws-sdk/client-rds';
import { DescribeSecurityGroupsCommand } from '@aws-sdk/client-ec2';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import {
  enclosingDeadlineRemainingMs,
  isResourceDeadlineStop,
  runSwap,
  throwIfDeadlineExpired,
  deadlineRetrySleep,
} from '../../../deployment/resource-deadline.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  createMaskedLogSinks,
  maskerOrIdentity,
  withDerivedNameMasks,
} from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNotGone } from '../../not-gone.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { planTagDiff, tagPlanWarning } from '../../tag-list.js';
import type { UpdateContext } from '../../../types/resource.js';
import type { RDSProvider } from '../rds-provider.js';
import {
  type BackupReplicationPlan,
  ENGINE_LIFECYCLE_SUPPORT_DEFAULT,
  engineLifecycleSupportAction,
  engineLifecycleSupportResetWarning,
  liveBackupReplicationRegions,
} from './instance-members.js';
import { kmsKeyArnRegion } from './replication-kms-key.js';
import { HTTP_ENDPOINT_BUSY_FAULTS, HTTP_ENDPOINT_MAX_ATTEMPTS, awsErrorName } from './shared.js';

export async function applyTagDiff(
  this: RDSProvider,
  arn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const tagsToAdd = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
  const tagsToRemove = plan.remove;

  if (tagsToRemove.length > 0) {
    await this.getClient().send(
      new RemoveTagsFromResourceCommand({ ResourceName: arn, TagKeys: tagsToRemove })
    );
    this.logger.debug(`Removed ${tagsToRemove.length} tag(s) from RDS resource ${arn}`);
  }
  if (tagsToAdd.length > 0) {
    await this.getClient().send(
      new AddTagsToResourceCommand({ ResourceName: arn, Tags: tagsToAdd })
    );
    this.logger.debug(`Added/updated ${tagsToAdd.length} tag(s) on RDS resource ${arn}`);
  }
}

export function isNotFoundError(this: RDSProvider, error: unknown, faultName: string): boolean {
  if (!(error instanceof Error)) return false;
  const name = (error as { name?: string }).name ?? '';
  const message = error.message.toLowerCase();
  return name === faultName || message.includes('not found') || message.includes('does not exist');
}

/**
 * Thrown messages are persisted, so AWS text (ARNs) stays out of them; `build` runs twice and must
 * thread `error` as `cause`.
 */
export function wrapCaughtError(
  this: RDSProvider,
  mask: ((text: string) => string) | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const m = maskerOrIdentity(mask);
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(m, error, build);
  this.logger.debug(m(build(m(failure.detail)).message));
  const wrapped = build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

/**
 * Delete classifiers read `NotFound` as already deleted, so another object's not-found must be
 * marked `markNotGone`.
 */
export function wrapDeleteError(
  this: RDSProvider,
  mask: ((text: string) => string) | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const thrown = this.wrapCaughtError(mask, error, build);
  return error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
}

/** Call `warn` only after the ModifyDB* is accepted; the physical id may be secret-derived. */
export function engineLifecycleSupportToSend(
  this: RDSProvider,
  kind: 'DB cluster' | 'DB instance',
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): { readonly value: string | undefined; readonly warn: () => void } {
  const action = engineLifecycleSupportAction(properties, previousProperties, context, kind);
  const none = (): void => {};
  if (action.kind === 'unchanged') return { value: undefined, warn: none };
  if (
    action.kind === 'send' ||
    previousProperties['EngineLifecycleSupport'] === ENGINE_LIFECYCLE_SUPPORT_DEFAULT
  ) {
    return { value: action.value, warn: none };
  }
  const idKey = kind === 'DB cluster' ? 'DBClusterIdentifier' : 'DBInstanceIdentifier';
  const { mask } = withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    [[previousProperties[idKey], physicalId]]
  );
  const text = mask(engineLifecycleSupportResetWarning(resourceType, logicalId, physicalId, kind));
  return { value: action.value, warn: () => this.logger.warn(text) };
}

export async function describeDBCluster(this: RDSProvider, dbClusterIdentifier: string) {
  const response = await this.getClient().send(
    new DescribeDBClustersCommand({
      DBClusterIdentifier: dbClusterIdentifier,
    })
  );
  return response.DBClusters?.[0];
}

/**
 * Omit `[]` (it detaches every group; readback emits it). A removed list sends the VPC `default`
 * group, as CloudFormation does.
 */
export async function securityGroupsToSend(
  this: RDSProvider,
  target: 'DBCluster' | 'DBInstance',
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): Promise<string[] | undefined> {
  const key = target === 'DBCluster' ? 'VpcSecurityGroupIds' : 'VPCSecurityGroups';
  const noun = target === 'DBCluster' ? 'cluster' : 'instance';
  const desired = properties[key] as string[] | undefined;
  if (desired !== undefined) return desired.length > 0 ? desired : undefined;
  const previous = previousProperties[key];
  if (context?.desiredFromAwsReadback === true) return undefined;
  if (!Array.isArray(previous) || previous.length === 0) return undefined;

  let groupId: string | undefined;
  let missing: string | undefined;
  let awsError: unknown;
  try {
    let subnetGroupName: string | undefined;
    let vpcId: string | undefined;
    if (target === 'DBInstance') {
      const subnetGroup = (await this.describeDBInstance(physicalId))?.DBSubnetGroup;
      subnetGroupName = subnetGroup?.DBSubnetGroupName;
      vpcId = subnetGroupName ? subnetGroup?.VpcId : undefined;
    } else {
      subnetGroupName = (await this.describeDBCluster(physicalId))?.DBSubnetGroup;
      vpcId = subnetGroupName
        ? (
            await this.getClient().send(
              new DescribeDBSubnetGroupsCommand({ DBSubnetGroupName: subnetGroupName })
            )
          ).DBSubnetGroups?.[0]?.VpcId
        : undefined;
    }
    if (!subnetGroupName) missing = `the ${noun} reports no DB subnet group`;
    else if (!vpcId) missing = `DB subnet group ${subnetGroupName} reports no VPC`;
    else {
      const groups = await this.getEc2Client().send(
        new DescribeSecurityGroupsCommand({
          Filters: [
            { Name: 'vpc-id', Values: [vpcId] },
            { Name: 'group-name', Values: ['default'] },
          ],
        })
      );
      groupId = groups.SecurityGroups?.[0]?.GroupId;
      if (!groupId) missing = `VPC ${vpcId} has no security group named default`;
    }
  } catch (error) {
    awsError = error;
  }
  if (groupId === undefined) {
    // Secrecy: the thrown message is persisted and AWS errors can name the caller's ARN.
    const mask = context?.maskSecrets ?? ((text: string) => text);
    const failure = missing === undefined ? describeAwsFailure(awsError) : undefined;
    if (failure?.redacted === true) {
      this.logger.debug(
        safeMsg`${logicalId}: the VPC default security group lookup failed: ${mask(failure.detail)}`
      );
    }
    const shown = mask(failure?.summary ?? '');
    const refusal = new ProvisioningError(
      `Failed to update ${target} ${logicalId}: ${key} was removed from the template, so the ${noun} moves to its VPC's default security group (as CloudFormation does), but cdkd could not find that group: ${missing ?? shown}. Declare ${key} in the template to choose the ${noun}'s security groups.`,
      resourceType,
      logicalId,
      physicalId,
      awsError instanceof Error ? awsError : undefined
    );
    if (missing !== undefined) throw markNonRetryable(refusal);
    const withheld =
      awsError instanceof Error &&
      (failure?.redacted === true || shown !== (failure?.summary ?? ''));
    throw withheld ? markRedactedCause(refusal) : refusal;
  }
  this.logger.warn(
    safeMsg`${logicalId}: ${key} was removed from the template; attaching the VPC's default security group ${groupId}, as CloudFormation does.`
  );
  return [groupId];
}

export async function describeDBInstance(this: RDSProvider, dbInstanceIdentifier: string) {
  const response = await this.getClient().send(
    new DescribeDBInstancesCommand({
      DBInstanceIdentifier: dbInstanceIdentifier,
    })
  );
  return response.DBInstances?.[0];
}

/**
 * The describe can read `available` before a modify starts, so a busy refusal waits again and
 * resends.
 */
export async function sendHttpEndpointChange(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  arn: string,
  enable: boolean
): Promise<void> {
  let delay = 5_000;
  // go-to-k/cdkd#8837: the busy refusal being retried, which a stop at the
  // deadline reports (in the wait or right before the resend).
  let lastRefusal: unknown;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await this.waitForClusterState(
        logicalId,
        physicalId,
        (cluster) => cluster.Status === 'available',
        'pending changes to settle before the Data API call'
      );
    } catch (error) {
      if (lastRefusal !== undefined && isResourceDeadlineStop(error)) {
        throwIfDeadlineExpired(lastRefusal);
      }
      throw error;
    }
    throwIfDeadlineExpired(lastRefusal);
    try {
      await this.getClient().send(
        enable
          ? new EnableHttpEndpointCommand({ ResourceArn: arn })
          : new DisableHttpEndpointCommand({ ResourceArn: arn })
      );
      return;
    } catch (error) {
      const name = awsErrorName(error);
      if (!HTTP_ENDPOINT_BUSY_FAULTS.has(name) || attempt >= HTTP_ENDPOINT_MAX_ATTEMPTS) {
        throw error;
      }
      this.logger.debug(
        safeMsg`DBCluster ${logicalId}: the Data API call was refused as busy (${name}); retrying`
      );
      lastRefusal = error;
      await deadlineRetrySleep(delay, error, (ms) => this.sleep(ms));
      delay = Math.min(delay * 2, 10_000);
    }
  }
}

const TAGGED_RESOURCE_NOT_FOUND_FAULTS: ReadonlySet<string> = new Set([
  'DBInstanceNotFoundFault',
  'DBClusterNotFoundFault',
  'DBSubnetGroupNotFoundFault',
]);

/**
 * Only a not-found fault omits Tags; other failures must throw so drift reports the resource as
 * not compared.
 */
export async function attachTags(
  this: RDSProvider,
  result: Record<string, unknown>,
  arn: string
): Promise<void> {
  try {
    const tagsResp = await this.getClient().send(
      new ListTagsForResourceCommand({ ResourceName: arn })
    );
    const tags = normalizeAwsTagsToCfn(tagsResp.TagList);
    result['Tags'] = tags;
  } catch (err) {
    const name = (err as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || !TAGGED_RESOURCE_NOT_FOUND_FAULTS.has(name)) throw err;
    this.logger.debug(`RDS ListTagsForResource(${arn}) failed: ${describeAwsFailure(err).detail}`);
  }
}

async function sendInRegion<T>(
  region: string,
  call: (client: RDSClient) => Promise<T>
): Promise<T> {
  const client = new RDSClient({ ...ambientClientDefaults(), region });
  try {
    return await call(client);
  } finally {
    client.destroy();
  }
}

const REPLICATION_KMS_KEY_ERROR = 'Encrypted instances require a valid KMS key ID';

const REPLICATION_BUSY_FAULTS: ReadonlySet<string> = new Set([
  'InvalidDBInstanceStateFault',
  'InvalidDBInstanceState',
  'InvalidDBInstanceAutomatedBackupStateFault',
  'InvalidDBInstanceAutomatedBackupState',
]);

const REPLICATION_MAX_ATTEMPTS = 10;

async function sendReplicationCall<T>(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  region: string,
  call: (client: RDSClient) => Promise<T>
): Promise<T> {
  // go-to-k/cdkd#8837: an `available` read past the deadline sends nothing
  // more; the busy refusal being waited out is what the stop reports.
  let lastRefusal: unknown;
  for (let attempt = 1; ; attempt++) {
    throwIfDeadlineExpired(lastRefusal);
    try {
      return await sendInRegion(region, call);
    } catch (error) {
      if (
        !REPLICATION_BUSY_FAULTS.has(awsErrorName(error)) ||
        attempt >= REPLICATION_MAX_ATTEMPTS
      ) {
        throw error;
      }
      this.logger.debug(
        safeMsg`${logicalId}: automated backup replication call refused as busy (${awsErrorName(error)}); waiting to resend`
      );
      lastRefusal = error;
      await deadlineRetrySleep(15_000, error, (ms) => this.sleep(ms));
      const budgetMs = Math.min(1_800_000, enclosingDeadlineRemainingMs() - 30_000);
      if (budgetMs <= 0) throw error;
      try {
        await this.waitForInstanceAvailable(
          logicalId,
          physicalId,
          budgetMs,
          'changing its automated backup replication'
        );
      } catch (waitError) {
        if (isResourceDeadlineStop(waitError)) throwIfDeadlineExpired(error);
        throw waitError;
      }
    }
  }
}

/**
 * Calls go to the destination region by ARN. Wait for `available` even under --no-wait, and stop
 * every listed replication before a start.
 */
export async function applyBackupReplication(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  plan: BackupReplicationPlan,
  fromReadback = false
): Promise<void> {
  if (!plan.stop && plan.start === undefined) return;
  if (fromReadback && plan.start?.kmsKeyId !== undefined) {
    const keyRegion = kmsKeyArnRegion(plan.start.kmsKeyId);
    if (keyRegion !== undefined && keyRegion !== plan.start.region) {
      plan = { ...plan, start: { ...plan.start, kmsKeyId: undefined } };
    }
  }
  const waitBudgetMs = Math.min(1_800_000, enclosingDeadlineRemainingMs() - 30_000);
  if (waitBudgetMs <= 0) {
    throw new Error(
      'the resource timeout leaves no more time to change the automated backup replication of the instance; re-run the deploy, or with a longer --resource-timeout'
    );
  }
  if (fromReadback && plan.start !== undefined && plan.start.kmsKeyId === undefined) {
    const encrypted = (await this.describeDBInstance(physicalId))?.StorageEncrypted === true;
    if (encrypted) {
      throw markNonRetryable(
        new Error(
          `cdkd drift --revert cannot restart the automated backup replication of storage-encrypted DB instance ${logicalId}: ` +
            `RDS needs a KMS key in ${plan.start.region} for it, and the revert holds no AutomaticBackupReplicationKmsKeyId in that region to send. ` +
            `Nothing was stopped or started. Restore it with aws rds start-db-instance-automated-backups-replication --region ${plan.start.region} ` +
            `--source-db-instance-arn <the instance ARN> --kms-key-id <a key in that region>, or change the template's replication properties and run ${cdkdRemedy('cdkd deploy')}`
        )
      );
    }
  }
  const doing = 'changing its automated backup replication';
  await this.waitForInstanceAvailable(logicalId, physicalId, waitBudgetMs, doing);
  const instance = await this.describeDBInstance(physicalId);
  const arn = instance?.DBInstanceArn;
  if (instance === undefined || arn === undefined) {
    throw new Error(
      'DescribeDBInstances returned no instance ARN while changing its automated backup replication; nothing was started or stopped'
    );
  }
  const wait = process.env['CDKD_NO_WAIT'] !== 'true';
  const live = liveBackupReplicationRegions(instance);
  const stopAll = async (accepted?: () => void): Promise<void> => {
    for (const region of live) {
      this.logger.debug(
        safeMsg`Stopping automated backup replication of ${logicalId} to ${region}`
      );
      throwIfDeadlineExpired();
      await sendReplicationCall.call(this, logicalId, physicalId, region, (client) =>
        client.send(
          new StopDBInstanceAutomatedBackupsReplicationCommand({ SourceDBInstanceArn: arn })
        )
      );
      accepted?.();
    }
  };
  const settleStops = async (): Promise<void> => {
    if (live.length > 0 && (wait || plan.start !== undefined)) {
      await this.waitForInstanceState(
        logicalId,
        physicalId,
        (current) =>
          current.DBInstanceStatus === 'available' &&
          liveBackupReplicationRegions(current).length === 0,
        'automated backup replication stop'
      );
    }
  };
  const start = plan.start;
  if (start === undefined) {
    await stopAll();
    return settleStops();
  }
  const startReplication = async (): Promise<void> => {
    this.logger.debug(
      safeMsg`Starting automated backup replication of ${logicalId} to ${start.region}`
    );
    try {
      await sendReplicationCall.call(this, logicalId, physicalId, start.region, (client) =>
        client.send(
          new StartDBInstanceAutomatedBackupsReplicationCommand({
            SourceDBInstanceArn: arn,
            ...(start.retention !== undefined && { BackupRetentionPeriod: start.retention }),
            ...(start.kmsKeyId !== undefined && { KmsKeyId: start.kmsKeyId }),
          })
        )
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes(REPLICATION_KMS_KEY_ERROR)) {
        error.message = `${error.message} Provide a valid value for the AutomaticBackupReplicationKmsKeyId property.`;
      }
      throw error;
    }
  };
  const started = async (): Promise<void> => {
    if (wait) {
      await this.waitForInstanceState(
        logicalId,
        physicalId,
        (current) =>
          current.DBInstanceStatus === 'available' &&
          liveBackupReplicationRegions(current).includes(start.region),
        'automated backup replication start'
      );
    }
  };
  if (live.length === 0) {
    throwIfDeadlineExpired();
    await startReplication();
    return started();
  }
  // go-to-k/cdkd#8837: the instance replicates nowhere between the stop and
  // the start (a region move or a same-region retention or key change), so
  // once a stop went out, its settle wait and the start run to their end;
  // the wait confirming the start is the swap's caller's.
  await runSwap({
    what: `automated backup replication change of ${logicalId}`,
    first: stopAll,
    second: async () => {
      await settleStops();
      await startReplication();
    },
  });
  await started();
}

const RETENTION_READ_SOFT_FAULTS: ReadonlySet<string> = new Set([
  'DBInstanceAutomatedBackupNotFoundFault',
  'DBInstanceAutomatedBackupNotFound',
  'AccessDenied',
  'AccessDeniedException',
]);

export async function replicatedBackup(
  this: RDSProvider,
  automatedBackupsArn: string
): Promise<{ retention?: number; kmsKeyId?: string }> {
  const region = automatedBackupsArn.split(':')[3];
  if (region === undefined || region === '') return {};
  try {
    const response = await sendInRegion(region, (client) =>
      client.send(
        new DescribeDBInstanceAutomatedBackupsCommand({
          DBInstanceAutomatedBackupsArn: automatedBackupsArn,
        })
      )
    );
    const backup = response.DBInstanceAutomatedBackups?.[0];
    return {
      ...(backup?.BackupRetentionPeriod !== undefined && {
        retention: backup.BackupRetentionPeriod,
      }),
      ...(backup?.KmsKeyId !== undefined &&
        backup.KmsKeyId !== '' && { kmsKeyId: backup.KmsKeyId }),
    };
  } catch (error) {
    const name = awsErrorName(error);
    if (!RETENTION_READ_SOFT_FAULTS.has(name)) throw error;
    if (name.startsWith('AccessDenied')) {
      this.logger.warn(
        safeMsg`Could not read the replicated automated backup in ${region} (${name}): AutomaticBackupReplicationRetentionPeriod and AutomaticBackupReplicationKmsKeyId read as unset`
      );
    }
    return {};
  }
}
