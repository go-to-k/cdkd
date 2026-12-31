import { engineUpgradeApplied, isMajorEngineChange } from '../db-transition.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { ModifyDBClusterCommand, type ModifyDBClusterCommandInput } from '@aws-sdk/client-rds';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import { modifyDbInstanceWhenAvailable } from '../db-instance-modify-retry.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { clearOnUpdateRemoval } from '../../update-removal.js';
import { associatedRoleList } from '../db-associated-roles.js';
import type { RDSProvider } from '../rds-provider.js';
import { dbClusterAttributes } from './cluster-attributes.js';
import {
  masterUserPasswordToSend,
  masterCredentialSettingsChanged,
  managedPasswordSettingRides,
  passwordAuthenticationCompanion,
  passwordAuthenticationMissingText,
  masterUserAuthenticationTypeToSend,
  managedPasswordOnRemoval,
} from './master-credentials.js';
import {
  numberOrUndefined,
  desiredLogExports,
  logExportsDelta,
  logExportsApplied,
} from './instance-members.js';
import {
  type ServerlessV2ScalingProps,
  serverlessV2ScalingToSend,
  clusterModifyBackfillMembers,
  clusterModifyMultiAzMembers,
  withHeldStorage,
  multiAzAppliedProbe,
  clusterSizeValue,
  usableClusterSize,
  malformedInstanceClass,
  usableInstanceClass,
  clusterModifyScalarMembers,
  backtrackWindowValue,
  localWriteForwardingFlag,
  localWriteForwardingToSend,
  localWriteForwardingApplied,
  globalWriteForwardingFlag,
  globalWriteForwardingApplied,
  usableGlobalWriteForwarding,
  retentionPeriodValue,
  clusterHttpEndpointAction,
  withPreviousValues,
  usableHttpEndpoint,
  usableRetentionPeriod,
  usableBacktrackWindow,
  usableLocalWriteForwarding,
  usableAvailabilityZones,
  clusterEngineVersionChanged,
  clusterInstanceParameterGroupToSend,
  SECURITY_GROUP_CHANGE_MEMBER_STATUSES,
  PORT_CHANGE_MEMBER_STATUSES,
  clusterPortToSend,
  isClusterBusyRefusal,
} from './cluster-members.js';
import {
  liveGlobalClusterMembership,
  restoredOutsideGlobalCluster,
} from './cluster-global-membership.js';
import {
  CLUSTER_NETWORKING_KEYS,
  clusterNetworkingApplied,
  clusterNetworkingCombinationRefusal,
  clusterNetworkingMalformed,
  clusterNetworkingModifyMembers,
  clusterNetworkingRemovalWarning,
  networkingFlag,
  usableNetworkingFlag,
} from './cluster-networking.js';
import {
  securityGroupListChanged,
  GlobalClusterDetachError,
  usableGlobalClusterId,
  readableGlobalClusterId,
  recordedGlobalClusterIdentifier,
  replicationSourceOf,
  GLOBAL_CLUSTER_CHANGE_REFUSED,
  type GlobalClusterUpdate,
} from './shared.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { innerWaitCapMs } from '../../slow-cc-operation-timeouts.js';
import { recordedExpressWriterId } from './express-writer.js';
import { isRestoredRecord, recordedCreateOnlyDropsOf } from './cluster-restore.js';
import {
  GLOBAL_CLUSTER_REVERT_REFUSED,
  refuseUnrestorableRevert,
} from './cluster-revert-refusals.js';
import { refuseManagedPasswordOffRevert } from './instance-revert-refusals.js';
import { keptFields } from '../../kept-list-members.js';

export async function updateDBCluster(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating DBCluster ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const roles = this.desiredAssociatedRoles(properties, resourceType, logicalId, physicalId, false);
  const logExportConfig = logExportsDelta(
    desiredLogExports(properties, resourceType, logicalId, physicalId),
    previousProperties['EnableCloudwatchLogsExports']
  );
  const httpEndpointAction = clusterHttpEndpointAction(
    properties,
    previousProperties,
    resourceType,
    logicalId,
    physicalId,
    context
  );
  if (httpEndpointAction === 'skip') {
    this.logger.warn(
      safeMsg`DBCluster ${logicalId}: the replayed EnableHttpEndpoint is not true or false; the Data API setting is left as it is`
    );
  }
  if (httpEndpointAction === 'withheld') {
    this.logger.warn(
      safeMsg`DBCluster ${logicalId}: drift --revert does not turn the Data API (EnableHttpEndpoint) back on, because the template does not declare EnableHttpEndpoint: true; declare it and deploy, or turn the Data API on with aws rds enable-http-endpoint`
    );
  }
  let heldProperties = previousProperties;
  const skippedKeys: Array<readonly [string, (value: unknown) => boolean]> =
    httpEndpointAction === 'skip' || httpEndpointAction === 'withheld'
      ? [['EnableHttpEndpoint', usableHttpEndpoint]]
      : [];
  if (retentionPeriodValue(properties['PerformanceInsightsRetentionPeriod']) === 'malformed') {
    if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
      throw markNonRetryable(
        new ProvisioningError(
          `${resourceType} ${logicalId}: PerformanceInsightsRetentionPeriod must be a whole number of days`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    this.logger.warn(
      safeMsg`DBCluster ${logicalId}: the replayed PerformanceInsightsRetentionPeriod is not a whole number of days; the retention period is left as it is`
    );
    skippedKeys.push(['PerformanceInsightsRetentionPeriod', usableRetentionPeriod]);
  }
  if (!usableAvailabilityZones(properties['AvailabilityZones'])) {
    if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
      throw markNonRetryable(
        new ProvisioningError(
          `${resourceType} ${logicalId}: AvailabilityZones must be a list of Availability Zone names`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    this.logger.warn(
      safeMsg`DBCluster ${logicalId}: the replayed AvailabilityZones is not a list of Availability Zone names; the record keeps the previous list`
    );
    skippedKeys.push(['AvailabilityZones', usableAvailabilityZones]);
  }
  for (const [malformed, key, expected, usable] of [
    [
      backtrackWindowValue(properties['BacktrackWindow']) === 'malformed',
      'BacktrackWindow',
      'a whole number of seconds',
      usableBacktrackWindow,
    ],
    [
      localWriteForwardingFlag(properties['EnableLocalWriteForwarding']) === 'malformed',
      'EnableLocalWriteForwarding',
      'true or false',
      usableLocalWriteForwarding,
    ],
    [
      globalWriteForwardingFlag(properties['EnableGlobalWriteForwarding']) === 'malformed',
      'EnableGlobalWriteForwarding',
      'true or false',
      usableGlobalWriteForwarding,
    ],
    [
      malformedInstanceClass(properties['DBClusterInstanceClass']),
      'DBClusterInstanceClass',
      'a string',
      usableInstanceClass,
    ],
    [
      clusterSizeValue(properties['AllocatedStorage']) === 'malformed',
      'AllocatedStorage',
      'a whole number of GiB',
      usableClusterSize,
    ],
    [
      clusterSizeValue(properties['Iops']) === 'malformed',
      'Iops',
      'a whole number',
      usableClusterSize,
    ],
    [
      malformedInstanceClass(properties['DBInstanceParameterGroupName']),
      'DBInstanceParameterGroupName',
      'a string',
      usableInstanceClass,
    ],
    ...CLUSTER_NETWORKING_KEYS.map(
      (key) =>
        [
          networkingFlag(properties[key]) === 'malformed',
          key,
          'true or false',
          usableNetworkingFlag,
        ] as const
    ),
  ] as const) {
    if (!malformed) continue;
    if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
      throw markNonRetryable(
        new ProvisioningError(
          `${resourceType} ${logicalId}: ${key} must be ${expected}`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    this.logger.warn(
      safeMsg`DBCluster ${logicalId}: the replayed ${key} is not ${expected}; the setting is left as it is`
    );
    skippedKeys.push([key, usable]);
  }
  if (clusterNetworkingMalformed(properties)) {
    for (const key of CLUSTER_NETWORKING_KEYS) {
      if (!skippedKeys.some(([skipped]) => skipped === key)) {
        skippedKeys.push([key, usableNetworkingFlag]);
      }
    }
  }
  if (localWriteForwardingToSend(properties, previousProperties, context) === 'withheld') {
    this.logger.warn(
      safeMsg`DBCluster ${logicalId}: drift --revert does not turn local write forwarding (EnableLocalWriteForwarding) back on, because the template does not declare EnableLocalWriteForwarding: true; declare it and deploy, or turn it on with aws rds modify-db-cluster --enable-local-write-forwarding`
    );
    skippedKeys.push(['EnableLocalWriteForwarding', usableLocalWriteForwarding]);
  }
  const networkingRefusal =
    context?.replayingState === true || context?.desiredFromAwsReadback === true
      ? undefined
      : clusterNetworkingCombinationRefusal(properties, logicalId, {
          previousProperties,
          sent: clusterNetworkingModifyMembers(properties, previousProperties, context),
        });
  if (networkingRefusal !== undefined) {
    throw markNonRetryable(
      new ProvisioningError(networkingRefusal, resourceType, logicalId, physicalId)
    );
  }
  refuseUnrestorableRevert(
    properties,
    previousProperties,
    resourceType,
    logicalId,
    physicalId,
    context
  );
  if (context?.desiredFromAwsReadback === true) {
    refuseManagedPasswordOffRevert(properties, previousProperties, {
      resourceType,
      logicalId,
      physicalId,
    });
  }
  if (
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true &&
    readableGlobalClusterId(properties['ReplicationSourceIdentifier']) &&
    readableGlobalClusterId(previousProperties['ReplicationSourceIdentifier']) &&
    replicationSourceOf(properties) !== replicationSourceOf(previousProperties)
  ) {
    this.logger.warn(
      safeMsg`DBCluster ${logicalId}: an added, changed or removed ReplicationSourceIdentifier is not applied to the existing cluster, as in CloudFormation (ModifyDBCluster has no such member); to stop replicating, promote the cluster with aws rds promote-read-replica-db-cluster`
    );
  }

  let detachedFrom: string | undefined;
  try {
    // cfn-verdict: rds-cluster-global-cluster-id-change (dated in scripts/cfn-verdicts.ts, #8006)
    const globalClusterPlan = await planGlobalClusterUpdate.call(
      this,
      physicalId,
      properties,
      previousProperties,
      resourceType,
      logicalId,
      context
    );
    if (globalClusterPlan.kind === 'keep') {
      skippedKeys.push(['GlobalClusterIdentifier', usableGlobalClusterId]);
    }
    if (globalClusterPlan.kind === 'drop') {
      skippedKeys.push(['GlobalClusterIdentifier', () => false]);
    }
    const lifecycleSupport = this.engineLifecycleSupportToSend(
      'DB cluster',
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
    let authenticationType = masterUserAuthenticationTypeToSend(
      properties,
      previousProperties,
      context
    );
    let passwordCompanion = passwordAuthenticationCompanion(
      properties,
      previousProperties,
      authenticationType
    );
    if (passwordCompanion?.kind === 'missing' && context?.replayingState === true) {
      this.logger.warn(
        safeMsg`${logicalId}: the rollback leaves MasterUserAuthenticationType as it is, because the restored properties declare neither MasterUserPassword nor ManageMasterUserPassword: true, which RDS needs beside a switch to password`
      );
      authenticationType = undefined;
      passwordCompanion = undefined;
    }
    if (passwordCompanion?.kind === 'missing') {
      throw markNonRetryable(
        new ProvisioningError(
          passwordAuthenticationMissingText(resourceType, logicalId),
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    const vpcSgIds = await this.securityGroupsToSend(
      'DBCluster',
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
    const serverlessV2Config = properties['ServerlessV2ScalingConfiguration'] as
      | ServerlessV2ScalingProps
      | undefined;
    // ModifyDBCluster rejects an empty ServerlessV2ScalingConfiguration on non-serverless-v2
    // clusters.
    const hasServerlessV2 =
      serverlessV2Config !== undefined &&
      (serverlessV2Config.MinCapacity !== undefined ||
        serverlessV2Config.MaxCapacity !== undefined ||
        serverlessV2Config.SecondsUntilAutoPause !== undefined);

    const masterUserSecret = properties['MasterUserSecret'] as { KmsKeyId?: string } | undefined;
    const sendCredentialSettings = masterCredentialSettingsChanged(
      properties,
      previousProperties,
      context
    );
    const sendManagedPasswordSetting = managedPasswordSettingRides(
      sendCredentialSettings,
      authenticationType
    );

    // ModifyDBCluster treats an absent field as no change; reset a removed property only where
    // CloudFormation does.
    const manageMasterUserPasswordOff = managedPasswordOnRemoval(properties, previousProperties);
    const portToSend = clusterPortToSend(properties, previousProperties);
    const engineVersionChanged = clusterEngineVersionChanged(
      properties,
      previousProperties,
      context
    );
    // An unrecorded old version counts as major: leaving an unchanged list out is refused by nothing.
    const majorUpgrade =
      engineVersionChanged &&
      (previousProperties['EngineVersion'] == null ||
        isMajorEngineChange(
          previousProperties['EngineVersion'],
          properties['EngineVersion'],
          properties['Engine']
        ));
    const instanceParameterGroup = clusterInstanceParameterGroupToSend(
      properties,
      previousProperties,
      engineVersionChanged,
      context
    );
    const scalarMembers = clusterModifyScalarMembers(properties, previousProperties, context);
    const networkingMembers = clusterNetworkingModifyMembers(
      properties,
      previousProperties,
      context
    );
    heldProperties = await withHeldStorage(properties, previousProperties, context, async () => {
      const cluster = await this.describeDBCluster(physicalId);
      return (
        Math.max(
          cluster?.AllocatedStorage ?? 0,
          cluster?.PendingModifiedValues?.AllocatedStorage ?? 0
        ) || undefined
      );
    });
    const multiAzMembers = clusterModifyMultiAzMembers(
      properties,
      heldProperties,
      context,
      (desired, previous) => {
        this.logger.warn(
          safeMsg`DBCluster ${logicalId}: AllocatedStorage stays at ${String(previous)} GiB rather than going back to ${String(desired)} GiB, because RDS cannot shrink storage`
        );
        skippedKeys.push(['AllocatedStorage', usableClusterSize]);
      }
    );
    // Detach before ModifyDBCluster and wait even under --no-wait: RDS refuses the modify until
    // the cluster is available.
    if (
      globalClusterPlan.kind === 'detach' &&
      !(await restoredOutsideGlobalCluster.call(
        this,
        previousProperties,
        physicalId,
        globalClusterPlan.globalClusterId,
        recordedCreateOnlyDropsOf(context)
      ))
    ) {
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
    const modifyInput: ModifyDBClusterCommandInput = {
      DBClusterIdentifier: physicalId,
      // Send EngineVersion only when changed: an unchanged one reads as a downgrade after an AWS
      // minor auto-upgrade.
      ...(engineVersionChanged && {
        EngineVersion: properties['EngineVersion'] as string,
        AllowMajorVersionUpgrade: true,
      }),
      ...(instanceParameterGroup !== undefined && {
        DBInstanceParameterGroupName: instanceParameterGroup,
      }),
      DeletionProtection: properties['DeletionProtection'] as boolean | undefined,
      BackupRetentionPeriod: clearOnUpdateRemoval(
        properties['BackupRetentionPeriod'] != null
          ? Number(properties['BackupRetentionPeriod'])
          : undefined,
        previousProperties['BackupRetentionPeriod'] != null
          ? Number(previousProperties['BackupRetentionPeriod'])
          : undefined,
        1
      ),
      // AWS refuses a security group list, even an unchanged one, in a major version upgrade.
      ...(vpcSgIds !== undefined &&
        (!majorUpgrade ||
          securityGroupListChanged(vpcSgIds, previousProperties['VpcSecurityGroupIds'])) && {
          VpcSecurityGroupIds: vpcSgIds,
        }),
      // Send only a changed password, or the declared one on a switch to password authentication:
      // any supplied password resets credentials.
      MasterUserPassword:
        masterUserPasswordToSend(properties, previousProperties, context) ??
        (passwordCompanion?.kind === 'password' ? passwordCompanion.password : undefined),
      Port: portToSend,
      ...(sendManagedPasswordSetting &&
        properties['ManageMasterUserPassword'] !== undefined && {
          ManageMasterUserPassword: properties['ManageMasterUserPassword'] as boolean,
        }),
      ...(manageMasterUserPasswordOff && { ManageMasterUserPassword: false }),
      ...((sendCredentialSettings || passwordCompanion?.kind === 'managed') &&
        masterUserSecret?.KmsKeyId !== undefined && {
          MasterUserSecretKmsKeyId: masterUserSecret.KmsKeyId,
        }),
      ...(properties['MonitoringRoleArn'] !== undefined && {
        MonitoringRoleArn: properties['MonitoringRoleArn'] as string,
      }),
      ...(properties['MonitoringInterval'] != null && {
        MonitoringInterval: Number(properties['MonitoringInterval']),
      }),
      EnableIAMDatabaseAuthentication: properties['EnableIAMDatabaseAuthentication'] as
        | boolean
        | undefined,
      ...(hasServerlessV2 && {
        ServerlessV2ScalingConfiguration: serverlessV2ScalingToSend(
          serverlessV2Config,
          previousProperties['ServerlessV2ScalingConfiguration'] as
            | ServerlessV2ScalingProps
            | undefined
        ),
      }),
      ...clusterModifyBackfillMembers(properties, previousProperties, context),
      ...scalarMembers,
      ...networkingMembers,
      ...multiAzMembers,
      ...(lifecycleSupport.value !== undefined && {
        EngineLifecycleSupport: lifecycleSupport.value,
      }),
      ...(authenticationType !== undefined && {
        MasterUserAuthenticationType: authenticationType,
      }),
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
      label: 'RDS DBCluster',
      subject: 'cluster',
      isRefusal: isClusterBusyRefusal,
      logicalId,
      onInterrupt: 'ends-on-interrupt',
      remainingMs: enclosingDeadlineRemainingMs(),
    });

    lifecycleSupport.warn();
    this.logger.debug(`Successfully updated DBCluster ${logicalId}`);

    // Port applies asynchronously: wait for it, then for members, or GetAtt reads the old port and
    // member modifies are refused.
    const noWait = process.env['CDKD_NO_WAIT'] === 'true';
    if (!noWait && majorUpgrade) {
      const upgraded = engineUpgradeApplied(logicalId, properties['EngineVersion']);
      // Stop inside the deadline: an upgrade AWS accepted and still runs is no failure.
      const until =
        Date.now() +
        Math.min(sdkWaitCapMs('AWS::RDS::DBCluster', 1_800_000), enclosingDeadlineRemainingMs()) -
        30_000;
      let late = false;
      await this.waitForClusterState(
        logicalId,
        physicalId,
        (cluster) => upgraded(cluster) || (late = Date.now() + 10_000 >= until),
        'engine upgrade'
      );
      if (late) {
        this.logger.warn(
          safeMsg`DBCluster ${logicalId}: the engine upgrade had not finished when cdkd stopped waiting; AWS accepted it and goes on with it`
        );
      }
    }
    const portChanged =
      portToSend !== undefined && portToSend !== numberOrUndefined(previousProperties['Port']);
    if (!noWait && portChanged) {
      await this.waitForClusterPortApplied(physicalId, logicalId, portToSend);
    }

    if (!noWait && logExportConfig !== undefined) {
      await this.waitForClusterState(
        logicalId,
        physicalId,
        (cluster) =>
          logExportsApplied(
            logExportConfig,
            cluster.EnabledCloudwatchLogsExports,
            cluster.PendingModifiedValues?.PendingCloudwatchLogsExports
          ),
        'CloudWatch Logs exports'
      );
    }

    const forwardingSent = scalarMembers.EnableLocalWriteForwarding;
    if (!noWait && forwardingSent !== undefined) {
      await this.waitForClusterState(
        logicalId,
        physicalId,
        (cluster) => localWriteForwardingApplied(cluster, forwardingSent),
        'local write forwarding setting'
      );
    }
    const globalForwardingSent = scalarMembers.EnableGlobalWriteForwarding;
    if (!noWait && globalForwardingSent !== undefined) {
      await this.waitForClusterState(
        logicalId,
        physicalId,
        globalWriteForwardingApplied,
        'global write forwarding setting'
      );
    }

    // BacktrackWindow applies after ModifyDBCluster returns and is not listed in pending modified
    // values.
    const backtrackSent = scalarMembers.BacktrackWindow;
    if (!noWait && backtrackSent !== undefined) {
      await this.waitForClusterState(
        logicalId,
        physicalId,
        (cluster) =>
          cluster.BacktrackWindow === undefined || cluster.BacktrackWindow === backtrackSent,
        'backtrack window'
      );
    }

    if (!noWait && Object.keys(multiAzMembers).length > 0) {
      await this.waitForClusterState(
        logicalId,
        physicalId,
        multiAzAppliedProbe(multiAzMembers, process.env['CDKD_FULL_WAIT'] === 'true'),
        'instance class or storage change',
        innerWaitCapMs('AWS::RDS::DBCluster', 'UPDATE', 0)
      );
    }

    const networkingRemoval = clusterNetworkingRemovalWarning(
      properties,
      previousProperties,
      context,
      logicalId
    );
    if (networkingRemoval !== undefined) this.logger.warn(networkingRemoval);

    if (!noWait && Object.keys(networkingMembers).length > 0) {
      const applied = clusterNetworkingApplied(networkingMembers);
      await this.waitForClusterState(logicalId, physicalId, applied, 'network mode change');
    }

    const described = await this.describeDBCluster(physicalId);

    // RDS refuses the Data API call while another change is in progress, so wait for available
    // even under --no-wait.
    if (httpEndpointAction === 'enable' || httpEndpointAction === 'disable') {
      const arn = described?.DBClusterArn;
      if (!arn) {
        throw new Error(
          `DescribeDBClusters did not report the cluster ARN, which ${httpEndpointAction === 'enable' ? 'EnableHttpEndpoint' : 'DisableHttpEndpoint'} needs`
        );
      }
      const enable = httpEndpointAction === 'enable';
      await this.sendHttpEndpointChange(logicalId, physicalId, arn, enable);
      if (!noWait) {
        await this.waitForClusterState(
          logicalId,
          physicalId,
          (cluster) => (cluster.HttpEndpointEnabled ?? false) === enable,
          'HTTP endpoint (Data API) setting'
        );
      }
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

    // A security group change moves members to modifying, which refuses their own modifies; wait
    // only when the list changed.
    if (!noWait && securityGroupListChanged(vpcSgIds, previousProperties['VpcSecurityGroupIds'])) {
      await this.waitForSecurityGroupsApplied(physicalId, logicalId, vpcSgIds ?? []);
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

    await this.applyAssociatedRoles(
      'cluster',
      logicalId,
      physicalId,
      roles,
      associatedRoleList(previousProperties['AssociatedRoles']) ?? [],
      context?.maskSecrets,
      context
    );

    if (described?.DBClusterArn) {
      await this.applyTagDiff(
        described.DBClusterArn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags']
      );
    }

    return {
      physicalId,
      wasReplaced: false,
      ...keptFields(resourceType, properties, context?.desiredFromAwsReadback),
      attributes: dbClusterAttributes(described, {
        // Under --no-wait the describe can still read the old port, so record the sent one.
        port: noWait && portChanged ? portToSend : undefined,
        // Carried over because this map replaces the record's attributes.
        expressWriterId: recordedExpressWriterId(context?.recordedAttributes),
      }),
      ...(skippedKeys.length > 0 && {
        effectiveProperties: withPreviousValues(properties, heldProperties, skippedKeys),
      }),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    if (error instanceof GlobalClusterDetachError) {
      throw markNonRetryable(
        new ProvisioningError(
          `Failed to update DBCluster ${logicalId}: ${error.message}`,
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
          `Failed to update DBCluster ${logicalId}: ${text}${detachedNote}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/** A state-borne bag never changes global membership: a detach is irreversible. */
export async function planGlobalClusterUpdate(
  this: RDSProvider,
  physicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  context: UpdateContext | undefined
): Promise<GlobalClusterUpdate> {
  const desired = properties['GlobalClusterIdentifier'];
  if (context?.desiredFromAwsReadback === true && desired === undefined) {
    return previousProperties['GlobalClusterIdentifier'] !== undefined
      ? { kind: 'keep' }
      : { kind: 'none' };
  }
  const mask = maskerOrIdentity(context?.maskSecrets);
  const stateBorne = context?.replayingState === true || context?.desiredFromAwsReadback === true;
  const readable = readableGlobalClusterId(desired);
  const desiredId = recordedGlobalClusterIdentifier(properties);
  const previousId = recordedGlobalClusterIdentifier(previousProperties);
  if (readable && desiredId === previousId) {
    if (!stateBorne || desiredId === undefined) return { kind: 'none' };
    if (context?.desiredFromAwsReadback === true) return { kind: 'none' };
    const live = await liveGlobalClusterMembership.call(this, physicalId, desiredId);
    if (live.kind !== 'answered' || live.member) return { kind: 'none' };
    // A restored cluster never joined: dropping the key would make the next deploy an add, which
    // is refused.
    if (isRestoredRecord(previousProperties, recordedCreateOnlyDropsOf(context))) {
      return { kind: 'none' };
    }
    this.logger.warn(
      mask(
        safeMsg`${logicalId} (${resourceType}): the cluster is no longer a member of global cluster ${desiredId}, so the record drops GlobalClusterIdentifier.`
      )
    );
    return { kind: 'drop' };
  }
  if (readable && desiredId === undefined && previousId !== undefined) {
    if (!stateBorne) return { kind: 'detach', globalClusterId: previousId };
    const live = await liveGlobalClusterMembership.call(this, physicalId, previousId);
    if (live.kind !== 'answered' || live.member) {
      this.logger.warn(
        mask(
          safeMsg`${logicalId} (${resourceType}): the restored state has no GlobalClusterIdentifier; cdkd never detaches on a restore, so the cluster stays wherever it is${live.kind === 'answered' ? safeMsg` (a member of global cluster ${previousId})` : ''}. A destroy is refused while it is a member: detach it first with aws rds remove-from-global-cluster.`
        )
      );
    }
    return { kind: 'none' };
  }
  let unreadable = '';
  if (readable) {
    const live = await liveGlobalClusterMembership.call(this, physicalId, desiredId);
    if (live.kind === 'answered' && live.member) return { kind: 'none' };
    if (live.kind === 'unreadable') {
      unreadable = ` (cdkd could not read the cluster's global cluster membership: ${live.summary})`;
    }
  }
  if (!stateBorne || (context?.desiredFromAwsReadback === true && readable)) {
    throw markNonRetryable(
      new ProvisioningError(
        `${resourceType} ${logicalId}: ${readable ? (stateBorne ? GLOBAL_CLUSTER_REVERT_REFUSED : GLOBAL_CLUSTER_CHANGE_REFUSED) : 'GlobalClusterIdentifier must be a string'}${unreadable}`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  this.logger.warn(
    mask(
      readable
        ? safeMsg`${logicalId} (${resourceType}): the restored state names global cluster ${desiredId ?? ''}, but cdkd never adds an existing cluster to a global cluster, so it keeps its current membership.`
        : safeMsg`${logicalId} (${resourceType}): the restored GlobalClusterIdentifier is not a string; the cluster keeps its current membership.`
    )
  );
  return { kind: 'keep' };
}
