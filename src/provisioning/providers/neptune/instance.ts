import type { NeptuneProvider } from '../neptune-provider.js';
import { joinUnlessDatabaseGone } from '../../confirm-delete-miss.js';
import { rethrowDeleteStarted } from '../../delete-started.js';
import {
  CreateDBInstanceCommand,
  DeleteDBInstanceCommand,
  ModifyDBInstanceCommand,
} from '@aws-sdk/client-neptune';
import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { generatedNameFor } from '../../resource-name.js';
import { storedName } from '../../stored-name.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  deleteWithProtectionCompensation,
  observeThenDisableProtection,
  protectionFlipKey,
  rdsFamilyProtectionSite,
  type ProtectionFlipRecord,
  PROTECTION_FLIP_RETRY_WAIT_MS,
} from '../deletion-protection-compensation.js';
import { clusterMemberUpdate } from '../db-cluster-member-settings.js';
import { modifyDbInstanceWhenAvailable } from '../db-instance-modify-retry.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import {
  INSTANCE_KEPT_ON_REMOVAL,
  INSTANCE_MODIFY_KEYS,
  instanceAttributes,
  markChangedUnsettled,
} from './shared.js';
import { deferReadiness } from '../../deferred-readiness.js';
import {
  isDbInstanceGone,
  rdsFamilyInstanceStatusSite,
  sendDeleteOrJoin,
} from '../../final-snapshot/in-flight-delete.js';

export function instanceCreatePreflight(
  this: NeptuneProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): {
  tags: ReturnType<typeof refuseMalformedDesiredTags>;
  publiclyAccessible: ReturnType<NeptuneProvider['readPublicAccess']>;
} {
  const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const publiclyAccessible = this.readPublicAccess(
    properties,
    resourceType,
    logicalId,
    undefined,
    context?.replayingState === true
  );
  return { tags, publiclyAccessible };
}

export async function createDBInstance(
  this: NeptuneProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined,
  replayingState: boolean
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating Neptune DBInstance ${logicalId}`);
  const { tags, publiclyAccessible } = instanceCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    { replayingState }
  );

  const dbInstanceIdentifier = storedName(
    'AWS::Neptune::DBInstance',
    (properties['DBInstanceIdentifier'] as string | undefined) ||
      generatedNameFor('AWS::Neptune::DBInstance', logicalId)
  );

  let instanceCreated = false;
  let createdResourceId: string | undefined;
  try {
    const response = await this.getCreateClient().send(
      new CreateDBInstanceCommand({
        DBInstanceIdentifier: dbInstanceIdentifier,
        DBInstanceClass: properties['DBInstanceClass'] as string,
        Engine: 'neptune',
        DBClusterIdentifier: properties['DBClusterIdentifier'] as string,
        DBSubnetGroupName: properties['DBSubnetGroupName'] as string | undefined,
        DBParameterGroupName: properties['DBParameterGroupName'] as string | undefined,
        AvailabilityZone: properties['AvailabilityZone'] as string | undefined,
        PreferredMaintenanceWindow: properties['PreferredMaintenanceWindow'] as string | undefined,
        AutoMinorVersionUpgrade: properties['AutoMinorVersionUpgrade'] as boolean | undefined,
        DeletionProtection: properties['DeletionProtection'] as boolean | undefined,
        PubliclyAccessible: publiclyAccessible,
        ...(tags.length > 0 && { Tags: tags }),
      })
    );
    instanceCreated = true;
    createdResourceId = response.DBInstance?.DbiResourceId;
    reportCreatedResource(logicalId, resourceType, dbInstanceIdentifier, createdResourceId);

    const instance = response.DBInstance;
    if (!instance) {
      throw new Error('CreateDBInstance did not return DBInstance');
    }

    this.logger.debug(
      `Successfully created Neptune DBInstance ${logicalId}: ${dbInstanceIdentifier}`
    );

    if (process.env['CDKD_NO_WAIT'] !== 'true') {
      await this.waitForInstanceAvailable(logicalId, dbInstanceIdentifier);
    } else {
      deferReadiness(logicalId, resourceType, dbInstanceIdentifier, (signal) =>
        this.waitForInstanceAvailable(logicalId, dbInstanceIdentifier, undefined, signal)
      );
    }

    const described = await this.describeDBInstance(dbInstanceIdentifier);

    return {
      physicalId: dbInstanceIdentifier,
      attributes: instanceAttributes(described),
    };
  } catch (error) {
    const thrown =
      error instanceof ProvisioningError
        ? error
        : this.wrapCaughtError(
            mask,
            error,
            (text) =>
              new ProvisioningError(
                `Failed to create Neptune DBInstance ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                dbInstanceIdentifier,
                error instanceof Error ? error : undefined
              )
          );
    if (instanceCreated) {
      markCreatedBeforeFailure(
        thrown,
        logicalId,
        resourceType,
        dbInstanceIdentifier,
        createdResourceId
      );
    }
    throw thrown;
  }
}

export async function updateDBInstance(
  this: NeptuneProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): Promise<ResourceUpdateResult> {
  const mask = context?.maskSecrets;
  this.logger.debug(`Updating Neptune DBInstance ${logicalId}: ${physicalId}`);
  const member = clusterMemberUpdate(properties, previousProperties, context);
  const { sends, withheld } = member;
  properties = member.properties;
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const publiclyAccessible = this.readPublicAccess(
    properties,
    resourceType,
    logicalId,
    physicalId,
    context?.replayingState === true || context?.desiredFromAwsReadback === true
  );

  try {
    markChangedUnsettled(INSTANCE_MODIFY_KEYS, properties, previousProperties, context);
    await modifyDbInstanceWhenAvailable({
      send: () =>
        this.getClient().send(
          new ModifyDBInstanceCommand({
            DBInstanceIdentifier: physicalId,
            DBInstanceClass: properties['DBInstanceClass'] as string | undefined,
            DBParameterGroupName: properties['DBParameterGroupName'] as string | undefined,
            PreferredMaintenanceWindow: properties['PreferredMaintenanceWindow'] as
              | string
              | undefined,
            AutoMinorVersionUpgrade: properties['AutoMinorVersionUpgrade'] as boolean | undefined,
            ...(sends('DeletionProtection') && {
              DeletionProtection: properties['DeletionProtection'] as boolean | undefined,
            }),
            PubliclyAccessible: publiclyAccessible,
            AllowMajorVersionUpgrade: properties['AllowMajorVersionUpgrade'] as boolean | undefined,
            ApplyImmediately: true,
          })
        ),
      readStatus: async () => (await this.describeDBInstance(physicalId))?.DBInstanceStatus,
      sleep: (ms) => this.sleep(ms),
      logger: this.logger,
      label: 'Neptune DBInstance',
      logicalId,
      onInterrupt: 'ends-on-interrupt',
      remainingMs: enclosingDeadlineRemainingMs(),
    });

    this.logger.debug(`Successfully updated Neptune DBInstance ${logicalId}`);
    if (
      publiclyAccessible !== undefined &&
      publiclyAccessible !== coerceCfnBoolean(previousProperties['PubliclyAccessible']) &&
      process.env['CDKD_NO_WAIT'] !== 'true'
    ) {
      await this.waitForApplied(
        logicalId,
        'PubliclyAccessible',
        async () =>
          (await this.describeDBInstance(physicalId))?.PubliclyAccessible === publiclyAccessible
      );
    }
    const described = await this.describeDBInstance(physicalId);

    if (described?.DBInstanceArn) {
      markChangedUnsettled(['Tags'], properties, previousProperties, context);
      await this.applyTagDiff(
        described.DBInstanceArn,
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
      INSTANCE_KEPT_ON_REMOVAL,
      context
    );
    this.warnPublicAccessKept(logicalId, resourceType, properties, previousProperties, context);

    return {
      physicalId,
      wasReplaced: false,
      attributes: instanceAttributes(described),
      ...(withheld !== undefined && { withheld }),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Neptune DBInstance ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteDBInstance(
  this: NeptuneProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  await deleteWithProtectionCompensation({
    registry: this.protectionFlips,
    key: protectionFlipKey(resourceType, physicalId, context?.expectedRegion),
    run: (flip) => this.deleteDBInstanceOnce(logicalId, physicalId, resourceType, context, flip),
    compensation: {
      logicalId,
      physicalId,
      logger: this.logger,
      site: rdsFamilyProtectionSite({
        cliService: 'neptune',
        serviceLabel: 'Neptune',
        kind: 'instance',
        physicalId,
        region: context?.expectedRegion,
        notFoundFault: 'DBInstanceNotFoundFault',
        isNotFound: (error) => this.isNotFoundError(error, 'DBInstanceNotFoundFault'),
      }),
      reEnable: async () => {
        await modifyDbInstanceWhenAvailable({
          send: () =>
            this.getClient().send(
              new ModifyDBInstanceCommand({
                DBInstanceIdentifier: physicalId,
                DeletionProtection: true,
                ApplyImmediately: true,
              })
            ),
          readStatus: async () => (await this.describeDBInstance(physicalId))?.DBInstanceStatus,
          sleep: (ms) => this.sleep(ms),
          logger: this.logger,
          label: 'Neptune DBInstance',
          logicalId,
          onInterrupt: 'finishes',
          remainingMs: enclosingDeadlineRemainingMs(),
          maxWaitMs: PROTECTION_FLIP_RETRY_WAIT_MS,
          command: 'destroy',
        });
      },
    },
  });
}

export async function deleteDBInstanceOnce(
  this: NeptuneProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord
): Promise<void> {
  this.logger.debug(`Deleting Neptune DBInstance ${logicalId}`);

  try {
    if (context?.removeProtection === true) {
      try {
        await observeThenDisableProtection({
          flip,
          logger: this.logger,
          physicalId,
          mask: context?.maskSecrets,
          guardName: 'DeletionProtection',
          observe: async () =>
            (await this.describeDBInstance(physicalId))?.DeletionProtection === true,
          disable: async () => {
            await modifyDbInstanceWhenAvailable({
              send: () =>
                this.getClient().send(
                  new ModifyDBInstanceCommand({
                    DBInstanceIdentifier: physicalId,
                    DeletionProtection: false,
                    ApplyImmediately: true,
                  })
                ),
              readStatus: async () => (await this.describeDBInstance(physicalId))?.DBInstanceStatus,
              sleep: (ms) => this.sleep(ms),
              logger: this.logger,
              label: 'Neptune DBInstance',
              logicalId,
              onInterrupt: 'ends-on-interrupt',
              remainingMs: enclosingDeadlineRemainingMs(),
              maxWaitMs: PROTECTION_FLIP_RETRY_WAIT_MS,
              command: 'destroy',
            });
          },
        });
        this.logger.debug(
          `Disabled DeletionProtection on Neptune DBInstance ${logicalId} before delete`
        );
      } catch (disableError) {
        if (!this.isNotFoundError(disableError, 'DBInstanceNotFoundFault')) {
          this.logger.debug(
            maskerOrIdentity(context?.maskSecrets)(
              `Could not disable deletion protection for ${physicalId}: ${describeAwsFailure(disableError).detail}`
            )
          );
        }
      }
    }

    throwIfDeadlineExpired();
    const outcome = await sendDeleteOrJoin(
      () =>
        this.getClient().send(
          new DeleteDBInstanceCommand({
            DBInstanceIdentifier: physicalId,
            SkipFinalSnapshot: true,
          })
        ),
      {
        ...rdsFamilyInstanceStatusSite(() => this.describeDBInstance(physicalId)),
        isNotFound: isDbInstanceGone,
        assertRegion: async () =>
          assertRegionMatch(
            await this.getClient().config.region(),
            context?.expectedRegion,
            resourceType,
            logicalId,
            physicalId
          ),
        sleep: (ms) => this.sleep(ms),
        logger: this.logger,
        what: `Neptune DBInstance ${logicalId}`,
      }
    ).catch(async (deleteError: unknown) => {
      if (!isDbInstanceGone(deleteError)) throw deleteError;
      await joinUnlessDatabaseGone(
        this,
        deleteError,
        {
          logicalId,
          physicalId,
          resourceType,
          noun: 'Neptune DBInstance',
          deleteCall: 'DeleteDBInstance',
          readCall: 'DescribeDBInstances',
          readStatus: async () => (await this.describeDBInstance(physicalId))?.DBInstanceStatus,
          isNotFound: isDbInstanceGone,
        },
        context
      );
      return 'joined' as const;
    });
    // Latch a joined delete only once its wait confirms it, so a wrong join keeps the protection
    // restore.
    if (outcome === 'sent') flip.deleteAccepted = true;

    this.logger.debug(`Successfully initiated deletion of Neptune DBInstance ${logicalId}`);

    await this.waitForInstanceDeleted(logicalId, physicalId).catch(rethrowDeleteStarted);
    flip.deleteAccepted = true;
  } catch (error) {
    if (isDbInstanceGone(error)) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        this.logger.info(
          safeMsg`  Neptune DB instance ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        this.logger.debug(`Neptune DBInstance ${logicalId} does not exist, skipping deletion`);
      }
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Neptune DBInstance ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
