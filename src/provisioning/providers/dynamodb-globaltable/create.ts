import { CreateTableCommand } from '@aws-sdk/client-dynamodb';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import type {
  ResourceCreateResult,
  CreateContext,
  RefuseCreateAfterReadsContext,
  SecretMasker,
} from '../../../types/resource.js';
import type { AutoScalingTargetSpec } from './capacity.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { createPhaseCommit } from './create-commit.js';
import { createPreflight } from './create-preflight.js';
import { createRequestPlan } from './create-request.js';
import type { VectorIndex } from '@aws-sdk/client-dynamodb';
import type { CfnTagEntry } from '../../tag-list.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';

/**
 * The `create` parameters and locals its final phase reads; that phase is the body's last statement, moved verbatim.
 */
export interface CreateLocals {
  tableName: string;
  logicalId: string;
  maskSecrets: SecretMasker;
  createVectorIndexes: VectorIndex[] | undefined;
  billingMode: string;
  wiringProperties: Record<string, unknown>;
  currentRegion: string;
  wiringReplicas: Record<string, unknown>[];
  registeredBeforeReplicas: AutoScalingTargetSpec[];
  replicas: Record<string, unknown>[];
  desiredReplicaTags: Map<Record<string, unknown>, CfnTagEntry[]>;
  resourceType: string;
  log: MaskedLogSinks;
  context: CreateContext | undefined;
  warn: (message: string) => void;
  properties: Record<string, unknown>;
  effectiveProperties: Record<string, unknown> | undefined;
  createdTableId: string | undefined;
}

/**
 * Create a DynamoDB Global Table (CDK TableV2).
 *
 * GlobalTable is built on the regular DynamoDB Table primitive: cdkd issues
 * `CreateTableCommand` first (which only creates the table in the local
 * region), waits for `ACTIVE`, then issues one `UpdateTableCommand` per
 * additional replica region via `ReplicaUpdates: [{ Create: {...} }]`.
 *
 * Streams must be enabled with `NEW_AND_OLD_IMAGES` when the table has any
 * cross-region replicas — AWS rejects the replica-add otherwise. cdkd
 * auto-enables them with an info log when the template omits it.
 *
 * Partial-create cleanup (PR #374-class): if any post-`CreateTableCommand`
 * wiring (wait ACTIVE → replica adds → TTL → Tags) throws, cdkd issues a
 * best-effort `DeleteTableCommand` so AWS is not left holding a billing
 * orphan with no cdkd state record. Cleanup failures escalate to WARN
 * with the exact `aws dynamodb delete-table --table-name <id>` recovery
 * command.
 */
export async function create(
  this: DynamoDBGlobalTableProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  // The caller's secret masker (issue #1932 item 3, adopted here by issue
  // #1997), extended by the table-name needle (issue #2177). Read
  // defensively — `create()` is also called by the import path, by the
  // rollback executor's reverse-replacement arm, and by tests, so it must not
  // care which caller it got. Every line below goes through `log`.
  const log = this.operationSinks(context, [
    [properties['TableName'], properties['TableName'] as string | undefined],
  ]);
  const maskSecrets: SecretMasker = log.mask;
  const warn = log.warn;
  log.debug(`Creating DynamoDB GlobalTable ${logicalId}`);
  const preflight = createPreflight.call(this, logicalId, resourceType, properties, context);
  const { desiredReplicaTags, tableName, billingMode } = preflight;
  const {
    currentRegion,
    replicas,
    createParams,
    effectiveProperties,
    wiringProperties,
    wiringReplicas,
    createVectorIndexes,
  } = await createRequestPlan.call(
    this,
    logicalId,
    resourceType,
    properties,
    context,
    log,
    preflight
  );

  // go-to-k/cdkd#5615: the targets a failed create has to take down itself.
  let registeredBeforeReplicas: AutoScalingTargetSpec[] = [];

  // go-to-k/cdkd#4606: the `TableId` CreateTable answered with, carried on
  // the created-before-failure mark so the journal needs no read of a table
  // whose failure (a describe that cannot run, say) may fail that read too.
  let createdTableId: string | undefined;
  try {
    const createOut = await (
      await this.getCreateClient()
    ).send(new CreateTableCommand(createParams));
    // An absent or empty id is dropped by `markCreatedBeforeFailure`.
    createdTableId = createOut?.TableDescription?.TableId;
    // go-to-k/cdkd#5511: report before the ACTIVE wait.
    reportCreatedResource(logicalId, resourceType, tableName, createdTableId);
    log.debug(`CreateTable initiated for ${log.value(tableName)}, waiting for ACTIVE`);
  } catch (error) {
    // CreateTable itself failed: no table this create can attribute to
    // itself, so no cleanup. A 5xx may hide a committed one; the engine's
    // retry then reads its collision as possibly replayed (#4639).
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create DynamoDB GlobalTable ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          tableName,
          cause
        )
    );
  }

  return createPhaseCommit.call(this, {
    tableName,
    logicalId,
    maskSecrets,
    createVectorIndexes,
    billingMode,
    wiringProperties,
    currentRegion,
    wiringReplicas,
    registeredBeforeReplicas,
    replicas,
    desiredReplicaTags,
    resourceType,
    log,
    context,
    warn,
    properties,
    effectiveProperties,
    createdTableId,
  });
}

/**
 * go-to-k/cdkd#7632: `create()`'s refusals made once the client's region is
 * read (`createRequestPlan`), awaited by a destroy-then-create replacement
 * before its delete. No AWS call; a refusal a state replay downgrades
 * (`replayingState`) is downgraded here too.
 */
export async function refuseCreateAfterReads(
  this: DynamoDBGlobalTableProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: RefuseCreateAfterReadsContext
): Promise<void> {
  // The sinks `create()` builds, so a refusal is masked the same way.
  const log = this.operationSinks(context, [
    [properties['TableName'], properties['TableName'] as string | undefined],
  ]);
  const preflight = createPreflight.call(this, logicalId, resourceType, properties, context);
  await createRequestPlan.call(this, logicalId, resourceType, properties, context, log, preflight);
}
