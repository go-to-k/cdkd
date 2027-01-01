import type { FSxFileSystemProvider } from '../fsx-filesystem-provider.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  UpdateFileSystemCommand,
  DescribeFileSystemsCommand,
  type FileSystem,
  type StorageType,
  type NetworkType,
} from '@aws-sdk/client-fsx';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import {
  TOP_LEVEL_IMMUTABLE_PROPS,
  TOP_LEVEL_LEFT_IN_PLACE_PROPS,
  leftInPlaceWarning,
  toLogGroupArn,
  toNumber,
} from './shared.js';
import { sdkWaitCapMs, sdkWaitDeadline } from '../../resource-timeout-registry.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

type Config = Record<string, unknown>;

const auditLevels = new Set(['DISABLED', 'SUCCESS_ONLY', 'FAILURE_ONLY', 'SUCCESS_AND_FAILURE']);
function validLevels(levels: readonly unknown[]): boolean {
  return (
    levels.length === 2 &&
    levels.every((level) => typeof level === 'string' && auditLevels.has(level))
  );
}

function auditSettings(config: unknown): Config | undefined {
  const audit = (config as Config | undefined)?.['AuditLogConfiguration'] as Config | undefined;
  if (
    !audit ||
    !validLevels([audit['FileAccessAuditLogLevel'], audit['FileShareAccessAuditLogLevel']])
  )
    return undefined;
  return audit;
}

function variantInputs(
  key: string,
  next: Config,
  prev: Config,
  context?: UpdateContext
): [desired: Config, previous: Config] {
  if (context?.desiredFromAwsReadback) return [next, prev];
  const restored = context?.replayingState ? context.restoredObservedProperties?.[key] : undefined;
  if (
    key !== 'WindowsConfiguration' ||
    next['AuditLogConfiguration'] !== undefined ||
    prev['AuditLogConfiguration'] === undefined
  )
    return [next, prev];
  if (context?.replayingState) {
    const audit = auditSettings(restored);
    if (!audit) return [next, prev];
    const destination = audit['AuditLogDestination'];
    if (
      destination !== undefined &&
      (typeof destination !== 'string' || isRedactedRecordedValue(destination))
    )
      return [next, prev];
    const config =
      typeof destination === 'string'
        ? { ...audit, AuditLogDestination: toLogGroupArn(destination) }
        : audit;
    return [{ ...next, AuditLogConfiguration: config }, prev];
  }
  const recorded = context?.unsettledProperties?.has(key)
    ? context.unsettledRecordedValues?.[key]
    : prev;
  const saved = context?.recordedFsxAudit;
  if (saved === undefined ? !auditSettings(recorded) : !saved || !validLevels(saved.levels))
    return [next, prev];
  const before = auditSettings(prev);
  if (
    !saved?.resend &&
    before?.['FileAccessAuditLogLevel'] === 'DISABLED' &&
    before['FileShareAccessAuditLogLevel'] === 'DISABLED' &&
    before['AuditLogDestination'] === undefined
  )
    return [{ ...next, AuditLogConfiguration: before }, prev];
  const disabled = {
    FileAccessAuditLogLevel: 'DISABLED',
    FileShareAccessAuditLogLevel: 'DISABLED',
  };
  // A synthesized previous setting can come from an attempt which never reached AWS.
  return [
    { ...next, AuditLogConfiguration: disabled },
    saved?.resend ? { ...prev, AuditLogConfiguration: undefined } : prev,
  ];
}

export async function update(
  this: FSxFileSystemProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const changed = (key: string): boolean =>
    JSON.stringify(properties[key]) !== JSON.stringify(previousProperties[key]);

  for (const key of TOP_LEVEL_IMMUTABLE_PROPS) {
    const next = properties[key];
    const prev = previousProperties[key];
    if (JSON.stringify(next ?? null) !== JSON.stringify(prev ?? null)) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `AWS FSx FileSystem ${key} is immutable on AWS — UpdateFileSystem does not accept ${key}; the property is fixed at creation. Re-deploy with ${deployReplaceCommand(true)} (the type is in cdkd's stateful-recreate guard set, so a bare --replace is refused a second time with STATEFUL_REPLACE_BLOCKED), or destroy + redeploy the stack.`
      );
    }
  }

  // The CFn schema marks no variant block createOnly, so the provider must reject immutable
  // sub-fields itself.
  const variantConfigKey = this.detectVariantConfigKey(properties, previousProperties);
  const desired = variantConfigKey ? ((properties[variantConfigKey] ?? {}) as Config) : {};
  const previous = variantConfigKey ? ((previousProperties[variantConfigKey] ?? {}) as Config) : {};
  const [next, prev] = variantConfigKey
    ? variantInputs(variantConfigKey, desired, previous, context)
    : ([{}, {}] as const);
  const {
    diff: variantDiff,
    hasMutableDiff: variantHasMutableDiff,
    leftInPlace,
    aliases,
  } = variantConfigKey
    ? this.computeVariantConfigDiff(resourceType, logicalId, variantConfigKey, next, prev)
    : { diff: {}, hasMutableDiff: false, leftInPlace: [], aliases: { add: [], remove: [] } };
  const aliasesChanged = aliases.add.length > 0 || aliases.remove.length > 0;
  // Warn only after success, and not on `drift --revert`, whose previous side is an AWS readback.
  const leftInPlaceNames = [
    ...TOP_LEVEL_LEFT_IN_PLACE_PROPS.filter(
      (key) => properties[key] === undefined && previousProperties[key] !== undefined
    ),
    ...leftInPlace.map((key) => `${variantConfigKey}.${key}`),
  ];
  const warnLeftInPlace = (): void => {
    if (leftInPlaceNames.length === 0 || context?.desiredFromAwsReadback) return;
    this.logger.warn(
      leftInPlaceWarning(
        logicalId,
        leftInPlaceNames,
        context?.replayingState ? 'rollback' : 'deploy',
        {
          fileSystemType: properties['FileSystemType'] ?? previousProperties['FileSystemType'],
          storageTypes: [previousProperties['StorageType'], properties['StorageType']],
          deploymentTypes: [previousProperties, properties].map((side) =>
            variantConfigKey
              ? (side[variantConfigKey] as Record<string, unknown> | undefined)?.['DeploymentType']
              : undefined
          ),
          desiredNetworkType: properties['NetworkType'],
          desiredEndpointIpv6AddressRange:
            variantConfigKey === 'OpenZFSConfiguration'
              ? (properties[variantConfigKey] as Record<string, unknown> | undefined)?.[
                  'EndpointIpv6AddressRange'
                ]
              : undefined,
        }
      )
    );
  };

  // readCurrentState emits StorageCapacity 0 as a placeholder (Intelligent-Tiering reports none):
  // never send it.
  const resolvedStorageCapacity = toNumber(properties['StorageCapacity']);
  const storageCapacityIsPlaceholder =
    resolvedStorageCapacity !== undefined && resolvedStorageCapacity <= 0;
  if (storageCapacityIsPlaceholder && changed('StorageCapacity')) {
    this.logger.debug(
      `Suppressing non-positive StorageCapacity (${resolvedStorageCapacity}) for FSx FileSystem ${logicalId}: this is the readCurrentState placeholder for a capacity-less file system (Lustre Intelligent-Tiering), not a desired value.`
    );
  }
  const sendsChange = (key: string): boolean => changed(key) && properties[key] !== undefined;
  const storageCapacityChanged = sendsChange('StorageCapacity') && !storageCapacityIsPlaceholder;
  const storageTypeChanged = sendsChange('StorageType');
  const typeVersionChanged = sendsChange('FileSystemTypeVersion');
  const networkTypeChanged = sendsChange('NetworkType');
  const tagsChanged = changed('Tags');

  if (
    !variantHasMutableDiff &&
    !storageCapacityChanged &&
    !storageTypeChanged &&
    !typeVersionChanged &&
    !networkTypeChanged &&
    !aliasesChanged &&
    !tagsChanged
  ) {
    this.logger.debug(`No mutable diff for FSx FileSystem ${logicalId}, skipping update`);
    warnLeftInPlace();
    return { physicalId, wasReplaced: false };
  }

  this.logger.debug(`Updating FSx FileSystem ${logicalId}: ${physicalId}`);

  try {
    const deadline = sdkWaitDeadline(sdkWaitCapMs('AWS::FSx::FileSystem', this.maxWaitMs));
    const needsUpdateCall =
      variantHasMutableDiff ||
      storageCapacityChanged ||
      storageTypeChanged ||
      typeVersionChanged ||
      networkTypeChanged;

    let updatedFs: FileSystem | undefined;

    if (needsUpdateCall) {
      const callTimeMs = Date.now();
      const updateResponse = await this.getClient().send(
        new UpdateFileSystemCommand({
          FileSystemId: physicalId,
          ...(storageCapacityChanged && {
            StorageCapacity: toNumber(properties['StorageCapacity']),
          }),
          ...(storageTypeChanged && {
            StorageType: properties['StorageType'] as StorageType | undefined,
          }),
          ...(typeVersionChanged && {
            FileSystemTypeVersion: properties['FileSystemTypeVersion'] as string | undefined,
          }),
          ...(networkTypeChanged && {
            NetworkType: properties['NetworkType'] as NetworkType | undefined,
          }),
          ...(variantHasMutableDiff && variantConfigKey ? { [variantConfigKey]: variantDiff } : {}),
        })
      );

      // The change applies asynchronously, even while AVAILABLE; old actions stay listed, so wait
      // only on this update's.
      const respPendingActions = (updateResponse.FileSystem?.AdministrativeActions ?? []).filter(
        (a) =>
          a.AdministrativeActionType === 'FILE_SYSTEM_UPDATE' &&
          (a.Status === 'PENDING' || a.Status === 'IN_PROGRESS')
      );
      const requestTimes = respPendingActions
        .map((a) => a.RequestTime?.getTime())
        .filter((t): t is number => t !== undefined);
      const actionThresholdMs =
        requestTimes.length > 0 ? Math.min(...requestTimes) : callTimeMs - 60_000;

      updatedFs = await this.waitForUpdateActionComplete(
        physicalId,
        logicalId,
        resourceType,
        actionThresholdMs,
        // Require seeing the new action once: a lagging Describe can return an empty list.
        respPendingActions.length > 0,
        deadline,
        context?.maskSecrets
      );
    }

    // Must run after the UpdateFileSystem action settles, so alias actions never overlap it.
    if (aliasesChanged) {
      await this.applyAliasDelta(physicalId, logicalId, resourceType, aliases, deadline);
    }

    if (tagsChanged) {
      await this.applyTagDiff(
        physicalId,
        resourceType,
        logicalId,
        properties['Tags'],
        previousProperties['Tags']
      );
    }

    // Attribute re-read is best-effort: its failure must not fail or roll back the successful
    // update.
    if (!updatedFs) {
      try {
        const resp = await this.getClient().send(
          new DescribeFileSystemsCommand({ FileSystemIds: [physicalId] })
        );
        updatedFs = resp.FileSystems?.[0];
      } catch (describeError) {
        this.logger.debug(
          `Post-update attribute refresh for ${physicalId} failed (returning without attributes): ${
            describeAwsFailure(describeError).detail
          }`
        );
      }
    }

    this.logger.debug(`Successfully updated FSx FileSystem ${logicalId}`);
    warnLeftInPlace();

    return {
      physicalId,
      wasReplaced: false,
      ...(updatedFs && { attributes: this.buildAttributes(updatedFs) }),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update FSx FileSystem ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
