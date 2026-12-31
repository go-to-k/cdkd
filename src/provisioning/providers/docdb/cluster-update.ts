import type { DocDBProvider } from '../docdb-provider.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import {
  GLOBAL_CLUSTER_REVERT_REFUSED,
  globalClusterIdOf,
  readDocDBGlobalClusterOf,
  SECRET_KEY_REVERT_REFUSED,
  secretKeyUnrestorable,
  unrestorableZones,
  zonesRevertRefusal,
} from './cluster-drift.js';
import {
  ModifyDBClusterCommand,
  type DBCluster,
  type ModifyDBClusterCommandInput,
} from '@aws-sdk/client-docdb';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import {
  isModifyNotAvailableRefusal,
  modifyDbInstanceWhenAvailable,
} from '../db-instance-modify-retry.js';
import {
  engineUpgradeApplied,
  isMajorEngineChange,
  replayStaysOnNewMajor,
} from '../db-transition.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { dynamicReferenceTokens, SECRET_MASK } from '../../../deployment/secret-redaction.js';
import {
  applyDocDBTagDiff,
  docdbLogExportChange,
  docdbServerlessScaling,
  docdbStringList,
} from '../docdb-shared.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import {
  masterUserPasswordToSend,
  DOCDB_DEFAULT_STORAGE_TYPE,
  rotateMasterUserPassword,
  kmsKeyText,
  sameKmsKey,
  declaredChange,
  DOCDB_CLUSTER_KEPT_ON_REMOVAL,
  DOCDB_CLUSTER_UNMEASURED_ON_REMOVAL,
  CLUSTER_AVAILABLE_MAX_WAIT_MS,
  CLUSTER_MODIFY_UNSETTLED_KEYS,
  SETTLE_MAX_WAIT_MS,
  STORAGE_SETTLE_MAX_WAIT_MS,
  keptOnRemovalWarning,
  SECURITY_GROUP_CHANGE_MEMBER_STATUSES,
  PORT_CHANGE_MEMBER_STATUSES,
  numberOrUndefined,
  docdbGlobalClusterId,
  type GlobalClusterUpdate,
  withRecordedGlobalCluster,
  readableGlobalClusterId,
  GlobalClusterDetachError,
  docdbEngineVersionToSend,
  clusterPortToSend,
  clusterAttributes,
  securityGroupListChanged,
} from './shared.js';
import { keptFields } from '../../kept-list-members.js';

export async function updateDBCluster(
  this: DocDBProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating DocDB DBCluster ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const origin = {
    stateBorne: context?.replayingState === true || context?.desiredFromAwsReadback === true,
    physicalId,
  };
  const zones = unrestorableZones(properties, previousProperties, context);
  if (zones.length > 0) {
    this.refuseBlock(logicalId, resourceType, physicalId, zonesRevertRefusal(zones));
  }
  if (secretKeyUnrestorable(properties, previousProperties, context)) {
    this.refuseBlock(logicalId, resourceType, physicalId, SECRET_KEY_REVERT_REFUSED);
  }
  const { logTypes, scaling } = this.readClusterBlocks(
    properties,
    resourceType,
    logicalId,
    origin,
    false
  );
  const globalClusterPlan = await this.planGlobalClusterUpdate(
    physicalId,
    properties,
    previousProperties,
    resourceType,
    logicalId,
    origin,
    context?.desiredFromAwsReadback === true
  );
  const logExportConfig =
    logTypes === undefined
      ? undefined
      : docdbLogExportChange(
          logTypes,
          docdbStringList(previousProperties['EnableCloudwatchLogsExports']) ?? []
        );

  let detachedFrom: string | undefined;
  try {
    const credentials = await this.planMasterCredentials(
      physicalId,
      properties,
      previousProperties,
      resourceType,
      logicalId,
      context,
      origin
    );
    // `VpcSecurityGroupIds: []` would CLEAR all SGs, and readCurrentState emits `[]` for none:
    // don't send it.
    const vpcSgIds = properties['VpcSecurityGroupIds'] as string[] | undefined;
    const declaresVpcSgIds = vpcSgIds !== undefined && vpcSgIds.length > 0;

    // A removed `Port` resets to 27017. CloudFormation keeps a removed engine version, parameter
    // group, window or VpcSecurityGroupIds, so send nothing for those.
    const portToSend = clusterPortToSend(properties, previousProperties);
    const unrecorded = (key: string): boolean =>
      properties[key] != null && previousProperties[key] == null;
    const engineVersion = docdbEngineVersionToSend(properties, previousProperties, context);
    const live =
      (engineVersion !== undefined && unrecorded('EngineVersion')) ||
      unrecorded('NetworkType') ||
      unrecorded('StorageType') ||
      logExportConfig?.EnableLogTypes !== undefined
        ? await this.describeDBCluster(physicalId)
        : undefined;
    const majorUpgrade = isMajorEngineChange(
      previousProperties['EngineVersion'] ?? live?.EngineVersion,
      engineVersion
    );
    // AWS refuses a security group list, even an unchanged one, in a major version upgrade.
    const sendVpcSgIds =
      declaresVpcSgIds &&
      !(
        majorUpgrade &&
        !securityGroupListChanged(vpcSgIds, previousProperties['VpcSecurityGroupIds'])
      );
    const networkType = properties['NetworkType'] as string | undefined;
    const networkChange = declaredChange(
      networkType,
      previousProperties['NetworkType'],
      live?.NetworkType
    );
    const storageType = properties['StorageType'] as string | undefined;
    const storageChange = declaredChange(
      storageType,
      previousProperties['StorageType'],
      live?.StorageType ?? DOCDB_DEFAULT_STORAGE_TYPE
    );
    const previousScaling = docdbServerlessScaling(
      previousProperties['ServerlessV2ScalingConfiguration']
    );
    const scalingChange =
      scaling != null &&
      (scaling.MinCapacity !== previousScaling?.MinCapacity ||
        scaling.MaxCapacity !== previousScaling?.MaxCapacity);
    // Detach must precede ModifyDBCluster: it leaves the cluster `modifying` until done.
    if (globalClusterPlan.kind === 'detach') {
      const detached = await this.detachFromGlobalCluster(
        logicalId,
        physicalId,
        globalClusterPlan.globalClusterId,
        { beforeDelete: false, removeProtection: false },
        { stripped: false },
        maskerOrIdentity(context?.maskSecrets)
      );
      if (detached) detachedFrom = globalClusterPlan.globalClusterId;
    }
    this.markChangedUnsettled(
      CLUSTER_MODIFY_UNSETTLED_KEYS,
      properties,
      previousProperties,
      context
    );
    // Resend only after a busy-status refusal, so a rollback replay sends exactly what it
    // computed.
    const modifyInput: ModifyDBClusterCommandInput = {
      DBClusterIdentifier: physicalId,
      EngineVersion: engineVersion,
      // The resource type has no such property: as in CloudFormation, the new version implies it.
      ...(majorUpgrade && { AllowMajorVersionUpgrade: true }),
      DeletionProtection: properties['DeletionProtection'] as boolean | undefined,
      BackupRetentionPeriod:
        properties['BackupRetentionPeriod'] != null
          ? Number(properties['BackupRetentionPeriod'])
          : undefined,
      PreferredBackupWindow: properties['PreferredBackupWindow'] as string | undefined,
      PreferredMaintenanceWindow: properties['PreferredMaintenanceWindow'] as string | undefined,
      ...(!replayStaysOnNewMajor(properties, previousProperties, context) && {
        DBClusterParameterGroupName: properties['DBClusterParameterGroupName'] as
          | string
          | undefined,
      }),
      ...(sendVpcSgIds && { VpcSecurityGroupIds: vpcSgIds }),
      MasterUserPassword: credentials.password,
      Port: portToSend,
      CopyTagsToSnapshot: properties['CopyTagsToSnapshot'] as boolean | undefined,
      ...(rotateMasterUserPassword(properties, context) && {
        RotateMasterUserPassword: true,
      }),
      ...(credentials.managed !== undefined && {
        ManageMasterUserPassword: credentials.managed,
      }),
      ...(credentials.secretKmsKey !== undefined && {
        MasterUserSecretKmsKeyId: credentials.secretKmsKey,
      }),
      ...(networkChange && { NetworkType: networkType }),
      ...(storageChange && { StorageType: storageType }),
      ...(scalingChange && { ServerlessV2ScalingConfiguration: scaling }),
      ...(logExportConfig !== undefined && {
        CloudwatchLogsExportConfiguration: logExportConfig,
      }),
      ApplyImmediately: true,
    };
    await modifyDbInstanceWhenAvailable({
      send: () => this.getClient().send(new ModifyDBClusterCommand(modifyInput)),
      readStatus: async () => (await this.describeDBCluster(physicalId))?.Status,
      sleep: (ms) => this.sleep(ms),
      logger: this.logger,
      label: 'DocDB DBCluster',
      subject: 'cluster',
      isRefusal: isModifyNotAvailableRefusal,
      logicalId,
      onInterrupt: 'ends-on-interrupt',
      remainingMs: enclosingDeadlineRemainingMs(),
    });

    const addedLogTypes = (logExportConfig?.EnableLogTypes ?? []).filter(
      (type) => !live?.EnabledCloudwatchLogsExports?.includes(type)
    );
    if (addedLogTypes.length > 0) {
      context?.markAttempted?.('EnableCloudwatchLogsExports', addedLogTypes);
    }

    this.logger.debug(`Successfully updated DocDB DBCluster ${logicalId}`);

    // Port applies asynchronously: wait, or a same-deploy `Fn::GetAtt` reads the old one and
    // member updates are refused.
    const noWait = process.env['CDKD_NO_WAIT'] === 'true';
    const portChanged =
      portToSend !== undefined && portToSend !== numberOrUndefined(previousProperties['Port']);
    if (!noWait && portChanged) {
      await this.waitForClusterPortApplied(physicalId, logicalId, portToSend);
    }

    const described = await this.describeDBCluster(physicalId);

    if (!noWait) {
      const { EnableLogTypes: enabled = [], DisableLogTypes: disabled = [] } =
        logExportConfig ?? {};
      const applied = new Map<string, (cluster: DBCluster | undefined) => boolean>();
      if (logExportConfig !== undefined) {
        applied.set('EnableCloudwatchLogsExports', (cluster) => {
          const logs = cluster?.EnabledCloudwatchLogsExports;
          return (
            enabled.every((type) => logs?.includes(type)) &&
            !disabled.some((type) => logs?.includes(type))
          );
        });
      }
      if (majorUpgrade) {
        const upgraded = engineUpgradeApplied(logicalId, engineVersion);
        upgraded(described);
        applied.set('EngineVersion', upgraded);
      }
      if (networkChange) {
        applied.set('NetworkType', (cluster) => cluster?.NetworkType === networkType);
      }
      if (storageChange) {
        applied.set(
          'StorageType',
          (cluster) => (cluster?.StorageType ?? DOCDB_DEFAULT_STORAGE_TYPE) === storageType
        );
      }
      if (scalingChange) {
        applied.set('ServerlessV2ScalingConfiguration', (cluster) => {
          const live = cluster?.ServerlessV2ScalingConfiguration;
          return (
            live?.MinCapacity === scaling?.MinCapacity && live?.MaxCapacity === scaling?.MaxCapacity
          );
        });
      }
      await this.waitForApplied(
        logicalId,
        applied,
        () => this.describeDBCluster(physicalId),
        majorUpgrade
          ? sdkWaitCapMs('AWS::DocDB::DBCluster', CLUSTER_AVAILABLE_MAX_WAIT_MS)
          : storageChange
            ? STORAGE_SETTLE_MAX_WAIT_MS
            : SETTLE_MAX_WAIT_MS
      );
    }

    if (!noWait && portChanged) {
      for (const member of described?.DBClusterMembers ?? []) {
        if (member.DBInstanceIdentifier) {
          await this.waitForMemberAfterClusterChange(
            member.DBInstanceIdentifier,
            logicalId,
            PORT_CHANGE_MEMBER_STATUSES,
            'port'
          );
        }
      }
    }

    // Changing SGs moves member instances to `modifying`, refusing their own updates; wait, but
    // only when the sent list changed.
    if (
      process.env['CDKD_NO_WAIT'] !== 'true' &&
      securityGroupListChanged(
        declaresVpcSgIds ? vpcSgIds : undefined,
        previousProperties['VpcSecurityGroupIds']
      )
    ) {
      await this.waitForSecurityGroupsApplied(
        physicalId,
        logicalId,
        (declaresVpcSgIds ? vpcSgIds : undefined) ?? []
      );
      for (const member of described?.DBClusterMembers ?? []) {
        if (member.DBInstanceIdentifier) {
          await this.waitForMemberAfterClusterChange(
            member.DBInstanceIdentifier,
            logicalId,
            SECURITY_GROUP_CHANGE_MEMBER_STATUSES,
            'VPC security groups'
          );
        }
      }
    }

    if (described?.DBClusterArn) {
      await applyDocDBTagDiff(
        this.getClient(),
        this.logger,
        described.DBClusterArn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags']
      );
    }

    const keptWarning = keptOnRemovalWarning(
      DOCDB_CLUSTER_KEPT_ON_REMOVAL,
      properties,
      previousProperties,
      context,
      logicalId,
      resourceType
    );
    if (keptWarning !== undefined) this.logger.warn(keptWarning);
    const unmeasuredWarning = keptOnRemovalWarning(
      DOCDB_CLUSTER_UNMEASURED_ON_REMOVAL,
      properties,
      previousProperties,
      context,
      logicalId,
      resourceType,
      false
    );
    if (unmeasuredWarning !== undefined) this.logger.warn(unmeasuredWarning);
    if (credentials.heldWarning !== undefined) this.logger.warn(credentials.heldWarning);

    return {
      physicalId,
      wasReplaced: false,
      ...keptFields(resourceType, properties, context?.desiredFromAwsReadback),
      attributes: clusterAttributes(
        noWait && portChanged && described !== undefined
          ? { ...described, Port: portToSend }
          : described
      ),
      ...((credentials.effectiveProperties !== undefined || globalClusterPlan.kind === 'keep') && {
        effectiveProperties:
          globalClusterPlan.kind === 'keep'
            ? withRecordedGlobalCluster(
                credentials.effectiveProperties ?? properties,
                previousProperties
              )
            : credentials.effectiveProperties,
      }),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    if (error instanceof GlobalClusterDetachError) {
      throw markNonRetryable(
        new ProvisioningError(
          `Failed to update DocDB DBCluster ${logicalId}: ${error.message}`,
          resourceType,
          logicalId,
          physicalId,
          error
        )
      );
    }
    const cause = error instanceof Error ? error : undefined;
    const detachedNote =
      detachedFrom !== undefined
        ? ' (it was already detached from its global cluster, and stays a standalone cluster)'
        : '';
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update DocDB DBCluster ${logicalId}: ${text}${detachedNote}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/**
 * Removal or `""` detaches; a template add/change fails unless already in the target. A
 * state-borne removal keeps a live membership: detach is irreversible.
 */
export async function planGlobalClusterUpdate(
  this: DocDBProvider,
  physicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  origin: { stateBorne: boolean; physicalId?: string },
  fromReadback: boolean
): Promise<GlobalClusterUpdate> {
  const desired = properties['GlobalClusterIdentifier'];
  if (fromReadback && desired === undefined) {
    return previousProperties['GlobalClusterIdentifier'] !== undefined
      ? { kind: 'keep' }
      : { kind: 'none' };
  }
  const readable = readableGlobalClusterId(desired);
  const desiredId = docdbGlobalClusterId(desired);
  const previousId = docdbGlobalClusterId(previousProperties['GlobalClusterIdentifier']);
  if (readable && desiredId === previousId) return { kind: 'none' };
  if (fromReadback && readable && desiredId !== undefined) {
    if (
      previousId !== undefined &&
      globalClusterIdOf(desiredId) === globalClusterIdOf(previousId)
    ) {
      return { kind: 'none' };
    }
    this.refuseBlock(logicalId, resourceType, physicalId, GLOBAL_CLUSTER_REVERT_REFUSED);
  }
  if (readable && desiredId === undefined && previousId !== undefined) {
    if (origin.stateBorne) {
      // Record only a membership the live cluster shows; a false one would disable the next
      // deploy's refusal.
      const member = await this.liveGlobalClusterMatches(physicalId, previousId);
      if (member === undefined) {
        this.logger.warn(
          safeMsg`${logicalId} (${resourceType}): the cluster's membership of global cluster ${previousId} could not be read, so the record treats it as absent; if it is still a member, a later destroy may need aws docdb remove-from-global-cluster first.`
        );
      }
      if (member !== true) return { kind: 'none' };
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): the restored state has no GlobalClusterIdentifier, but cdkd did not add the cluster to global cluster ${previousId} (it was already a member), so it leaves it there.`
      );
      return { kind: 'keep' };
    }
    return { kind: 'detach', globalClusterId: previousId };
  }
  if (readable && (await this.liveGlobalClusterMatches(physicalId, desiredId)) === true) {
    return { kind: 'none' };
  }
  // cfn-verdict: docdb-global-cluster-identifier-change (dated in scripts/cfn-verdicts.ts, #8006)
  const text = readable
    ? 'Changing GlobalClusterIdentifier to a different global cluster is not supported unless the cluster is already part of the target global cluster (CloudFormation refuses it too). To join a different global cluster, replace the cluster, for example with a new DBClusterIdentifier'
    : 'GlobalClusterIdentifier is not a string';
  if (!origin.stateBorne) this.refuseBlock(logicalId, resourceType, physicalId, text);
  this.logger.warn(
    safeMsg`${logicalId} (${resourceType}): ${text}; the cluster keeps its current global cluster membership.`
  );
  return { kind: 'keep' };
}

export async function liveGlobalClusterMatches(
  this: DocDBProvider,
  physicalId: string,
  desiredId: string | undefined
): Promise<boolean | undefined> {
  try {
    const arn = (await this.describeDBCluster(physicalId))?.DBClusterArn;
    if (typeof arn !== 'string' || arn === '') return undefined;
    return (await readDocDBGlobalClusterOf.call(this, arn)) === desiredId;
  } catch (error) {
    this.logger.debug(
      safeMsg`Could not read a DocDB cluster's global cluster membership: ${describeAwsFailure(error).summary}`
    );
    return undefined;
  }
}

/**
 * A malformed log list on UPDATE stays refused even for state bags: read as empty it would disable
 * every log.
 */
export function readClusterBlocks(
  this: DocDBProvider,
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  origin: { stateBorne: boolean; physicalId?: string },
  creating: boolean
): {
  logTypes: string[] | undefined;
  scaling: { MinCapacity: number; MaxCapacity: number } | null | undefined;
} {
  const leaveOut = (key: string): void => {
    this.logger.warn(
      safeMsg`${logicalId} (${resourceType}): the recorded ${key} is unusable, so it is not sent.`
    );
  };
  const rawLogs = properties['EnableCloudwatchLogsExports'];
  let logTypes = rawLogs == null ? undefined : docdbStringList(rawLogs);
  if (rawLogs != null && logTypes === undefined) {
    if (!(creating && origin.stateBorne)) {
      this.refuseBlock(
        logicalId,
        resourceType,
        origin.physicalId,
        'EnableCloudwatchLogsExports must be a list of strings'
      );
    }
    leaveOut('EnableCloudwatchLogsExports');
    logTypes = undefined;
  }
  const scaling = docdbServerlessScaling(properties['ServerlessV2ScalingConfiguration']);
  if (scaling === null) {
    if (!origin.stateBorne) {
      this.refuseBlock(
        logicalId,
        resourceType,
        origin.physicalId,
        'ServerlessV2ScalingConfiguration must be an object with both a numeric MinCapacity and a numeric MaxCapacity'
      );
    }
    leaveOut('ServerlessV2ScalingConfiguration');
  }
  return { logTypes, scaling };
}

export async function planMasterCredentials(
  this: DocDBProvider,
  physicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  context: UpdateContext | undefined,
  origin: { stateBorne: boolean; physicalId?: string }
): Promise<{
  managed: boolean | undefined;
  secretKmsKey: string | undefined;
  password: string | undefined;
  heldWarning: string | undefined;
  effectiveProperties?: Record<string, unknown>;
}> {
  const managed = this.readBooleanProperty(
    'ManageMasterUserPassword',
    properties,
    resourceType,
    logicalId,
    origin
  );
  const changedPassword = masterUserPasswordToSend(properties, previousProperties, context);
  // A failed update may not have switched the mode it attempted: read it, as for no record.
  const recordedFlag =
    context?.previousIsAttempted === undefined
      ? coerceCfnBoolean(previousProperties['ManageMasterUserPassword'])
      : undefined;
  const key = properties['MasterUserSecretKmsKeyId'] as string | undefined;
  const recordedKey = previousProperties['MasterUserSecretKmsKeyId'] as string | undefined;
  let managedSide = recordedFlag ?? false;
  let keyChange = key != null && !sameKmsKey(key, recordedKey);
  if (
    recordedFlag === undefined &&
    (changedPassword !== undefined || managed !== undefined || keyChange)
  ) {
    const secret = (await this.describeDBCluster(physicalId))?.MasterUserSecret;
    managedSide = secret !== undefined;
    if (recordedKey === undefined && secret?.KmsKeyId !== undefined && key != null) {
      keyChange = !sameKmsKey(key, secret.KmsKeyId) && !kmsKeyText(key).startsWith('alias/');
    }
  }
  const leaving = managed === false && managedSide;
  const declared = properties['MasterUserPassword'];
  const declaredUsable =
    typeof declared === 'string' &&
    declared !== SECRET_MASK &&
    dynamicReferenceTokens(declared).length === 0;
  const passwordToSend = leaving ? declared : changedPassword;
  const mustBeUsable = leaving || context?.previousIsAttempted !== undefined;
  const password =
    mustBeUsable && !declaredUsable ? undefined : (passwordToSend as string | undefined);
  const modeChange = managed !== undefined && managed !== managedSide;
  if (context?.desiredFromAwsReadback === true && modeChange) {
    return {
      managed: undefined,
      secretKmsKey: undefined,
      password: undefined,
      heldWarning: safeMsg`${logicalId} (${resourceType}): cdkd drift --revert does not change ManageMasterUserPassword, so it is left as it is. Declare it in the template and deploy to change it.`,
    };
  }
  if (origin.stateBorne && leaving && password === undefined) {
    return {
      managed: undefined,
      secretKmsKey: undefined,
      password: undefined,
      heldWarning: safeMsg`${logicalId} (${resourceType}): ManageMasterUserPassword stays true: turning it off needs a MasterUserPassword, which the restored state does not hold. Declare both in the template and deploy.`,
      // The record says what AWS holds, so a later `false` is still a change.
      effectiveProperties: { ...properties, ManageMasterUserPassword: true },
    };
  }
  // Send the KMS key only when turning management on or when the key changes while it is on (AWS
  // answers that change itself), never beside `false`.
  const sendKey =
    key != null && ((modeChange && managed === true) || (keyChange && (managed ?? managedSide)));
  return {
    managed: modeChange || sendKey ? managed : undefined,
    secretKmsKey: sendKey ? key : undefined,
    password: this.passwordBesideManaged(
      managed,
      managed === undefined && managedSide,
      password,
      resourceType,
      logicalId,
      origin
    ),
    heldWarning: undefined,
  };
}
