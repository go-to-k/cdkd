import {
  UpdateTableCommand,
  type UpdateTableCommandInput,
  type AttributeDefinition,
  type GlobalSecondaryIndex,
  type GlobalSecondaryIndexUpdate,
  type UpdateGlobalSecondaryIndexAction,
  type GlobalSecondaryIndexDescription,
} from '@aws-sdk/client-dynamodb';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../../utils/pasteable-command.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { getCurrentStackName } from '../../resource-name/stack-scope.js';
import type { SecretMasker } from '../../../types/resource.js';
import type { VectorIndexPlan } from '../../dynamodb-vector-indexes.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import { liveCapacityAlreadyMatches } from './capacity.js';
import { sameJsonValue } from './indexes.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * AWS takes one vector index add or remove per UpdateTable, and refuses changes while the table is
 * updating.
 */
export async function applyVectorIndexUpdates(
  this: DynamoDBTableProvider,
  physicalId: string,
  plan: VectorIndexPlan,
  desiredAttributeDefinitions: AttributeDefinition[] | undefined,
  maskSecrets: SecretMasker,
  beforeFirstOp: () => void,
  onCreated: (indexName: string) => void
): Promise<void> {
  const debug = (message: string): void => this.logger.debug(maskSecrets(message));
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  for (const name of plan.alreadyGone) {
    debug(
      `${this.vectorIndexScopeAt(name, physicalId, maskSecrets)} is recorded in cdkd state but ` +
        `not live; skipping its Delete (already removed)`
    );
  }
  for (const name of plan.adopted) {
    warn(
      `${this.vectorIndexScopeAt(name, physicalId, maskSecrets)} already exists in AWS with the ` +
        `declared definition but is absent from cdkd's recorded previous state, so its ` +
        `Create is being skipped. This usually means an earlier deploy created the index ` +
        `and then failed before state was written.`
    );
  }
  if (plan.ops.length === 0) return;
  await this.waitForTableAndIndexesActive(physicalId, undefined, { maskSecrets });
  beforeFirstOp();
  for (const op of plan.ops) {
    throwIfDeadlineExpired();
    const input: UpdateTableCommandInput = {
      TableName: physicalId,
      VectorIndexUpdates: [op],
    };
    if (op.Create && desiredAttributeDefinitions) {
      input.AttributeDefinitions = desiredAttributeDefinitions;
    }
    throwIfDeadlineExpired();
    await this.dynamoDBClient.send(new UpdateTableCommand(input));
    if (op.Create?.IndexName !== undefined) onCreated(op.Create.IndexName);
    await this.waitForTableAndIndexesActive(physicalId, undefined, { maskSecrets });
    debug(
      `${op.Create ? 'created' : 'deleted'} ` +
        this.vectorIndexScopeAt(
          op.Create?.IndexName ?? op.Delete?.IndexName,
          physicalId,
          maskSecrets
        )
    );
  }
}

/** AWS allows only one GSI create or delete per UpdateTable. */
export async function applyGsiUpdates(
  this: DynamoDBTableProvider,
  physicalId: string,
  resourceType: string,
  logicalId: string,
  previousGsis: GlobalSecondaryIndex[] | undefined,
  desiredGsis: GlobalSecondaryIndex[] | undefined,
  desiredAttributeDefinitions: AttributeDefinition[] | undefined,
  // Skip throughput updates for these: AWS rejects a capacity change equal to the current value.
  handledByBillingFlip: ReadonlySet<string>,
  // Delete only names AWS has, for idempotency; undefined disables the filter.
  liveIndexNames: ReadonlySet<string> | undefined,
  liveIndexByName: ReadonlyMap<string, GlobalSecondaryIndexDescription> | undefined,
  // False when live billing is PAY_PER_REQUEST: DescribeTable then reports {0, 0} capacity for
  // every index.
  liveCapacityComparable: boolean,
  onDemandCeilingsSendable: boolean,
  maskSecrets: SecretMasker,
  onCreated: (indexName: string) => void = () => undefined
): Promise<void> {
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  // Index names are resolved values and may be secrets: log only through these masked sinks.
  const debug = (message: string): void => this.logger.debug(maskSecrets(message));
  const prev = previousGsis ?? [];
  const desired = desiredGsis ?? [];
  const prevByName = new Map(prev.filter((g) => g.IndexName).map((g) => [g.IndexName!, g]));
  const desiredByName = new Map(desired.filter((g) => g.IndexName).map((g) => [g.IndexName!, g]));

  const ops: GlobalSecondaryIndexUpdate[] = [];

  for (const name of prevByName.keys()) {
    if (desiredByName.has(name)) continue;
    if (liveIndexNames !== undefined && !liveIndexNames.has(name)) {
      debug(
        `${this.indexScopeAt(name, physicalId, maskSecrets)} is recorded in cdkd state but ` +
          `not live; skipping its Delete (already removed)`
      );
      continue;
    }
    ops.push({ Delete: { IndexName: name } });
  }

  for (const [name, gsi] of desiredByName) {
    if (!prevByName.has(name)) {
      const live = liveIndexByName?.get(name);
      // Check KeySchema before the already-exists skip below, or a broken template is recorded in
      // state. That skip covers Creates left by a deploy that failed later.
      if (!gsi.KeySchema) {
        throw new ProvisioningError(
          `GlobalSecondaryIndex ${name} on DynamoDB table ${logicalId} is missing KeySchema`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      // A DELETING index is not live: skipping its Create would leave it missing.
      const recovered = live !== undefined && live.IndexStatus !== 'DELETING';
      if (recovered) {
        warn(
          `${this.indexScopeAt(name, physicalId, maskSecrets)} already exists in AWS ` +
            `but is absent ` +
            `from cdkd's recorded previous state, so its Create is being skipped. This ` +
            `usually means an earlier deploy created the index and then failed before ` +
            `state was written.`
        );
        // The skipped Create must still repair capacity and other settings, or state silently
        // diverges from AWS.
        const adopted: UpdateGlobalSecondaryIndexAction = { IndexName: name };
        let adoptedHasMember = false;
        if (
          liveCapacityComparable &&
          gsi.ProvisionedThroughput &&
          !handledByBillingFlip.has(name) &&
          !liveCapacityAlreadyMatches(live.ProvisionedThroughput, gsi.ProvisionedThroughput) &&
          !this.skipZeroCapacityIndexUpdate(
            name,
            physicalId,
            gsi.ProvisionedThroughput,
            maskSecrets
          )
        ) {
          adopted.ProvisionedThroughput = this.indexCapacityForSend(
            this.indexScopeAt(name, physicalId, maskSecrets),
            gsi.ProvisionedThroughput,
            maskSecrets
          );
          adoptedHasMember = true;
        }
        const adoptedWarm = this.warmThroughputOpFor(
          name,
          physicalId,
          gsi,
          undefined,
          live,
          maskSecrets
        );
        if (adoptedWarm) {
          adopted.WarmThroughput = adoptedWarm;
          adoptedHasMember = true;
        }
        const adoptedCeiling = this.indexCeilingForSend(
          name,
          physicalId,
          gsi,
          undefined,
          live,
          onDemandCeilingsSendable,
          maskSecrets
        );
        if (adoptedCeiling) {
          adopted.OnDemandThroughput = adoptedCeiling;
          adoptedHasMember = true;
        }
        if (adoptedHasMember) {
          ops.push({ Update: adopted });
        }
        // KeySchema/Projection are not compared: AWS normalizes the readback. `cdkd drift` takes
        // the top-level stack name.
        const stack = getCurrentStackName()?.split('~')[0];
        const driftCommand = pasteableCommand('cdkd drift', [
          stack !== undefined
            ? { value: stack, hole: 'stack', opts: { patternMatched: true } }
            : { hole: 'stack' },
        ]).command;
        warn(
          `${this.indexScopeAt(name, physicalId, maskSecrets)} was adopted from AWS rather ` +
            `than created, so cdkd could ` +
            `not verify ` +
            `its KeySchema / Projection match the template. Run ${proseQuoted(driftCommand, '`')} ` +
            `to confirm, and ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'), '`')} if AWS is the source of truth.`
        );
        continue;
      }
      this.warnRefusedWarmThroughput(
        this.indexScopeAt(name, physicalId, maskSecrets),
        gsi.WarmThroughput,
        maskSecrets
      );
      const createWarm = this.coerceWarmThroughputForSend(
        this.indexScopeAt(name, physicalId, maskSecrets),
        gsi.WarmThroughput,
        maskSecrets
      );
      ops.push({
        Create: {
          IndexName: name,
          KeySchema: gsi.KeySchema,
          Projection: gsi.Projection,
          ...(gsi.ProvisionedThroughput
            ? {
                ProvisionedThroughput: this.indexCapacityForSend(
                  this.indexScopeAt(name, physicalId, maskSecrets),
                  gsi.ProvisionedThroughput,
                  maskSecrets
                ),
              }
            : {}),
          ...(gsi.OnDemandThroughput
            ? {
                OnDemandThroughput: this.coerceOnDemandCeilingsForSend(
                  this.indexScopeAt(name, physicalId, maskSecrets),
                  gsi.OnDemandThroughput,
                  maskSecrets
                ),
              }
            : {}),
          ...(createWarm ? { WarmThroughput: createWarm } : {}),
        },
      });
    } else {
      const before = prevByName.get(name)!;
      // KeySchema/Projection are immutable and the diff keys GSIs by name, so an in-place edit
      // would be silently dropped: throw.
      if (
        !sameJsonValue(before.KeySchema, gsi.KeySchema) ||
        !sameJsonValue(before.Projection, gsi.Projection)
      ) {
        throw new ProvisioningError(
          `GlobalSecondaryIndex ${name} on DynamoDB table ${logicalId} changed its ` +
            `KeySchema or Projection, which DynamoDB cannot modify in place. Rename the ` +
            `index (so it is dropped and re-created) or replace the table.`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      const update: UpdateGlobalSecondaryIndexAction = { IndexName: name };
      let updateHasMember = false;
      if (
        gsi.ProvisionedThroughput &&
        !handledByBillingFlip.has(name) &&
        JSON.stringify(before.ProvisionedThroughput) !== JSON.stringify(gsi.ProvisionedThroughput)
      ) {
        if (
          liveCapacityComparable &&
          liveCapacityAlreadyMatches(
            liveIndexByName?.get(name)?.ProvisionedThroughput,
            gsi.ProvisionedThroughput
          )
        ) {
          debug(
            `${this.indexScopeAt(name, physicalId, maskSecrets)} already carries the ` +
              `requested capacity in AWS; skipping its throughput Update`
          );
        } else if (
          !this.skipZeroCapacityIndexUpdate(
            name,
            physicalId,
            gsi.ProvisionedThroughput,
            maskSecrets
          )
        ) {
          update.ProvisionedThroughput = this.indexCapacityForSend(
            this.indexScopeAt(name, physicalId, maskSecrets),
            gsi.ProvisionedThroughput,
            maskSecrets
          );
          updateHasMember = true;
        }
      }
      const warm = this.warmThroughputOpFor(
        name,
        physicalId,
        gsi,
        before,
        liveIndexByName?.get(name),
        maskSecrets
      );
      if (warm) {
        update.WarmThroughput = warm;
        updateHasMember = true;
      }
      const ceiling = this.indexCeilingForSend(
        name,
        physicalId,
        gsi,
        before,
        liveIndexByName?.get(name),
        onDemandCeilingsSendable,
        maskSecrets
      );
      if (ceiling) {
        update.OnDemandThroughput = ceiling;
        updateHasMember = true;
      }
      if (updateHasMember) {
        ops.push({ Update: update });
      }
    }
  }

  await this.runGsiOps(physicalId, ops, desiredAttributeDefinitions, maskSecrets, onCreated);
}

export async function runGsiOps(
  this: DynamoDBTableProvider,
  physicalId: string,
  ops: GlobalSecondaryIndexUpdate[],
  desiredAttributeDefinitions: AttributeDefinition[] | undefined,
  maskSecrets: SecretMasker,
  onCreated: (indexName: string) => void = () => undefined
): Promise<void> {
  const debug = (message: string): void => this.logger.debug(maskSecrets(message));
  for (const op of ops) {
    throwIfDeadlineExpired();
    const input: UpdateTableCommandInput = {
      TableName: physicalId,
      GlobalSecondaryIndexUpdates: [op],
    };
    if (op.Create && desiredAttributeDefinitions) {
      input.AttributeDefinitions = desiredAttributeDefinitions;
    }
    throwIfDeadlineExpired();
    await this.dynamoDBClient.send(new UpdateTableCommand(input));
    // Call only after the send resolves: a rejected Create started no index.
    if (op.Create?.IndexName !== undefined) onCreated(op.Create.IndexName);
    // The table turns ACTIVE while a new GSI is still building, and AWS rejects the next GSI op
    // until every index is ACTIVE.
    await this.waitForTableAndIndexesActive(physicalId, undefined, { maskSecrets });
    const verb = op.Create ? 'created' : op.Delete ? 'deleted' : 'updated';
    debug(
      `${verb} ${this.indexScopeAt(
        op.Create?.IndexName ?? op.Delete?.IndexName ?? op.Update?.IndexName,
        physicalId,
        maskSecrets
      )}`
    );
  }
}
