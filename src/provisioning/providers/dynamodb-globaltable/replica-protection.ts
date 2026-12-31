import {
  DynamoDBClient,
  DescribeTableCommand,
  UpdateTableCommand,
  type ReplicationGroupUpdate,
  type CreateReplicationGroupMemberAction,
  type ReplicaDescription,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { isInterruptedWaitError, startInterruptWatch } from '../../interrupt-watch.js';
import { beginDeleteWait } from '../dynamodb-delete-budget.js';
import { ElapsedBudget } from '../../../utils/elapsed-budget.js';
import type { SecretMasker } from '../../../types/resource.js';
import { markAttemptedItems, markUnsettled, isUnsettled } from './projection.js';
import {
  DISASSOCIATION_PROTECTION_KEY,
  isMultiRegionReplicaSet,
  readReplicaDisassociationProtection,
  localReplicaEntry,
  readReplicaKmsMasterKeyId,
  readReplicaTableClass,
  UNUSABLE,
  readReplicaDeletionProtection,
} from './replica-shape.js';
import {
  REPLICA_COPY_RELEASE_POLL_MS,
  REPLICA_PROTECTION_SETTLE_POLLS,
  REPLICA_PROTECTION_SETTLE_POLL_MS,
  REPLICA_COPY_RELEASE_ATTEMPTS,
  isReplicaCopyExistsRefusal,
  asRecord,
} from './capacity.js';
import type { ThroughputDiagnostic } from './throughput.js';
import {
  fixedReplicaReads,
  toSdkReplicaGlobalSecondaryIndexes,
  toSdkReplicaThroughputOverrides,
} from './gsi-diff.js';
import { undeclaredLimitResets, type DeployRegionReadLimits } from './replica-limit-updates.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import {
  deadlineRetrySleep,
  deadlineSleep,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { waitReads } from '../../status-read-again.js';

export async function addReplica(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  replica: Record<string, unknown>,
  region: string,
  logicalId: string,
  billingMode: string,
  diagnostics?: ThroughputDiagnostic[],
  maskSecrets: SecretMasker = (text) => text,
  deployLimits: DeployRegionReadLimits = { table: false, indexes: new Set() }
): Promise<void> {
  const create: CreateReplicationGroupMemberAction = {
    RegionName: region,
  };
  // Read the CFn spellings `SSESpecification.KMSMasterKeyId` and `TableClass`, not the SDK member
  // names.
  const kmsMasterKeyId = readReplicaKmsMasterKeyId(replica);
  if (kmsMasterKeyId !== undefined) {
    create.KMSMasterKeyId = kmsMasterKeyId;
  }
  const replicaIndexes = toSdkReplicaGlobalSecondaryIndexes(
    replica['GlobalSecondaryIndexes'],
    billingMode,
    diagnostics,
    maskSecrets
  );
  const resets =
    billingMode === 'PROVISIONED' ? undefined : undeclaredLimitResets(replica, deployLimits);
  if (replicaIndexes || resets?.indexes.length) {
    create.GlobalSecondaryIndexes = [...(replicaIndexes ?? []), ...(resets?.indexes ?? [])];
  }
  const tableOverrides = toSdkReplicaThroughputOverrides(
    replica,
    billingMode,
    diagnostics,
    {},
    maskSecrets
  );
  if (tableOverrides.ProvisionedThroughputOverride) {
    create.ProvisionedThroughputOverride = tableOverrides.ProvisionedThroughputOverride;
  }
  const readLimit = tableOverrides.OnDemandThroughputOverride ?? resets?.table;
  if (readLimit) {
    create.OnDemandThroughputOverride = readLimit;
  }
  const tableClass = readReplicaTableClass(replica);
  if (tableClass !== undefined) {
    create.TableClassOverride = tableClass;
  }

  const replicaUpdates: ReplicationGroupUpdate[] = [{ Create: create }];

  // Retry only if the region's same-named table is DELETING: it lingers after leaving the source's
  // Replicas[]. Never wait out or remove a live one.
  for (let attempt = 1; ; attempt++) {
    throwIfDeadlineExpired();
    try {
      markUnsettled('Replicas');
      await this.dynamoDBClient.send(
        new UpdateTableCommand({
          TableName: tableName,
          ReplicaUpdates: replicaUpdates,
        })
      );
      markAttemptedItems('Replicas', [region]);
      break;
    } catch (error) {
      if (attempt >= REPLICA_COPY_RELEASE_ATTEMPTS || !isReplicaCopyExistsRefusal(error)) {
        throw error;
      }
      if (!(await this.waitForRegionalCopyReleased(tableName, region, maskSecrets))) throw error;
      // Wait one more interval: the source table's view of the region can trail the region itself.
      await deadlineRetrySleep(REPLICA_COPY_RELEASE_POLL_MS, error);
    }
  }

  await this.waitForReplicaActive(tableName, region, logicalId, undefined, maskSecrets);

  // DynamoDB silently drops ProvisionedThroughputOverride on a replica Create; it only holds when
  // sent as an Update.
  const provisionedIndexes = replicaIndexes?.filter((i) => i.ProvisionedThroughputOverride);
  if (create.ProvisionedThroughputOverride || provisionedIndexes?.length) {
    await this.waitForGlobalTableSettled(tableName, logicalId, maskSecrets, 'ends-on-interrupt');
    const replicaUpdate = {
      RegionName: region,
      ...(create.ProvisionedThroughputOverride && {
        ProvisionedThroughputOverride: create.ProvisionedThroughputOverride,
      }),
      ...(provisionedIndexes?.length && { GlobalSecondaryIndexes: provisionedIndexes }),
    };
    await this.dynamoDBClient.send(
      new UpdateTableCommand({
        TableName: tableName,
        ReplicaUpdates: [{ Update: replicaUpdate }],
      })
    );
    const fixed = fixedReplicaReads(replica, replicaUpdate);
    await this.waitForGlobalTableSettled(
      tableName,
      logicalId,
      maskSecrets,
      'ends-on-interrupt',
      fixed ? { replicaUpdate: fixed } : {}
    );
  }

  // A new replica starts unprotected, so only `true` needs a call.
  const protect = readReplicaDeletionProtection(replica, region, (message) =>
    this.logger.warn(maskSecrets(message))
  );
  if (protect === true) {
    await this.setReplicaDeletionProtection(tableName, region, true, logicalId, maskSecrets);
  }
}

export async function setReplicaDeletionProtection(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  enabled: boolean,
  logicalId: string,
  maskSecrets: SecretMasker,
  budget?: ElapsedBudget
): Promise<void> {
  await this.sendReplicaDeletionProtection(tableName, region, enabled, logicalId, maskSecrets, {
    budget,
  });
  await this.waitForReplicaProtectionSettled(
    tableName,
    region,
    enabled,
    logicalId,
    maskSecrets,
    budget
  );
}

export async function sendReplicaDeletionProtection(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  enabled: boolean,
  logicalId: string,
  maskSecrets: SecretMasker,
  opts: { budget?: ElapsedBudget | undefined } = {}
): Promise<void> {
  await this.waitForGlobalTableSettled(tableName, logicalId, maskSecrets, 'ends-on-interrupt', {
    ...opts,
    region,
  });
  throwIfDeadlineExpired();
  await this.writeReplicaDeletionProtection(tableName, region, enabled);
}

export async function writeReplicaDeletionProtection(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  enabled: boolean
): Promise<void> {
  markUnsettled('Replicas');
  await this.getRegionalClient(region).send(
    new UpdateTableCommand({ TableName: tableName, DeletionProtectionEnabled: enabled })
  );
}

/**
 * A cross-region protection change puts replica and source into UPDATING; until done the source
 * refuses replica updates and drops.
 */
export async function waitForReplicaProtectionSettled(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  enabled: boolean,
  logicalId: string,
  maskSecrets: SecretMasker,
  budget?: ElapsedBudget,
  member:
    | 'DeletionProtectionEnabled'
    | 'DisassociationProtectionEnabled' = 'DeletionProtectionEnabled',
  replicaClient: DynamoDBClient = this.getRegionalClient(region)
): Promise<void> {
  const wait = beginDeleteWait(
    REPLICA_PROTECTION_SETTLE_POLLS,
    budget,
    'AWS::DynamoDB::GlobalTable'
  );
  const what =
    member === 'DeletionProtectionEnabled' ? 'deletion-protection' : 'disassociation-protection';
  const watch = startInterruptWatch(
    maskSecrets(`DynamoDB replica ${region} ${what} change on ${tableName}`)
  );
  const reads = waitReads(this.logger, `Table ${tableName}`, 'ends-on-interrupt', maskSecrets);
  try {
    while (wait.nextPoll()) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      const replica = await reads.next(() =>
        replicaClient.send(new DescribeTableCommand({ TableName: tableName }))
      );
      if (replica?.Table?.TableStatus === 'ACTIVE' && replica.Table[member] === enabled) {
        const source = await reads.next(() =>
          this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName }))
        );
        if (source?.Table?.TableStatus === 'ACTIVE') return;
      }
      await deadlineSleep(REPLICA_PROTECTION_SETTLE_POLL_MS);
    }
  } finally {
    watch.dispose();
  }
  throw new ProvisioningError(
    maskSecrets(
      `${member}=${enabled} on the ${region} replica of ${tableName} did not ` +
        `settle within ${wait.pollsRun} polls${wait.note()}${reads.note()}`
    ),
    'AWS::DynamoDB::GlobalTable',
    logicalId,
    tableName
  );
}

export async function convergeReplicaDeletionProtection(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  logicalId: string,
  currentRegion: string,
  previousProperties: Record<string, unknown>,
  properties: Record<string, unknown>,
  addedRegions: ReadonlySet<unknown>,
  // `drift --revert`: a read-back omits protection when its read failed, so absence is unknown,
  // never "unprotect".
  desiredFromReadback: boolean,
  warn: (message: string) => void,
  maskSecrets: SecretMasker
): Promise<void> {
  const desired = Array.isArray(properties['Replicas'])
    ? (properties['Replicas'] as unknown[])
    : [];
  for (const entry of desired) {
    const replica = asRecord(entry);
    const region = replica?.['Region'];
    if (typeof region !== 'string' || region === currentRegion || addedRegions.has(region)) {
      continue;
    }
    const declared = readReplicaDeletionProtection(replica, region, warn);
    if (declared === UNUSABLE) continue;
    if (declared === undefined && desiredFromReadback) continue;
    const previous = readReplicaDeletionProtection(
      localReplicaEntry(previousProperties, region),
      region
    );
    const newDpe = declared ?? false;
    const oldDpe = previous === UNUSABLE ? undefined : (previous ?? false);
    if (oldDpe !== undefined && newDpe !== oldDpe) {
      if (oldDpe && declared === undefined) {
        warn(
          `Auto-disabling DeletionProtectionEnabled on the ${region} replica of ` +
            `${tableName}: the template no longer sets it for that replica. Set it ` +
            `to false explicitly to silence this warning.`
        );
      }
      throwIfDeadlineExpired();
      await this.setReplicaDeletionProtection(tableName, region, newDpe, logicalId, maskSecrets);
      continue;
    }
    if (declared === undefined) continue;
    let live: boolean | undefined;
    try {
      const described = await this.getRegionalClient(region).send(
        new DescribeTableCommand({ TableName: tableName })
      );
      live = described.Table?.DeletionProtectionEnabled;
    } catch (readError) {
      this.logger.debug(
        maskSecrets(
          `Could not read DeletionProtectionEnabled on the ${region} replica of ${tableName}: ` +
            describeAwsFailure(readError).detail
        )
      );
    }
    if (typeof live === 'boolean' && live !== newDpe) {
      throwIfDeadlineExpired();
      await this.setReplicaDeletionProtection(tableName, region, newDpe, logicalId, maskSecrets);
    }
  }
}

/**
 * A removed value sends nothing, except a state replay must never leave protection weaker than the
 * record it restores.
 */
export async function convergeReplicaDisassociationProtection(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  logicalId: string,
  currentRegion: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown> | undefined,
  origin: 'template' | 'replay' | 'readback',
  warn: (message: string) => void,
  maskSecrets: SecretMasker,
  unlistedRegions: readonly string[] = []
): Promise<void> {
  const desired = Array.isArray(properties['Replicas'])
    ? (properties['Replicas'] as unknown[])
    : [];
  let wrote = false;
  // A single-Region table must get no write: DynamoDB answers a solo UpdateTable {false} there
  // with a 500.
  const multiRegion = isMultiRegionReplicaSet(properties);
  for (const entry of desired) {
    const replica = asRecord(entry);
    const region = replica?.['Region'];
    if (typeof region !== 'string' || region === '' || unlistedRegions.includes(region)) continue;
    const declared = readReplicaDisassociationProtection(replica);
    const previous =
      previousProperties === undefined
        ? undefined
        : readReplicaDisassociationProtection(localReplicaEntry(previousProperties, region));
    const clientFor = (): DynamoDBClient =>
      region === currentRegion ? this.dynamoDBClient : this.getRegionalClient(region);
    const readLive = async (): Promise<boolean | undefined> => {
      const client = clientFor();
      try {
        const described = await client.send(new DescribeTableCommand({ TableName: tableName }));
        return described.Table?.DisassociationProtectionEnabled;
      } catch (readError) {
        this.logger.debug(
          maskSecrets(
            `Could not read ${DISASSOCIATION_PROTECTION_KEY} on the ${region} replica of ` +
              `${tableName}: ${describeAwsFailure(readError).detail}`
          )
        );
        return undefined;
      }
    };
    if (!multiRegion) {
      if (declared !== undefined) {
        const message =
          `${DISASSOCIATION_PROTECTION_KEY}=${declared} on the ${region} replica of ` +
          `${tableName} is not sent: DynamoDB applies it only to a replica of a multi-Region ` +
          "global table, and this table's Replicas name a single Region.";
        const justShrunk =
          previousProperties !== undefined && isMultiRegionReplicaSet(previousProperties);
        if (origin === 'template' && (justShrunk || declared !== previous)) warn(message);
        else this.logger.debug(maskSecrets(message));
      } else if (
        origin !== 'readback' &&
        replica?.[DISASSOCIATION_PROTECTION_KEY] === undefined &&
        previous !== undefined
      ) {
        warn(
          `${DISASSOCIATION_PROTECTION_KEY} was removed from the ${region} replica of ` +
            `${tableName}, whose Replicas now name a single Region, so nothing is sent and ` +
            `the replica keeps its current setting (${previous} when last deployed).`
        );
      }
      continue;
    }
    if (declared === undefined) {
      if (replica?.[DISASSOCIATION_PROTECTION_KEY] !== undefined || previous === undefined) {
        continue;
      }
      if (origin === 'template') {
        warn(
          `${DISASSOCIATION_PROTECTION_KEY} was removed from the ${region} replica of ` +
            `${tableName}; DynamoDB keeps the replica's current setting (${previous} when ` +
            `last deployed), so nothing is sent. Declare it to change it.`
        );
      } else if (origin === 'replay' && previous === false && (await readLive()) === false) {
        throwIfDeadlineExpired();
        await this.setReplicaDisassociationProtection(
          tableName,
          region,
          clientFor(),
          true,
          logicalId,
          maskSecrets
        );
        wrote = true;
      }
      continue;
    }
    const changed = declared !== previous || isUnsettled('Replicas');
    const live = await readLive();
    if (live === declared) continue;
    if (live === undefined && !changed) continue;
    throwIfDeadlineExpired();
    await this.setReplicaDisassociationProtection(
      tableName,
      region,
      clientFor(),
      declared,
      logicalId,
      maskSecrets
    );
    wrote = true;
  }
  // Settle the whole table: later steps get ResourceInUseException while any other replica is
  // UPDATING.
  if (wrote)
    await this.waitForGlobalTableSettled(tableName, logicalId, maskSecrets, 'ends-on-interrupt');
}

export async function setReplicaDisassociationProtection(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  client: DynamoDBClient,
  enabled: boolean,
  logicalId: string,
  maskSecrets: SecretMasker
): Promise<void> {
  await this.waitForGlobalTableSettled(
    tableName,
    logicalId,
    maskSecrets,
    'ends-on-interrupt',
    client === this.dynamoDBClient ? {} : { region }
  );
  throwIfDeadlineExpired();
  markUnsettled('Replicas');
  this.logger.debug(
    maskSecrets(
      `Sending UpdateTable ${DISASSOCIATION_PROTECTION_KEY}=${enabled} to the ${region} replica of ${tableName}`
    )
  );
  await client.send(
    new UpdateTableCommand({ TableName: tableName, DisassociationProtectionEnabled: enabled })
  );
  await this.waitForReplicaProtectionSettled(
    tableName,
    region,
    enabled,
    logicalId,
    maskSecrets,
    undefined,
    DISASSOCIATION_PROTECTION_KEY,
    client
  );
}

export async function convergeReplicaSettings(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  logicalId: string,
  currentRegion: string,
  properties: Record<string, unknown>,
  addedRegions: ReadonlySet<unknown>,
  maskSecrets: SecretMasker
): Promise<void> {
  const desired = Array.isArray(properties['Replicas'])
    ? (properties['Replicas'] as unknown[])
    : [];
  const kept = desired
    .map(asRecord)
    .filter(
      (r): r is Record<string, unknown> =>
        typeof r?.['Region'] === 'string' &&
        r['Region'] !== currentRegion &&
        !addedRegions.has(r['Region'])
    );
  if (kept.every((r) => readReplicaTableClass(r) === undefined)) return;
  let liveReplicas: ReplicaDescription[] | undefined;
  let sourceClass: string | undefined;
  try {
    const described = await this.dynamoDBClient.send(
      new DescribeTableCommand({ TableName: tableName })
    );
    liveReplicas = described.Table?.Replicas;
    sourceClass = described.Table?.TableClassSummary?.TableClass;
  } catch (readError) {
    this.logger.debug(
      maskSecrets(
        `Could not read the replicas of ${tableName} to converge their table class: ` +
          describeAwsFailure(readError).detail
      )
    );
    return;
  }
  for (const replica of kept) {
    throwIfDeadlineExpired();
    const region = replica['Region'] as string;
    const live = liveReplicas?.find((r) => r.RegionName === region);
    if (!live) continue;
    const tableClass = readReplicaTableClass(replica);
    if (tableClass === undefined) continue;
    const liveClass = live.ReplicaTableClassSummary?.TableClass ?? sourceClass ?? 'STANDARD';
    if (tableClass === liveClass) {
      this.logger.debug(
        maskSecrets(`The ${region} replica of ${tableName} already holds its declared table class`)
      );
      continue;
    }
    this.logger.debug(
      maskSecrets(`Bringing the ${region} replica of ${tableName} to its declared table class`)
    );
    try {
      markUnsettled('Replicas');
      throwIfDeadlineExpired();
      await this.dynamoDBClient.send(
        new UpdateTableCommand({
          TableName: tableName,
          ReplicaUpdates: [{ Update: { RegionName: region, TableClassOverride: tableClass } }],
        })
      );
      await this.waitForGlobalTableSettled(tableName, logicalId, maskSecrets, 'ends-on-interrupt', {
        region,
      });
    } catch (convergeError) {
      if (isInterruptedWaitError(convergeError)) throw convergeError;
      this.logger.debug(
        maskSecrets(
          `Could not bring the ${region} replica of ${tableName} to its declared table class: ` +
            describeAwsFailure(convergeError).detail
        )
      );
      this.logger.warn(
        maskSecrets(
          `The ${region} replica of ${tableName} does not hold its declared TableClass, and ` +
            `setting it failed (${describeAwsFailure(convergeError).summary}). The next deploy ` +
            `that updates this table tries again.`
        )
      );
    }
  }
}
