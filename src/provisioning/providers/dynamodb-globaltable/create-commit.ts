import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import {
  DescribeTableCommand,
  UpdateTableCommand,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { planTimeToLive } from '../../dynamodb-ttl.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { retractCreatedResource } from '../../created-resource-sink.js';
import { replayWarn } from '../../config-shape.js';
import { isInterruptedWaitError } from '../../interrupt-watch.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { localReplicaEntry, readReplicaDeletionProtection } from './replica-shape.js';
import { autoScalingTargetKey, collectAutoScalingTargets } from './capacity.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import type { CreateLocals } from './create.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

export async function createPhaseCommit(
  this: DynamoDBGlobalTableProvider,
  scope: Pick<
    CreateLocals,
    | 'tableName'
    | 'logicalId'
    | 'maskSecrets'
    | 'createVectorIndexes'
    | 'billingMode'
    | 'wiringProperties'
    | 'currentRegion'
    | 'wiringReplicas'
    | 'registeredBeforeReplicas'
    | 'replicas'
    | 'desiredReplicaTags'
    | 'resourceType'
    | 'log'
    | 'context'
    | 'warn'
    | 'properties'
    | 'effectiveProperties'
    | 'createdTableId'
    | 'deployReadLimits'
  >
) {
  const {
    tableName,
    logicalId,
    maskSecrets,
    createVectorIndexes,
    billingMode,
    wiringProperties,
    currentRegion,
    wiringReplicas,
    replicas,
    desiredReplicaTags,
    resourceType,
    log,
    context,
    warn,
    properties,
    effectiveProperties,
    createdTableId,
    deployReadLimits,
  } = scope;
  let { registeredBeforeReplicas } = scope;
  try {
    const tableInfo = await this.waitForTableActive(tableName, logicalId, undefined, maskSecrets);
    // A vector index may still be building when the table reads ACTIVE; a replica add must not
    // meet it.
    if (createVectorIndexes !== undefined) {
      await this.waitForVectorIndexesSettled(tableName, logicalId, maskSecrets);
    }

    // DynamoDB refuses a replica until the table's and every index's write target and policy
    // exist; no extra wait needed.
    const scalingSpecs =
      billingMode === 'PROVISIONED'
        ? // Use `wiringProperties`, not `properties`: they differ when a state replay omits something from the create.
          collectAutoScalingTargets(wiringProperties, currentRegion)
        : [];
    if (wiringReplicas.some((r) => r['Region'] !== currentRegion)) {
      registeredBeforeReplicas = scalingSpecs.filter(
        (spec) => spec.region === currentRegion && spec.dimension.endsWith('WriteCapacityUnits')
      );
    }
    if (registeredBeforeReplicas.length > 0) {
      await this.reconcileAutoScalingTargets(
        tableName,
        [],
        registeredBeforeReplicas,
        currentRegion,
        undefined,
        maskSecrets
      );
    }

    // AWS allows one replica update per UpdateTable, and each must complete before the next.
    for (const replica of wiringReplicas) {
      const region = replica['Region'] as string | undefined;
      if (!region || region === currentRegion) continue;
      await this.addReplica(
        tableName,
        replica,
        region,
        logicalId,
        billingMode,
        undefined,
        maskSecrets,
        deployReadLimits
      );
    }

    // Tag non-local replicas only once ACTIVE: AWS rejects `TagResource` while provisioning.
    for (const replica of replicas) {
      const region = replica['Region'] as string | undefined;
      if (!region || region === currentRegion) continue;
      const replicaTags = desiredReplicaTags.get(replica);
      if (!replicaTags || replicaTags.length === 0) continue;
      throwIfDeadlineExpired();
      await this.applyCrossRegionReplicaTagsDiff(
        tableInfo.tableArn,
        region,
        undefined,
        replicaTags,
        resourceType,
        logicalId,
        tableName,
        maskSecrets
      );
    }

    await this.applyReplicaSettings(
      tableName,
      logicalId,
      currentRegion,
      wiringProperties,
      undefined,
      new Set(),
      false,
      replayWarn(log, context).onUnusable !== undefined,
      new Set(),
      undefined,
      warn,
      maskSecrets
    );

    await this.convergeReplicaDisassociationProtection(
      tableName,
      logicalId,
      currentRegion,
      wiringProperties,
      undefined,
      context?.replayingState === true ? 'replay' : 'template',
      warn,
      maskSecrets
    );

    // AWS refuses to disable TTL on a new table (already disabled), so a disabled spec sends
    // nothing.
    const createTtl = planTimeToLive(properties['TimeToLiveSpecification'], undefined, 'create');
    if (createTtl.kind === 'enable') {
      await this.dynamoDBClient.send(
        new UpdateTimeToLiveCommand({
          TableName: tableName,
          TimeToLiveSpecification: { Enabled: true, AttributeName: createTtl.attributeName },
        })
      );
    }

    // Must stay the last wiring step and never throw: the cleanup below deletes the table and
    // would orphan targets.
    if (billingMode === 'PROVISIONED') {
      try {
        await this.reconcileAutoScalingTargets(
          tableName,
          [],
          scalingSpecs,
          currentRegion,
          new Set(registeredBeforeReplicas.map(autoScalingTargetKey)),
          maskSecrets
        );
      } catch (autoScalingErr) {
        warn(
          `Auto-scaling registration failed for ${tableName}: ` +
            `${describeAwsFailure(autoScalingErr).detail}. ` +
            `The table was created successfully; re-run the deploy to register the ` +
            `scaling targets.`
        );
      }
    }

    log.debug(`Successfully created DynamoDB GlobalTable ${logicalId}: ${log.value(tableName)}`);

    return {
      physicalId: tableName,
      attributes: {
        Arn: tableInfo.tableArn,
        TableId: tableInfo.tableId,
        StreamArn: tableInfo.streamArn,
        TableName: tableName,
      },
      ...(effectiveProperties && { effectiveProperties }),
    };
  } catch (wiringError) {
    // Drop added replicas first: AWS rejects `DeleteTable` on a multi-replica table.
    warn(`Wiring failed after CreateTable for ${tableName}; attempting best-effort cleanup`);
    let tableLeftBehind = false;
    try {
      await continueAfterDeadline(async () => {
        const describe = await this.dynamoDBClient.send(
          new DescribeTableCommand({ TableName: tableName })
        );
        const replicasForCleanup = describe.Table?.Replicas ?? [];
        for (const replica of replicasForCleanup) {
          throwIfDeadlineExpired();
          const region = replica.RegionName;
          if (!region || region === currentRegion) continue;
          try {
            // A protected replica refuses the drop. Read the guard from AWS first: a flip on a
            // CREATING replica is refused.
            const declared = readReplicaDeletionProtection(
              localReplicaEntry(wiringProperties, region),
              region
            );
            try {
              const live =
                declared === true
                  ? await this.getRegionalClient(region).send(
                      new DescribeTableCommand({ TableName: tableName })
                    )
                  : undefined;
              if (live?.Table?.DeletionProtectionEnabled === true) {
                await this.setReplicaDeletionProtection(
                  tableName,
                  region,
                  false,
                  logicalId,
                  maskSecrets
                );
              }
            } catch (flipError) {
              if (isInterruptedWaitError(flipError)) throw flipError;
              log.debug(
                `Partial-create cleanup: could not turn off deletion protection on the ` +
                  `${region} replica of ${log.value(tableName)}: ` +
                  log.mask(describeAwsFailure(flipError).detail)
              );
            }
            throwIfDeadlineExpired();
            await this.dynamoDBClient.send(
              new UpdateTableCommand({
                TableName: tableName,
                ReplicaUpdates: [{ Delete: { RegionName: region } }],
              })
            );
            await continueAfterDeadline(() =>
              this.waitForReplicaGone(
                tableName,
                region,
                logicalId,
                undefined,
                undefined,
                maskSecrets
              )
            );
            await continueAfterDeadline(() =>
              this.deregisterRemovedReplicaScalableTargets(tableName, region, {
                maskSecrets,
              })
            );
          } catch (replicaCleanupErr) {
            if (isInterruptedWaitError(replicaCleanupErr)) throw replicaCleanupErr;
            const msg = this.cleanupFailureText(
              log,
              `Partial-create cleanup: failed to drop replica ${region} on ${tableName}: `,
              replicaCleanupErr
            );
            // Keep `Delete={RegionName=` and `}` literal and single-quoted: as values, braces
            // would withhold the command.
            warn(
              `Partial-create cleanup: failed to drop replica ${region} on ${tableName}: ${msg} ` +
                `Run: ${pasteableAwsCommand(maskSecrets)`aws dynamodb update-table --table-name ${tableName} --replica-updates 'Delete={RegionName='${region}'}' --region ${currentRegion}`.render()}`
            );
          }
        }
        for (const spec of registeredBeforeReplicas) {
          await this.applyAutoScalingDiff(
            tableName,
            spec.dimension,
            spec.settings,
            undefined,
            undefined,
            spec.indexName,
            undefined,
            maskSecrets
          );
        }
        // A tag write can still be pending even without a vector index.
        await continueAfterDeadline(() =>
          this.rollBackCreatedTable(
            logicalId,
            tableName,
            maskSecrets,
            createdTableId,
            createVectorIndexes !== undefined
          )
        );
        retractCreatedResource(logicalId, resourceType, tableName);
      });
    } catch (cleanupErr) {
      tableLeftBehind = true;
      const cleanupMsg = this.cleanupFailureText(
        log,
        `Partial-create cleanup failed for ${tableName}: `,
        cleanupErr
      );
      warn(
        `Partial-create cleanup failed for ${tableName}: ${cleanupMsg} ` +
          (registeredBeforeReplicas.length > 0
            ? `Its write scalable targets and scaling policies may still be registered. To ` +
              `remove the table and them, run ${cdkdRemedy('cdkd rollback', '--revert-failed')}.`
            : `To remove the orphaned AWS-side table, run: ` +
              pasteableAwsCommand(
                maskSecrets
              )`aws dynamodb delete-table --table-name ${tableName}`.render())
      );
    }
    // Else a relayed "already exists" is credited to this table, and `--replace` would delete the
    // live old table.
    markAuxiliaryFailure(wiringError, logicalId);
    const cause = wiringError instanceof Error ? wiringError : undefined;
    const thrown = this.wrapMaskedError(
      log,
      wiringError,
      (text) =>
        new ProvisioningError(
          `Failed to create DynamoDB GlobalTable ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          tableName,
          cause
        )
    );
    if (tableLeftBehind) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, tableName, createdTableId);
    }
    throw thrown;
  }
}
