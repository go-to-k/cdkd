import {
  DynamoDBClient,
  DescribeKinesisStreamingDestinationCommand,
  DescribeTableCommand,
  DeleteResourcePolicyCommand,
  DisableKinesisStreamingDestinationCommand,
  EnableKinesisStreamingDestinationCommand,
  PolicyNotFoundException,
  PutResourcePolicyCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateContinuousBackupsCommand,
  UpdateContributorInsightsCommand,
  UpdateKinesisStreamingDestinationCommand,
  UpdateTableCommand,
  ResourceNotFoundException,
  type TableDescription,
  type UpdateReplicationGroupMemberAction,
  type ApproximateCreationDateTimePrecision,
  type ContributorInsightsMode,
  type UpdateTableCommandInput,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { isResourcePolicyPrincipalError } from '../../../deployment/retryable-errors.js';
import { hasUpdatingTableIndex } from '../../dynamodb-index-busy-delete.js';
import { isInterruptedWaitError, startInterruptWatch } from '../../interrupt-watch.js';
import {
  deadlineRetrySleep,
  deadlineSleep,
  enclosingDeadlineRemainingMs,
  sleepWithinDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { beginDeleteWait } from '../dynamodb-delete-budget.js';
import { ElapsedBudget } from '../../../utils/elapsed-budget.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import type { SecretMasker } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  pointInTimeRecoveryWireSpec,
  settingOf,
  SETTING_MEMBER,
  type ReplicaSettingOp,
} from '../../dynamodb-replica-settings.js';
import { markUnsettled } from './projection.js';
import {
  GLOBAL_TABLE_ACTIVE_WAIT_ATTEMPTS,
  REPLICA_COPY_RELEASE_POLLS,
  REPLICA_COPY_RELEASE_POLL_MS,
  DELETION_PROTECTION_REFLIP_MS,
  relayedEncryptionChangeLimit,
  KINESIS_DISABLE_UNSETTLED,
  REPLICA_PROTECTION_SETTLE_POLLS,
  SETTLING_RETRY_ATTEMPTS,
  SETTLING_RETRY_INITIAL_MS,
} from './capacity.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import {
  waitForContributorInsightsSettled,
  waitForKinesisEnableActive,
  waitForKinesisPrecisionSettled,
  waitForKinesisUpdatable,
} from '../dynamodb-settle-waits.js';
import { recordTagWrite } from '../../tags-own-write-baseline.js';
import { type OnInterrupt, waitReads } from '../../status-read-again.js';

export async function deleteOldStreamPolicy(
  this: DynamoDBGlobalTableProvider,
  client: DynamoDBClient,
  streamArn: string,
  tableName: string,
  warn: (message: string) => void,
  maskSecrets: SecretMasker
): Promise<void> {
  try {
    markUnsettled('Replicas');
    await this.retrySettlingRefusal(
      () => client.send(new DeleteResourcePolicyCommand({ ResourceArn: streamArn })),
      `delete the policy of the retired stream of ${tableName}`,
      maskSecrets
    );
  } catch (error) {
    if (isInterruptedWaitError(error)) throw error;
    if (error instanceof PolicyNotFoundException || error instanceof ResourceNotFoundException) {
      return;
    }
    warn(
      `The previous stream of ${tableName} (retired by the StreamViewType change) keeps its ` +
        `old resource policy until it expires: deleting it failed ` +
        `(${describeAwsFailure(error).summary}).`
    );
  }
}

export async function kinesisStreaming(
  this: DynamoDBGlobalTableProvider,
  client: DynamoDBClient,
  tableName: string,
  streamArn: string,
  refusal: unknown
): Promise<boolean> {
  if (isInterruptedWaitError(refusal)) throw refusal;
  try {
    return (await this.activeKinesisStreamArns(client, tableName)).has(streamArn);
  } catch {
    throw refusal;
  }
}

export async function waitForKinesisDisableSettled(
  this: DynamoDBGlobalTableProvider,
  client: DynamoDBClient,
  tableName: string,
  streamArn: string,
  scope: string,
  maskSecrets: SecretMasker
): Promise<void> {
  const watch = startInterruptWatch(maskSecrets(`Kinesis streaming disable on ${scope}`));
  let last = 'none read';
  try {
    for (const delayMs of [0, ...this.kinesisDisableSettleDelaysMs]) {
      if (enclosingDeadlineRemainingMs() <= 0) break;
      if (
        delayMs > 0 &&
        !(await sleepWithinDeadline(Math.max(0, Math.min(delayMs, enclosingDeadlineRemainingMs()))))
      ) {
        break;
      }
      if (watch.isInterrupted()) throw watch.onInterrupted();
      let unsettled: string | undefined;
      try {
        const out = await client.send(
          new DescribeKinesisStreamingDestinationCommand({ TableName: tableName })
        );
        // Judge across every entry for the stream: stale DISABLED / ENABLE_FAILED entries linger
        // beside the current one.
        unsettled = (out.KinesisDataStreamDestinations ?? []).find(
          (d) =>
            d.StreamArn === streamArn && KINESIS_DISABLE_UNSETTLED.has(d.DestinationStatus ?? '')
        )?.DestinationStatus;
      } catch (error) {
        this.logger.debug(
          maskSecrets(
            `Could not confirm the Kinesis streaming disable on ${scope}: ` +
              describeAwsFailure(error).detail
          )
        );
        return;
      }
      if (unsettled === undefined) return;
      last = unsettled;
    }
    this.logger.warn(
      maskSecrets(
        `The Kinesis streaming destination on ${scope} had not settled ` +
          `(last status: ${last}); 'cdkd drift' may report it on this replica until it does`
      )
    );
  } finally {
    watch.dispose();
  }
}

export async function activeKinesisStreamArns(
  this: DynamoDBGlobalTableProvider,
  client: DynamoDBClient,
  tableName: string
): Promise<Set<string>> {
  const out = await client.send(
    new DescribeKinesisStreamingDestinationCommand({ TableName: tableName })
  );
  return new Set(
    (out.KinesisDataStreamDestinations ?? [])
      .filter((d) => d.DestinationStatus === 'ACTIVE' || d.DestinationStatus === 'ENABLING')
      .flatMap((d) => (d.StreamArn !== undefined ? [d.StreamArn] : []))
  );
}

/** Never log the policy text: it names principals and can carry a resolved secret. */
export async function sendReplicaSettingOp(
  this: DynamoDBGlobalTableProvider,
  client: DynamoDBClient,
  tableName: string,
  region: string,
  logicalId: string,
  op: ReplicaSettingOp,
  describe: () => Promise<{ tableArn?: string; streamArn?: string }>,
  maskSecrets: SecretMasker,
  onSent?: () => void,
  stage: 'whole' | 'write' | 'settle' = 'whole'
): Promise<void> {
  const scope = `the ${region} replica of ${tableName}`;
  const arnFor = async (which: 'tableArn' | 'streamArn'): Promise<string> => {
    const arn = (await describe())[which];
    if (arn === undefined || arn === '') {
      throw new ProvisioningError(
        maskSecrets(
          `Cannot apply ${SETTING_MEMBER[settingOf(op)]} to ${scope}: DescribeTable returned ` +
            `no ${which === 'tableArn' ? 'TableArn' : 'LatestStreamArn (the table has no stream)'}`
        ),
        'AWS::DynamoDB::GlobalTable',
        logicalId,
        tableName
      );
    }
    return arn;
  };
  const send = (call: () => Promise<unknown>): Promise<void> => {
    throwIfDeadlineExpired();
    markUnsettled('Replicas');
    return this.retrySettlingRefusal(call, `${op.kind} on ${scope}`, maskSecrets);
  };
  const settleWait = { maskSecrets, debug: (message: string) => this.logger.debug(message) };
  switch (op.kind) {
    case 'pitr':
      await send(() =>
        client.send(
          new UpdateContinuousBackupsCommand({
            TableName: tableName,
            PointInTimeRecoverySpecification: pointInTimeRecoveryWireSpec(
              op.enabled,
              op.recoveryPeriodInDays
            ),
          })
        )
      );
      break;
    case 'contributorInsights': {
      let answered: string | undefined;
      await send(async () => {
        answered = (
          await client.send(
            new UpdateContributorInsightsCommand({
              TableName: tableName,
              ContributorInsightsAction: op.action,
              ...(op.mode !== undefined && {
                ContributorInsightsMode: op.mode as ContributorInsightsMode,
              }),
            })
          )
        ).ContributorInsightsStatus;
      });
      await waitForContributorInsightsSettled(client, tableName, undefined, op.action, scope, {
        ...settleWait,
        ...(answered !== undefined && { answeredStatus: answered }),
      });
      break;
    }
    case 'kinesisEnable':
      if (
        stage !== 'settle' &&
        !(await this.activeKinesisStreamArns(client, tableName).then(
          (arns) => arns.has(op.streamArn),
          () => false
        ))
      ) {
        try {
          await send(() =>
            client.send(
              new EnableKinesisStreamingDestinationCommand({
                TableName: tableName,
                StreamArn: op.streamArn,
                ...(op.precision !== undefined && {
                  EnableKinesisStreamingConfiguration: {
                    ApproximateCreationDateTimePrecision:
                      op.precision as ApproximateCreationDateTimePrecision,
                  },
                }),
              })
            )
          );
        } catch (error) {
          if (!(await this.kinesisStreaming(client, tableName, op.streamArn, error))) throw error;
        }
      }
      if (stage !== 'write') {
        await waitForKinesisEnableActive(client, tableName, op.streamArn, scope, settleWait);
      }
      break;
    case 'kinesisDisable':
      if (stage === 'settle') {
        await this.waitForKinesisDisableSettled(
          client,
          tableName,
          op.streamArn,
          scope,
          maskSecrets
        );
        break;
      }
      try {
        await send(() =>
          client.send(
            new DisableKinesisStreamingDestinationCommand({
              TableName: tableName,
              StreamArn: op.streamArn,
            })
          )
        );
        onSent?.();
      } catch (error) {
        if (await this.kinesisStreaming(client, tableName, op.streamArn, error)) throw error;
      }
      if (stage === 'write') break;
      await this.waitForKinesisDisableSettled(client, tableName, op.streamArn, scope, maskSecrets);
      throwIfDeadlineExpired();
      break;
    case 'kinesisPrecision':
      await waitForKinesisUpdatable(client, tableName, op.streamArn, scope, settleWait);
      try {
        await send(() =>
          client.send(
            new UpdateKinesisStreamingDestinationCommand({
              TableName: tableName,
              StreamArn: op.streamArn,
              UpdateKinesisStreamingConfiguration: {
                ApproximateCreationDateTimePrecision:
                  op.precision as ApproximateCreationDateTimePrecision,
              },
            })
          )
        );
      } catch (error) {
        if (
          !(error instanceof Error && error.name === 'ValidationException') ||
          !/already set to the desired value/i.test(describeAwsFailure(error).detail)
        ) {
          throw error;
        }
        this.logger.debug(
          maskSecrets(`Kinesis streaming precision on ${scope} is already ${op.precision}`)
        );
      }
      // The destination stays UPDATING for minutes after a precision change, so wait for it to
      // settle.
      await waitForKinesisPrecisionSettled(
        client,
        tableName,
        op.streamArn,
        op.precision,
        scope,
        settleWait
      );
      break;
    case 'putTablePolicy':
    case 'putStreamPolicy': {
      const arn = await arnFor(op.kind === 'putTablePolicy' ? 'tableArn' : 'streamArn');
      await send(() =>
        client.send(new PutResourcePolicyCommand({ ResourceArn: arn, Policy: op.document }))
      );
      break;
    }
    case 'deleteTablePolicy':
    case 'deleteStreamPolicy': {
      if (op.kind === 'deleteStreamPolicy' && (await describe()).streamArn === undefined) break;
      const arn = await arnFor(op.kind === 'deleteTablePolicy' ? 'tableArn' : 'streamArn');
      try {
        await send(() => client.send(new DeleteResourcePolicyCommand({ ResourceArn: arn })));
      } catch (error) {
        if (!(error instanceof PolicyNotFoundException)) throw error;
      }
      break;
    }
    case 'indexContributorInsights': {
      let answered: string | undefined;
      await send(async () => {
        answered = (
          await client.send(
            new UpdateContributorInsightsCommand({
              TableName: tableName,
              IndexName: op.indexName,
              ContributorInsightsAction: op.action,
              ...(op.mode !== undefined && {
                ContributorInsightsMode: op.mode as ContributorInsightsMode,
              }),
            })
          )
        ).ContributorInsightsStatus;
      });
      await waitForContributorInsightsSettled(
        client,
        tableName,
        op.indexName,
        op.action,
        `index ${op.indexName} of ${scope}`,
        { ...settleWait, ...(answered !== undefined && { answeredStatus: answered }) }
      );
      break;
    }
    case 'untagStream': {
      if ((await describe()).streamArn === undefined) break;
      const arn = await arnFor('streamArn');
      await send(() =>
        client.send(new UntagResourceCommand({ ResourceArn: arn, TagKeys: op.keys }))
      );
      recordTagWrite('AWS::DynamoDB::GlobalTable', arn, [], op.keys);
      break;
    }
    case 'tagStream': {
      const arn = await arnFor('streamArn');
      await send(() => client.send(new TagResourceCommand({ ResourceArn: arn, Tags: op.tags })));
      recordTagWrite(
        'AWS::DynamoDB::GlobalTable',
        arn,
        op.tags.map(({ Key, Value }) => [Key, Value] as const),
        []
      );
      break;
    }
  }
  this.logger.debug(maskSecrets(`Applied ${op.kind} to ${scope}`));
}

export async function retrySettlingRefusal(
  this: DynamoDBGlobalTableProvider,
  call: () => Promise<unknown>,
  label: string,
  maskSecrets: SecretMasker
): Promise<void> {
  const watch = startInterruptWatch(maskSecrets(`DynamoDB ${label}`));
  try {
    let delayMs = SETTLING_RETRY_INITIAL_MS;
    let lastRefusal: unknown;
    for (let attempt = 1; ; attempt++) {
      throwIfDeadlineExpired(lastRefusal);
      try {
        await call();
        return;
      } catch (error) {
        const detail = describeAwsFailure(error).detail;
        const name = error instanceof Error ? error.name : '';
        const settling =
          /being enabled|being updated|please retry later|backups are being/i.test(detail) ||
          name === 'ResourceInUseException' ||
          name === 'LimitExceededException' ||
          isResourcePolicyPrincipalError(detail);
        if (!settling || attempt >= SETTLING_RETRY_ATTEMPTS) throw error;
        lastRefusal = error;
        this.logger.debug(
          maskSecrets(
            `Transient refusal of ${label} (attempt ${attempt}/${SETTLING_RETRY_ATTEMPTS}): ` +
              `${detail} - retrying in ${delayMs}ms`
          )
        );
        await deadlineRetrySleep(delayMs, error);
        if (watch.isInterrupted()) throw watch.onInterrupted();
        delayMs = Math.min(delayMs * 2, 30000);
      }
    }
  } finally {
    watch.dispose();
  }
}

export async function sendLocalSettingUpdate(
  this: DynamoDBGlobalTableProvider,
  input: UpdateTableCommandInput,
  fromTemplate: boolean,
  what: string,
  tableName: string,
  logicalId: string,
  maskSecrets: SecretMasker
): Promise<void> {
  try {
    markUnsettled(input.SSESpecification !== undefined ? 'SSESpecification' : 'Replicas');
    await this.dynamoDBClient.send(new UpdateTableCommand(input));
    await this.waitForGlobalTableSettled(tableName, logicalId, maskSecrets, 'ends-on-interrupt');
  } catch (error) {
    if (fromTemplate || isInterruptedWaitError(error)) throw error;
    this.logger.debug(
      maskSecrets(
        `Could not bring the ${what} of ${tableName} to the declared one: ` +
          describeAwsFailure(error).detail
      )
    );
    this.logger.warn(
      maskSecrets(
        `${tableName} does not hold its declared ${what}, and setting it failed ` +
          `(${describeAwsFailure(error).summary}).` +
          relayedEncryptionChangeLimit(describeAwsFailure(error).detail) +
          ` The next deploy that updates this table tries again.`
      )
    );
  }
}

function hasReplicaReads(
  table: TableDescription,
  update: UpdateReplicationGroupMemberAction
): boolean {
  const read = update.ProvisionedThroughputOverride?.ReadCapacityUnits;
  if (read !== undefined && table.ProvisionedThroughput?.ReadCapacityUnits !== read) return false;
  return (update.GlobalSecondaryIndexes ?? []).every((expected) => {
    const units = expected.ProvisionedThroughputOverride?.ReadCapacityUnits;
    if (units === undefined) return true;
    const index = table.GlobalSecondaryIndexes?.find((gsi) => gsi.IndexName === expected.IndexName);
    return index?.ProvisionedThroughput?.ReadCapacityUnits === units;
  });
}

export async function waitForGlobalTableSettled(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  logicalId: string,
  maskSecrets: SecretMasker,
  onInterrupt: OnInterrupt,
  opts: {
    writeBounds?: { minCapacity: number; maxCapacity: number };
    replicaUpdate?: UpdateReplicationGroupMemberAction;
    region?: string;
    budget?: ElapsedBudget | undefined;
    maxPolls?: number;
    ignoreIndexes?: boolean;
  } = {}
): Promise<TableDescription> {
  const wait = beginDeleteWait(
    opts.maxPolls ?? GLOBAL_TABLE_ACTIVE_WAIT_ATTEMPTS,
    opts.budget,
    'AWS::DynamoDB::GlobalTable'
  );
  const watch = startInterruptWatch(
    maskSecrets(`DynamoDB global table ${tableName} settling after an update`)
  );
  const reads = waitReads(this.logger, `Table ${tableName}`, onInterrupt, maskSecrets);
  // Settled except for an index still UPDATING.
  let settledTable: TableDescription | undefined;
  try {
    while (wait.nextPoll()) {
      if (onInterrupt === 'ends-on-interrupt' && watch.isInterrupted()) throw watch.onInterrupted();
      const response = await reads.next(() =>
        this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName }))
      );
      if (response === undefined) {
        await deadlineSleep(1000);
        continue;
      }
      const table = response.Table;
      const writes = table?.ProvisionedThroughput?.WriteCapacityUnits;
      settledTable = undefined;
      if (
        table?.TableStatus === 'ACTIVE' &&
        (opts.writeBounds === undefined ||
          (writes !== undefined &&
            writes >= opts.writeBounds.minCapacity &&
            writes <= opts.writeBounds.maxCapacity)) &&
        table.SSEDescription?.Status !== 'UPDATING' &&
        (table.Replicas ?? []).every((r) => r.ReplicaStatus === 'ACTIVE')
      ) {
        const region = opts.replicaUpdate?.RegionName ?? opts.region;
        const replica =
          region === undefined
            ? undefined
            : await reads.next(() =>
                this.getRegionalClient(region).send(
                  new DescribeTableCommand({ TableName: tableName })
                )
              );
        if (
          region === undefined ||
          (replica?.Table?.TableStatus === 'ACTIVE' &&
            (!opts.replicaUpdate || hasReplicaReads(replica.Table, opts.replicaUpdate)))
        ) {
          settledTable = table;
          // The delete path passes a budget and waits for the indexes itself.
          if (
            opts.budget !== undefined ||
            opts.ignoreIndexes === true ||
            !(hasUpdatingTableIndex(table) || hasUpdatingTableIndex(replica?.Table))
          ) {
            return table;
          }
        }
      }
      await deadlineSleep(1000);
    }
  } finally {
    watch.dispose();
  }
  if (settledTable !== undefined) {
    this.logger.warn(
      maskSecrets(
        `Indexes on ${tableName} (${logicalId}) were still being updated after ${wait.pollsRun}s. ` +
          'Proceeding; AWS may refuse the next change to the table.'
      )
    );
    return settledTable;
  }
  throw new ProvisioningError(
    maskSecrets(
      opts.writeBounds
        ? `Table ${tableName} and its replicas did not settle within ${wait.pollsRun} polls with write capacity ` +
            `inside the new bounds${reads.note()}. Check Application Auto Scaling activity and retry the deployment.`
        : opts.replicaUpdate
          ? `Table ${tableName} and its replica in ${opts.replicaUpdate.RegionName} did not settle within ${wait.pollsRun} polls${wait.note()}${reads.note()}. ` +
            'Check the regional table status and table and index read capacities before retrying.'
          : `Table ${tableName} and its replicas did not settle within ${wait.pollsRun} polls${wait.note()}${reads.note()}`
    ),
    'AWS::DynamoDB::GlobalTable',
    logicalId,
    tableName
  );
}

export async function dropReplicaForDelete(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  removeProtection: boolean,
  logicalId: string,
  budget: ElapsedBudget,
  maskSecrets: SecretMasker
): Promise<void> {
  await this.dropReplicasForDelete(
    tableName,
    [region],
    [],
    removeProtection,
    logicalId,
    budget,
    maskSecrets
  );
}

/**
 * DynamoDB throttles a second deletion-protection change soon after the first, so the restore
 * waits that window out once.
 */
export async function restoreReplicaDeletionProtection(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  logicalId: string,
  maskSecrets: SecretMasker,
  reason: string
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      if (attempt === 1) {
        await this.waitForGlobalTableSettled(tableName, logicalId, maskSecrets, 'finishes', {
          region,
          maxPolls: REPLICA_PROTECTION_SETTLE_POLLS,
          // The replica is unprotected until the write below.
          ignoreIndexes: true,
        }).catch(() => undefined);
      }
      await this.writeReplicaDeletionProtection(tableName, region, true);
      return;
    } catch (restoreError) {
      if (
        attempt === 1 &&
        restoreError instanceof Error &&
        restoreError.name === 'ThrottlingException'
      ) {
        await deadlineRetrySleep(DELETION_PROTECTION_REFLIP_MS, restoreError);
        continue;
      }
      try {
        this.logger.debug(
          maskSecrets(
            `Could not restore DeletionProtectionEnabled on the ${region} replica of ` +
              `${tableName}: ${describeAwsFailure(restoreError).detail}`
          )
        );
        const head = maskSecrets(
          `The ${region} replica of ${tableName} was not deleted (${reason}), and its ` +
            `deletion protection, which this destroy turned off, could not be turned back on ` +
            `(${describeAwsFailure(restoreError).summary}). It is LEFT UNPROTECTED. ` +
            `To restore it, run: `
        );
        const command = pasteableAwsCommand(
          maskSecrets
        )`aws dynamodb update-table --table-name ${tableName} --deletion-protection-enabled --region ${region}`.render();
        this.logger.warn(safeMsg`${head}${command}`);
      } catch {
        // A throwing logger must not replace the drop error on its way out.
      }
      return;
    }
  }
}

export async function waitForRegionalCopyReleased(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  maskSecrets: SecretMasker
): Promise<boolean> {
  const client = this.getRegionalClient(region);
  const watch = startInterruptWatch(
    maskSecrets(`DynamoDB ${region} copy of ${tableName} to finish deleting`)
  );
  let announced = false;
  try {
    for (let poll = 0; poll < REPLICA_COPY_RELEASE_POLLS; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      let status: string | undefined;
      try {
        const response = await client.send(new DescribeTableCommand({ TableName: tableName }));
        status = response.Table?.TableStatus;
      } catch (probeError) {
        if (probeError instanceof ResourceNotFoundException) return true;
        this.logger.debug(
          maskSecrets(
            `Could not read the ${region} copy of ${tableName}: ${describeAwsFailure(probeError).detail}`
          )
        );
        return false;
      }
      if (status !== 'DELETING') return false;
      if (!announced) {
        this.logger.info(
          maskSecrets(
            `The ${region} copy of ${tableName} is still being deleted; waiting for it before adding the replica`
          )
        );
        announced = true;
      }
      await deadlineSleep(REPLICA_COPY_RELEASE_POLL_MS);
    }
    return false;
  } finally {
    watch.dispose();
  }
}
