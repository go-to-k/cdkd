import type { NeptuneProvider } from '../neptune-provider.js';
import { engineUpgradeApplied, replayStaysOnNewMajor } from '../db-transition.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import {
  ModifyDBClusterCommand,
  DescribeDBSubnetGroupsCommand,
  AddRoleToDBClusterCommand,
  DBClusterRoleAlreadyExistsFault,
  RemoveRoleFromDBClusterCommand,
  type ModifyDBClusterCommandInput,
} from '@aws-sdk/client-neptune';
import { DescribeSecurityGroupsCommand } from '@aws-sdk/client-ec2';
import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { markNonRetryable, markRedactedCause } from '../../../deployment/retryable-errors.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { removedTemplateKeys } from '../../update-removal.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { unrestorableZones, zonesRevertRefusal } from '../docdb/cluster-drift.js';
import {
  isModifyNotAvailableRefusal,
  modifyDbInstanceWhenAvailable,
} from '../db-instance-modify-retry.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { coerceCfnBoolean, configBooleanRefusal } from '../../config-shape.js';
import {
  associatedRoleArns,
  associatedRoleKey,
  associatedRoleList,
  isRoleCallNotAvailableRefusal,
  planAssociatedRoleChanges,
  type AssociatedRole,
} from '../db-associated-roles.js';
import {
  CLUSTER_KEPT_ON_REMOVAL,
  CLUSTER_MODIFY_KEYS,
  CLUSTER_AVAILABLE_MAX_WAIT_MS,
  CLUSTER_UNMEASURED_ON_REMOVAL,
  DEADLINE_MARGIN_MS,
  ROLE_AVAILABLE_MAX_WAIT_MS,
  clusterAttributes,
  isMajorEngineChange,
  logExportChange,
  markChangedUnsettled,
  securityGroupListChanged,
  sentOnUpdate,
  serverlessScalingToSend,
  stringList,
} from './shared.js';
import { keptFields } from '../../kept-list-members.js';
import { acceptingOwnReplay } from '../ambiguous-create.js';

export async function updateDBCluster(
  this: NeptuneProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating Neptune DBCluster ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const zones = unrestorableZones(properties, previousProperties, context);
  if (zones.length > 0) {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`Neptune DBCluster ${logicalId}: ${zonesRevertRefusal(zones)}; nothing was changed.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const { roles, logTypes, scaling } = this.readClusterBlocks(properties, resourceType, logicalId, {
    creating: false,
    stateBorne: context?.replayingState === true || context?.desiredFromAwsReadback === true,
    physicalId,
  });
  const logExportConfig = logExportChange(
    logTypes,
    stringList(previousProperties['EnableCloudwatchLogsExports']) ?? []
  );

  try {
    // AWS refuses a major EngineVersion change without AllowMajorVersionUpgrade; the schema has no
    // such flag, so the new version implies it.
    const unrecorded = (key: string): boolean =>
      properties[key] != null && previousProperties[key] == null;
    // Neptune has no downgrade: send the version only when it changed (AWS may run a newer one than
    // the record after an auto upgrade or a rollback), and never on a rollback replay.
    const engineVersion =
      context?.replayingState === true ||
      previousProperties['EngineVersion'] === properties['EngineVersion']
        ? undefined
        : (properties['EngineVersion'] as string | undefined);
    const live =
      unrecorded('EngineVersion') ||
      unrecorded('NetworkType') ||
      logExportConfig?.EnableLogTypes !== undefined
        ? await this.describeDBCluster(physicalId)
        : undefined;
    const majorUpgrade = isMajorEngineChange(
      previousProperties['EngineVersion'] ?? live?.EngineVersion,
      engineVersion
    );
    const networkType = properties['NetworkType'] as string | undefined;
    const networkChange =
      networkType != null &&
      networkType !== (previousProperties['NetworkType'] ?? live?.NetworkType);
    markChangedUnsettled(CLUSTER_MODIFY_KEYS, properties, previousProperties, context);
    const send = sentOnUpdate(properties, previousProperties);
    const vpcSgIds = await this.dbClusterSecurityGroupsToSend(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
    const modifyInput: ModifyDBClusterCommandInput = {
      DBClusterIdentifier: physicalId,
      ...(engineVersion != null && { EngineVersion: engineVersion }),
      DeletionProtection: properties['DeletionProtection'] as boolean | undefined,
      BackupRetentionPeriod:
        properties['BackupRetentionPeriod'] != null
          ? Number(properties['BackupRetentionPeriod'])
          : undefined,
      PreferredBackupWindow: send('PreferredBackupWindow') as string | undefined,
      PreferredMaintenanceWindow: send('PreferredMaintenanceWindow') as string | undefined,
      ...(!replayStaysOnNewMajor(properties, previousProperties, context) && {
        DBClusterParameterGroupName: properties['DBClusterParameterGroupName'] as
          | string
          | undefined,
      }),
      EnableIAMDatabaseAuthentication: properties['IamAuthEnabled'] as boolean | undefined,
      // AWS refuses a security group list, even an unchanged one, in a major version upgrade.
      ...(vpcSgIds !== undefined &&
        (!majorUpgrade ||
          securityGroupListChanged(vpcSgIds, previousProperties['VpcSecurityGroupIds'])) && {
          VpcSecurityGroupIds: vpcSgIds,
        }),
      Port:
        properties['DBPort'] != null
          ? Number(properties['DBPort'])
          : properties['Port'] != null
            ? Number(properties['Port'])
            : undefined,
      CopyTagsToSnapshot: properties['CopyTagsToSnapshot'] as boolean | undefined,
      // Send NetworkType only on a change: re-sending it asks AWS for a network change.
      ...(networkChange && { NetworkType: networkType }),
      ...(scaling != null && { ServerlessV2ScalingConfiguration: scaling }),
      ...(logExportConfig !== undefined && {
        CloudwatchLogsExportConfiguration: logExportConfig,
      }),
      ...(majorUpgrade && { AllowMajorVersionUpgrade: true }),
      ...(majorUpgrade &&
        properties['DBInstanceParameterGroupName'] != null && {
          DBInstanceParameterGroupName: properties['DBInstanceParameterGroupName'] as string,
        }),
      ApplyImmediately: true,
    };
    await modifyDbInstanceWhenAvailable({
      send: () => this.getClient().send(new ModifyDBClusterCommand(modifyInput)),
      readStatus: async () => (await this.describeDBCluster(physicalId))?.Status,
      sleep: (ms) => this.sleep(ms),
      logger: this.logger,
      label: 'Neptune DBCluster',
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

    this.logger.debug(`Successfully updated Neptune DBCluster ${logicalId}`);
    const described = await this.describeDBCluster(physicalId);

    // Before the log exports: AWS applies nothing else while it upgrades.
    if (majorUpgrade && process.env['CDKD_NO_WAIT'] !== 'true') {
      const upgraded = engineUpgradeApplied(logicalId, engineVersion);
      upgraded(described);
      await this.waitForApplied(
        logicalId,
        'EngineVersion',
        async () => upgraded(await this.describeDBCluster(physicalId)),
        sdkWaitCapMs('AWS::Neptune::DBCluster', CLUSTER_AVAILABLE_MAX_WAIT_MS)
      );
    }

    if (logExportConfig !== undefined && process.env['CDKD_NO_WAIT'] !== 'true') {
      const { EnableLogTypes: enabled = [], DisableLogTypes: disabled = [] } = logExportConfig;
      await this.waitForApplied(logicalId, 'EnableCloudwatchLogsExports', async () => {
        const live = (await this.describeDBCluster(physicalId))?.EnabledCloudwatchLogsExports;
        return (
          enabled.every((type) => live?.includes(type)) &&
          !disabled.some((type) => live?.includes(type))
        );
      });
    }

    if (networkChange && process.env['CDKD_NO_WAIT'] !== 'true') {
      await this.waitForApplied(
        logicalId,
        'NetworkType',
        async () => (await this.describeDBCluster(physicalId))?.NetworkType === networkType
      );
    }

    await this.applyClusterRoles(
      logicalId,
      physicalId,
      roles,
      associatedRoleList(previousProperties['AssociatedRoles']) ?? [],
      context?.maskSecrets,
      context
    );

    // A security group change puts member instances into `modifying`, which refuses their own
    // Modify; wait, but only if the list changed.
    if (
      process.env['CDKD_NO_WAIT'] !== 'true' &&
      securityGroupListChanged(vpcSgIds, previousProperties['VpcSecurityGroupIds'])
    ) {
      await this.waitForSecurityGroupsApplied(physicalId, logicalId, vpcSgIds ?? []);
      for (const member of described?.DBClusterMembers ?? []) {
        if (member.DBInstanceIdentifier) {
          await this.waitForMemberAfterSecurityGroupChange(member.DBInstanceIdentifier, logicalId);
        }
      }
    }

    if (described?.DBClusterArn) {
      markChangedUnsettled(['Tags'], properties, previousProperties, context);
      await this.applyTagDiff(
        described.DBClusterArn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags']
      );
    }

    this.warnKeptRemovals(
      logicalId,
      resourceType,
      properties,
      previousProperties,
      CLUSTER_KEPT_ON_REMOVAL,
      context
    );
    this.warnKeptRemovals(
      logicalId,
      resourceType,
      properties,
      previousProperties,
      CLUSTER_UNMEASURED_ON_REMOVAL,
      context,
      false
    );

    return {
      physicalId,
      wasReplaced: false,
      attributes: clusterAttributes(described),
      ...keptFields(resourceType, properties, context?.desiredFromAwsReadback),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Neptune DBCluster ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/**
 * A malformed list is refused on UPDATE even from state: read as empty, it would detach every role
 * or disable every log.
 */
export function readClusterBlocks(
  this: NeptuneProvider,
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  origin: { creating: boolean; stateBorne: boolean; physicalId?: string }
): {
  roles: AssociatedRole[];
  logTypes: string[];
  scaling: { MinCapacity: number; MaxCapacity: number } | null | undefined;
} {
  const refuse = (key: string, expected: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`Neptune DBCluster ${logicalId}: ${key} must be ${expected}; nothing was changed.`,
        resourceType,
        logicalId,
        origin.physicalId
      )
    );
  };
  const leaveOut = (key: string): void => {
    this.logger.warn(
      safeMsg`${logicalId} (${resourceType}): the recorded ${key} is unusable, so it is not sent.`
    );
  };
  const unusableList = (key: string, expected: string): string[] & AssociatedRole[] => {
    if (!(origin.creating && origin.stateBorne)) return refuse(key, expected);
    leaveOut(key);
    return [];
  };
  const roles =
    associatedRoleList(properties['AssociatedRoles']) ??
    unusableList('AssociatedRoles', 'a list of objects with a RoleArn');
  const logTypes =
    stringList(properties['EnableCloudwatchLogsExports']) ??
    unusableList('EnableCloudwatchLogsExports', 'a list of strings');
  const scaling = serverlessScalingToSend(properties['ServerlessScalingConfiguration']);
  if (scaling === null) {
    if (!origin.stateBorne) {
      return refuse(
        'ServerlessScalingConfiguration',
        'an object with both a numeric MinCapacity and a numeric MaxCapacity'
      );
    }
    leaveOut('ServerlessScalingConfiguration');
  }
  return { roles, logTypes, scaling };
}

/** Neither role attach nor detach is idempotent, so plan against the live list. */
export async function applyClusterRoles(
  this: NeptuneProvider,
  logicalId: string,
  physicalId: string,
  desired: readonly AssociatedRole[],
  previous: readonly AssociatedRole[],
  mask: ((text: string) => string) | undefined,
  marks: Pick<UpdateContext, 'markUnsettled' | 'markAttempted'> | undefined
): Promise<void> {
  const candidates = planAssociatedRoleChanges(desired, previous);
  if (candidates.toAdd.length === 0 && candidates.toRemove.length === 0) return;

  // The resource deadline does not cancel this operation: a wait that outlives it would attach
  // after the engine gave up.
  const waitBudgetMs = Math.min(
    ROLE_AVAILABLE_MAX_WAIT_MS,
    enclosingDeadlineRemainingMs() - DEADLINE_MARGIN_MS
  );
  if (waitBudgetMs <= 0) {
    throw new Error(
      'the resource timeout leaves no more time to change the roles of the cluster; re-run the deploy, or with a longer --resource-timeout'
    );
  }
  await this.waitForClusterAvailable(logicalId, physicalId, 'changing its roles', waitBudgetMs);
  const cluster = await this.describeDBCluster(physicalId);
  if (cluster === undefined) {
    throw new Error(
      'DescribeDBClusters returned no cluster while planning its role changes; no role was attached or detached'
    );
  }
  const { toAdd, toRemove } = planAssociatedRoleChanges(
    desired,
    previous,
    cluster.AssociatedRoles ?? []
  );
  if (toAdd.length === 0 && toRemove.length === 0) return;
  marks?.markUnsettled?.('AssociatedRoles');
  const whenAvailable = (send: () => Promise<unknown>): Promise<void> =>
    modifyDbInstanceWhenAvailable({
      send,
      readStatus: async () => (await this.describeDBCluster(physicalId))?.Status,
      sleep: (ms) => this.sleep(ms),
      logger: this.logger,
      label: 'Neptune DBCluster',
      subject: 'cluster',
      isRefusal: (error) =>
        isRoleCallNotAvailableRefusal(error) || isModifyNotAvailableRefusal(error),
      logicalId,
      onInterrupt: 'ends-on-interrupt',
      remainingMs: enclosingDeadlineRemainingMs(),
    });
  for (const role of toRemove) {
    // Mark before the call, unlike an attach: a detach AWS applied can still throw.
    marks?.markAttempted?.('AssociatedRoles', [associatedRoleKey(role)]);
    throwIfDeadlineExpired();
    await whenAvailable(() =>
      this.getClient().send(
        new RemoveRoleFromDBClusterCommand({ DBClusterIdentifier: physicalId, ...role })
      )
    );
  }
  for (const role of toAdd) {
    throwIfDeadlineExpired();
    await whenAvailable(() =>
      acceptingOwnReplay(
        new AddRoleToDBClusterCommand({ DBClusterIdentifier: physicalId, ...role }),
        (command) => this.getClient().send(command),
        (error) => error instanceof DBClusterRoleAlreadyExistsFault
      )
    );
    marks?.markAttempted?.('AssociatedRoles', [associatedRoleKey(role)]);
  }
  if (process.env['CDKD_NO_WAIT'] !== 'true') {
    await this.waitForClusterRolesSettled(
      logicalId,
      physicalId,
      new Set(toAdd.map(associatedRoleKey)),
      new Set(toRemove.map(associatedRoleKey)),
      mask
    );
  }
}

/** A pending or INVALID role only warns: a throw from create() would strand the cluster. */
export async function waitForClusterRolesSettled(
  this: NeptuneProvider,
  logicalId: string,
  physicalId: string,
  attached: ReadonlySet<string>,
  detached: ReadonlySet<string>,
  mask: ((text: string) => string) | undefined
): Promise<void> {
  const shown = (keys: readonly string[]): string =>
    maskerOrIdentity(mask)(associatedRoleArns(keys));
  let unsettled: string[] = [];
  const settled = await this.pollUntilSettled(async () => {
    const roles = (await this.describeDBCluster(physicalId))?.AssociatedRoles ?? [];
    const byKey = new Map(roles.map((role) => [associatedRoleKey(role), role]));
    unsettled = [
      ...[...attached].filter((key) => (byKey.get(key)?.Status ?? 'PENDING') === 'PENDING'),
      ...[...detached].filter((key) => byKey.has(key)),
    ];
    if (unsettled.length > 0) return false;
    const invalid = [...attached].filter((key) => byKey.get(key)?.Status === 'INVALID');
    if (invalid.length > 0) {
      this.logger.warn(
        safeMsg`${logicalId}: Neptune reports ${shown(invalid)} as INVALID: the role is attached, but the cluster cannot assume it. Check the role's trust policy.`
      );
    }
    return true;
  });
  if (!settled) {
    this.logger.warn(
      safeMsg`${logicalId}: the IAM roles of the Neptune cluster had not settled when cdkd stopped waiting (${shown(unsettled)}).`
    );
  }
}

export function warnKeptRemovals(
  this: NeptuneProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  kept: readonly string[],
  context: UpdateContext | undefined,
  measured = true
): void {
  if (context?.desiredFromAwsReadback === true) return;
  const removed =
    context?.removedProperties ?? new Set(removedTemplateKeys(previousProperties, properties));
  const portStays = properties['DBPort'] != null || properties['Port'] != null;
  const names = kept.filter(
    (key) => removed.has(key) && !((key === 'DBPort' || key === 'Port') && portStays)
  );
  if (names.length === 0) return;
  const one = names.length === 1;
  const modify =
    resourceType === 'AWS::Neptune::DBInstance' ? 'ModifyDBInstance' : 'ModifyDBCluster';
  this.logger.warn(
    context?.replayingState === true
      ? safeMsg`${logicalId} (${resourceType}): ${one ? 'property' : 'properties'} ${names.join(', ')} ${one ? 'is' : 'are'} absent from the state being restored; ${modify} keeps a setting it is not sent, so the rollback leaves any value the failed deploy applied in place.`
      : safeMsg`${logicalId} (${resourceType}): ${one ? 'property' : 'properties'} ${names.join(', ')} ${one ? 'was' : 'were'} removed from the template; cdkd leaves the current AWS ${one ? 'value' : 'values'} in place${measured ? ', as CloudFormation does' : ''}. Declare ${one ? 'it' : 'them'} to change ${one ? 'it' : 'them'}.`
  );
}

export function readPublicAccess(
  this: NeptuneProvider,
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId: string | undefined,
  stateBorne: boolean
): boolean | undefined {
  const refusal = configBooleanRefusal(properties, 'PubliclyAccessible', logicalId);
  if (refusal === undefined) return coerceCfnBoolean(properties['PubliclyAccessible']);
  if (!stateBorne) {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`Neptune DBInstance ${refusal}; nothing was changed.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  this.logger.warn(
    safeMsg`${logicalId} (${resourceType}): the recorded PubliclyAccessible is unusable, so it is not sent.`
  );
  return undefined;
}

export function warnPublicAccessKept(
  this: NeptuneProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): void {
  if (context?.desiredFromAwsReadback === true) return;
  const removed =
    context?.removedProperties ?? new Set(removedTemplateKeys(previousProperties, properties));
  if (!removed.has('PubliclyAccessible')) return;
  if (coerceCfnBoolean(previousProperties['PubliclyAccessible']) !== true) return;
  this.logger.warn(
    context?.replayingState === true
      ? safeMsg`${logicalId} (${resourceType}): PubliclyAccessible is absent from the state being restored, and ModifyDBInstance keeps a setting it is not sent, so the instance stays publicly accessible after this rollback, as CloudFormation leaves it. Set PubliclyAccessible: false to close it.`
      : safeMsg`${logicalId} (${resourceType}): PubliclyAccessible was removed from the template; the instance stays publicly accessible, as CloudFormation leaves it. Set PubliclyAccessible: false to close it.`
  );
}

/**
 * `[]` is omitted (it would detach every group; readback emits it). A removed list gets the VPC
 * default group, as CloudFormation does.
 */
export async function dbClusterSecurityGroupsToSend(
  this: NeptuneProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): Promise<string[] | undefined> {
  const desired = properties['VpcSecurityGroupIds'] as string[] | undefined;
  if (desired !== undefined) return desired.length > 0 ? desired : undefined;
  const previous = previousProperties['VpcSecurityGroupIds'];
  if (context?.desiredFromAwsReadback === true) return undefined;
  if (!Array.isArray(previous) || previous.length === 0) return undefined;

  let groupId: string | undefined;
  let missing: string | undefined;
  let awsError: unknown;
  try {
    const subnetGroupName = (await this.describeDBCluster(physicalId))?.DBSubnetGroup;
    const vpcId = subnetGroupName
      ? (
          await this.getClient().send(
            new DescribeDBSubnetGroupsCommand({ DBSubnetGroupName: subnetGroupName })
          )
        ).DBSubnetGroups?.[0]?.VpcId
      : undefined;
    if (!subnetGroupName) missing = 'the cluster reports no DB subnet group';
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
    // The thrown message is persisted and AWS text can name the caller's ARN: include only a
    // summary; full text goes to debug, masked.
    const mask = context?.maskSecrets ?? ((text: string) => text);
    const failure = missing === undefined ? describeAwsFailure(awsError) : undefined;
    if (failure?.redacted === true) {
      this.logger.debug(
        safeMsg`${logicalId}: the VPC default security group lookup failed: ${mask(failure.detail)}`
      );
    }
    const shown = mask(failure?.summary ?? '');
    const refusal = new ProvisioningError(
      `Failed to update Neptune DBCluster ${logicalId}: VpcSecurityGroupIds was removed from the template, so the cluster moves to its VPC's default security group (as CloudFormation does), but cdkd could not find that group: ${missing ?? shown}. Declare VpcSecurityGroupIds in the template to choose the cluster's security groups.`,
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
    safeMsg`${logicalId}: VpcSecurityGroupIds was removed from the template; attaching the VPC's default security group ${groupId}, as CloudFormation does.`
  );
  return [groupId];
}
