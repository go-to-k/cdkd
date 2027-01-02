import { routeIds } from '../../fsx-route-tables.js';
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
  VARIANT_MUTABLE_SUBPROPS,
  leftInPlaceWarning,
  toLogGroupArn,
  toNumber,
} from './shared.js';
import { sdkWaitCapMs, sdkWaitDeadline } from '../../resource-timeout-registry.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

type Config = Record<string, unknown>;

function asDeclaredScalar(desired: unknown, read: unknown): unknown {
  return (typeof read === 'number' || typeof read === 'boolean') && String(read) === desired
    ? desired
    : read;
}

function settledMember(member: string, desired: unknown, read: unknown): unknown {
  if (
    member === 'AutomaticBackupRetentionDays' &&
    read === undefined &&
    (desired === 0 || desired === '0')
  )
    return desired;
  if (member !== 'DiskIopsConfiguration' && member !== 'ReadCacheConfiguration')
    return asDeclaredScalar(desired, read);
  if (!desired || typeof desired !== 'object' || !read || typeof read !== 'object') return read;
  // FSx fills in the size even when it manages sizing. Compare the requested fields in template order.
  return Object.fromEntries(
    Object.keys(desired).map((field) => [
      field,
      Object.hasOwn(read, field)
        ? asDeclaredScalar((desired as Config)[field], (read as Config)[field])
        : undefined,
    ])
  );
}

function settledPrevious(
  key: string,
  desired: Config,
  previous: Config,
  read: Config,
  context: UpdateContext,
  untouched: Set<string>
): Config {
  // A rollback can leave no baseline for stripping AWS defaults. Keep removals
  // from a recorded or attempted configuration, never infer one from a read.
  const recorded =
    context.unsettledRecordedValues?.[key] ?? (context.previousIsAttempted ? previous : undefined);
  const sides = [
    desired,
    recorded,
    context.unsettledForwardValues?.[key],
    ...(context.sentByFailedUpdates ?? []).map((side) => side[key]),
  ];
  const members = context.unsettledItems?.get(key + '.UpdateMembers');
  const prev = { ...previous };
  if (recorded && typeof recorded === 'object') {
    for (const member of Object.keys(previous)) {
      if (
        member !== 'RouteTableIds' &&
        !sides.some((side) => side && typeof side === 'object' && Object.hasOwn(side, member))
      )
        delete prev[member];
    }
  }
  for (const member of Object.keys(desired)) {
    if (
      member === 'RouteTableIds' ||
      member === 'FsxAdminPassword' ||
      !VARIANT_MUTABLE_SUBPROPS[key]?.has(member)
    )
      continue;
    // A pending route write does not make a concurrent operator edit ours to undo.
    if (
      recorded &&
      typeof recorded === 'object' &&
      // Older reverts and stale reads can mark the block without saying what changed.
      (members?.size || context.fsxRoutes?.failedDeclaration) &&
      !members?.has(member) &&
      (context.fsxRoutes?.failedDeclaration === 'unconfirmed' ||
        sides.every(
          (side) =>
            !side ||
            typeof side !== 'object' ||
            JSON.stringify((side as Config)[member]) === JSON.stringify(desired[member])
        ))
    ) {
      prev[member] = desired[member];
      untouched.add(member);
    } else prev[member] = settledMember(member, desired[member], read[member]);
  }
  return prev;
}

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
  try {
    let [next, prev] = variantConfigKey
      ? variantInputs(variantConfigKey, desired, previous, context)
      : ([{}, {}] as [Config, Config]);
    const deadline = sdkWaitDeadline(sdkWaitCapMs('AWS::FSx::FileSystem', this.maxWaitMs));
    let priorAbsences: readonly string[] | undefined;
    let retained: Pick<
      ResourceUpdateResult,
      'retainedFsxRouteTableIds' | 'fsxRouteScope' | 'fsxRouteAttempts'
    > = {};
    if (context?.replayingState && context.fsxRoutes?.undoAdoption) {
      // Adoption never sends routes. Its sibling write can still be running after a failed wait.
      if (context.fsxRoutes.undoAdoption === 'pending')
        await this.waitForUpdateActionComplete(
          physicalId,
          logicalId,
          resourceType,
          'prior',
          true,
          deadline,
          context.maskSecrets
        );
      next = { ...next };
      prev = { ...prev };
      delete next['RouteTableIds'];
      delete prev['RouteTableIds'];
    } else if (
      !context?.desiredFromAwsReadback &&
      (variantConfigKey === 'OntapConfiguration' || variantConfigKey === 'OpenZFSConfiguration')
    ) {
      const key = variantConfigKey;
      const history = context?.fsxRoutes;
      let before = routeIds(previous['RouteTableIds']);
      const declared = routeIds(desired['RouteTableIds']);
      let managed = history ? history.managed : context?.replayingState ? declared : before;
      if (desired['RouteTableIds'] !== undefined && !declared)
        throw new ProvisioningError(
          'RouteTableIds must be a list of route table IDs. Use [] to clear managed associations.',
          resourceType,
          logicalId,
          physicalId
        );
      const attempts = history?.attempts ?? [];
      priorAbsences = history?.acceptedAbsent?.filter((id) =>
        attempts.every((ids) => ids.includes(id))
      );
      const preservedAbsences = priorAbsences?.filter((id) => (declared ?? managed)?.includes(id));
      const reverting = context?.unsettledProperties?.has(key)
        ? context.unsettledItems?.get(key + '.RouteTableIds')
        : undefined;
      const rollback = context?.replayingState === true;
      // A retry and a rollback must agree on which live associations a prior write may own.
      const inScope = (live: string[]): string[] => {
        const scope = new Set([
          ...(managed ?? []),
          ...(declared ?? []),
          ...attempts.flat(),
          ...(reverting ? (routeIds([...reverting]) ?? []) : []),
        ]);
        return live.filter((id) => scope.has(id));
      };
      const pending =
        (context?.unsettledProperties?.has(key) || (rollback && history?.failedDeclaration)) &&
        String(desired['DeploymentType'] ?? previous['DeploymentType']).startsWith('MULTI_AZ_');
      const restore = rollback && !declared && (before || (pending && managed));
      const retry = !rollback && (attempts.length > 0 || pending);
      const legacy = !rollback && history && !managed && declared;
      const refuseAmbiguousRoutes: () => never = () => {
        throw new ProvisioningError(
          `Cannot determine which ${key}.RouteTableIds belong to ${logicalId}. Check the current associations in FSx. Omit RouteTableIds to keep them, or first declare exactly the current list (use [] if empty) if this stack should manage it. Deploy additions or removals separately.`,
          resourceType,
          logicalId,
          physicalId
        );
      };
      if (rollback && history?.unverified) refuseAmbiguousRoutes();
      if (restore && !managed) refuseAmbiguousRoutes();
      if (
        retry ||
        (rollback && pending) ||
        legacy ||
        (rollback && declared && !before && (declared.length || attempts.length))
      ) {
        const settled = await this.waitForUpdateActionComplete(
          physicalId,
          logicalId,
          resourceType,
          'prior',
          pending === true || retry === true,
          deadline,
          context?.maskSecrets
        );
        const config = settled[key];
        const live =
          config &&
          routeIds(
            config.RouteTableIds === undefined && config.DeploymentType?.startsWith('MULTI_AZ_')
              ? []
              : config.RouteTableIds
          );
        if (!live || settled.FileSystemId !== physicalId || settled.Lifecycle !== 'AVAILABLE')
          refuseAmbiguousRoutes();
        if (legacy) {
          if (live.length !== declared.length || live.some((id) => !declared.includes(id)))
            refuseAmbiguousRoutes();
          context?.noteFsxRouteAdoption?.();
        }
        if (pending && context) {
          // The action may also have changed siblings since the first convergence read.
          const read =
            key === 'OntapConfiguration'
              ? this.readOntapConfiguration(settled.OntapConfiguration ?? {})
              : this.readOpenZFSConfiguration(settled.OpenZFSConfiguration ?? {});
          const untouched = new Set<string>();
          prev = settledPrevious(key, desired, previous, read, context, untouched);
          if (untouched.size) retained.fsxRouteScope = { untouched };
        }
        // A sibling's pending mark does not undo an accepted removal on an unchanged route.
        const settledIds = inScope(live);
        for (const id of preservedAbsences ?? []) {
          if (!settledIds.includes(id)) settledIds.push(id);
        }
        if (rollback && pending) {
          before = settledIds;
          prev = { ...prev, RouteTableIds: before };
        } else if (managed || legacy) managed = settledIds;
      }
      if (restore) {
        next = { ...desired, RouteTableIds: managed };
      } else if (declared) {
        const prior = rollback && before ? before : managed;
        if (!prior && history && declared.length) refuseAmbiguousRoutes();
        if (context?.unsettledProperties?.has(key)) {
          const scope = new Set([...(prior ?? []), ...declared]);
          for (const id of preservedAbsences ?? []) scope.delete(id);
          retained.fsxRouteScope = { ...retained.fsxRouteScope, ids: scope };
        }
        prev = { ...prev, RouteTableIds: prior ?? [] };
      } else if (!rollback && managed && desired['RouteTableIds'] === undefined) {
        if (!managed.some((id) => context?.maskSecrets && context.maskSecrets(id) !== id))
          retained.retainedFsxRouteTableIds = [...managed];
      }
      if (retry && attempts.length) retained.fsxRouteAttempts = attempts;
    }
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
                ? (side[variantConfigKey] as Record<string, unknown> | undefined)?.[
                    'DeploymentType'
                  ]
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
      return { physicalId, wasReplaced: false, ...retained };
    }

    this.logger.debug(`Updating FSx FileSystem ${logicalId}: ${physicalId}`);

    const needsUpdateCall =
      variantHasMutableDiff ||
      storageCapacityChanged ||
      storageTypeChanged ||
      typeVersionChanged ||
      networkTypeChanged;

    let updatedFs: FileSystem | undefined;

    if (needsUpdateCall) {
      const routeWrite =
        !context?.replayingState &&
        !context?.desiredFromAwsReadback &&
        (variantConfigKey === 'OntapConfiguration' ||
          variantConfigKey === 'OpenZFSConfiguration') &&
        (variantDiff['AddRouteTableIds'] !== undefined ||
          variantDiff['RemoveRouteTableIds'] !== undefined);
      if (routeWrite) {
        context?.markUnsettled?.(variantConfigKey);
        context?.markAttempted?.(variantConfigKey + '.UpdateMembers', ['RouteTableIds']);
        // A refusal leaves every prior absence in effect, even for IDs the request drops.
        const kept = priorAbsences?.filter(
          (id) => !context?.maskSecrets || context.maskSecrets(id) === id
        );
        if (kept?.length) context?.markAttempted?.(variantConfigKey + '.RouteTableIds', kept);
      }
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

      if (routeWrite) {
        const members = Object.keys(variantDiff).filter(
          (member) =>
            member !== 'FsxAdminPassword' && VARIANT_MUTABLE_SUBPROPS[variantConfigKey]?.has(member)
        );
        if (members.length) context?.markAttempted?.(variantConfigKey + '.UpdateMembers', members);
        const added = routeIds(variantDiff['AddRouteTableIds'])?.filter(
          (id) => !context?.maskSecrets || context.maskSecrets(id) === id
        );
        if (added?.length) context?.markAttempted?.(variantConfigKey + '.RouteTableIds', added);
      }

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
      ...retained,
      ...(updatedFs && { attributes: this.buildAttributes(updatedFs) }),
    };
  } catch (error) {
    if (error instanceof ProvisioningError || error instanceof ResourceUpdateNotSupportedError)
      throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update FSx FileSystem ${logicalId}: ${context?.maskSecrets?.(text) ?? text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
