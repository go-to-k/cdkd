import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { graphQLSchemaApiId, resolverApiId } from '../../provisioning/providers/appsync/shared.js';
import { safeMsg } from '../../utils/display-safe.js';
import { noteRegeneratedSecrets, unrestoredSecretsSoFar } from './regenerated-scope.js';
import {
  leafReadsSecret,
  regeneratedSecretAddresses,
  revertRegeneratesSecret,
} from './regenerated-secrets.js';
import { deepEqual } from './plan/classify.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import { shownLogicalId } from './messages.js';
import { addRecordNames, createOpMasker } from './names.js';
import { recordFailedOpRevertFailure } from './replay-failed-failure.js';
import {
  recreateFailedReplacedDeleted,
  type ReplacedDeletedScope,
} from './replay-failed-replaced-deleted.js';
import { withRegeneratedVersions } from './replay-props.js';
import { ReplayResolvers } from './replay-secrets.js';
import type {
  CompletedOperation,
  FailedOperation,
  FailedOpReplayResult,
  RollbackExecutorContext,
  RollbackReplayResult,
} from './types.js';

const SCHEMA = 'AWS::AppSync::GraphQLSchema';
const RESOLVER = 'AWS::AppSync::Resolver';

/** AWS's refusal of a resolver whose field the live schema lacks. */
const NO_FIELD = /No field named|Type not found/;

const READS_AT_ONCE = 5;

export function isSchemaUpdate(op: { changeType: string; resourceType: string }): boolean {
  return op.changeType === 'UPDATE' && op.resourceType === SCHEMA;
}

/** The pre-deploy record of each resolver `ops` updated in place. */
export function inPlaceResolverRecords(
  ops: Iterable<
    Pick<
      FailedOperation,
      'logicalId' | 'changeType' | 'resourceType' | 'physicalId' | 'previousState'
    >
  >
): Map<string, ResourceState> {
  const out = new Map<string, ResourceState>();
  for (const { logicalId, changeType, resourceType, physicalId, previousState } of ops) {
    if (changeType !== 'UPDATE' || resourceType !== RESOLVER) continue;
    if (
      previousState !== undefined &&
      previousState.physicalId === (physicalId ?? previousState.physicalId)
    ) {
      out.set(logicalId, previousState);
    }
  }
  return out;
}

/** What a failed schema's revert, which runs before `completedOps` are reverted, may re-create. */
export function resolversBeforeCompleted(
  completedOps: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: ReadonlySet<string> = new Set()
): {
  leaveResolvers: ReadonlySet<string>;
  resolverRecords: ReadonlyMap<string, ResourceState>;
  unrestoredSecrets: ReadonlySet<string>;
} {
  const regenerating = completedOps.filter(
    (op) =>
      !orphanLogicalIds.has(op.logicalId) &&
      Object.hasOwn(stateResources, op.logicalId) &&
      revertRegeneratesSecret(op, stateResources)
  );
  const restored = regenerating.filter((op) =>
    deepEqual(
      stateResources[op.logicalId]!.properties?.['GenerateSecretString'],
      op.previousState?.properties?.['GenerateSecretString']
    )
  );
  // An earlier run of this rollback regenerated these.
  noteRegeneratedSecrets(restored.flatMap((op) => [...regeneratedSecretAddresses(op)]));
  const resolverRecords = inPlaceResolverRecords(
    completedOps.filter((op) => !orphanLogicalIds.has(op.logicalId))
  );
  return {
    resolverRecords,
    unrestoredSecrets: new Set(
      regenerating
        .filter((op) => !restored.includes(op))
        .flatMap((op) => [...regeneratedSecretAddresses(op)])
    ),
    leaveResolvers: new Set([
      ...orphanLogicalIds,
      ...completedOps.map((op) => op.logicalId).filter((id) => !resolverRecords.has(id)),
    ]),
  };
}

export interface LostResolversScope {
  /** Only schemas this replay put back. */
  revertedSchemas: readonly { logicalId: string }[];
  /** Orphaned, or its own operation is not reverted yet: its record may name another field. */
  leftAlone: ReadonlySet<string>;
  /** Pre-deploy records of resolvers updated in place: AWS refuses their revert once deleted. */
  previousRecords?: ReadonlyMap<string, ResourceState>;
  /** Secrets whose restore, which generates a new value, has not succeeded. */
  unrestoredSecrets: ReadonlySet<string> | undefined;
  stateResources: Record<string, ResourceState>;
  stackName: string;
  ctx: RollbackExecutorContext;
  result: RollbackReplayResult;
  options: ReplacedDeletedScope['options'];
}

/**
 * AppSync deletes the resolver of a field with the field. The deploy had no operation on it, so
 * nothing else in a rollback puts it back once the old schema is live again.
 *
 * Returns false when a resolver may still be missing: the caller keeps the journal, and a re-run
 * reverts the schema and checks again.
 */
export async function recreateLostResolvers(s: LostResolversScope): Promise<boolean> {
  const { stateResources, stackName, ctx, result, options } = s;
  if (s.revertedSchemas.length === 0 || options.forDestroy === true) return true;
  const apis = new Set(
    s.revertedSchemas
      .map(({ logicalId }) => stateResources[logicalId]?.physicalId)
      .filter((id) => typeof id === 'string')
      .map(graphQLSchemaApiId)
  );
  const candidates = Object.entries(stateResources).filter(
    ([logicalId, { resourceType, physicalId }]) =>
      resourceType === RESOLVER &&
      !s.leftAlone.has(logicalId) &&
      typeof physicalId === 'string' &&
      // A later attempt owns a record under another id.
      (s.previousRecords?.get(logicalId)?.physicalId ?? physicalId) === physicalId &&
      apis.has(resolverApiId(physicalId))
  );
  let settled = true;
  const interrupted = (): boolean => {
    if (options.isInterrupted?.() !== true) return false;
    result.interrupted = true;
    return true;
  };
  const failed = (scope: OpScope, error: unknown, what: string): void => {
    settled = false;
    if (interrupted()) return;
    ctx.logger.warn(what);
    recordFailedOpRevertFailure(
      { ctx, stackName, result, mask: scope.masker.mask },
      scope.op,
      'recreate-failed-replaced-deleted',
      error,
      undefined
    );
  };
  const lost: Array<[string, ResourceState]> = [];
  for (let at = 0; at < candidates.length; at += READS_AT_ONCE) {
    if (interrupted()) return false;
    const batch = candidates.slice(at, at + READS_AT_ONCE);
    const gone = await Promise.all(batch.map(([id, record]) => isGone(id, record)));
    lost.push(
      ...batch
        .filter((_, k) => gone[k])
        .map(([id, record]): [string, ResourceState] => [id, s.previousRecords?.get(id) ?? record])
    );
  }
  const resolver = new ReplayResolvers(ctx.region);
  for (const [logicalId, record] of lost) {
    if (interrupted()) return false;
    await recreate(logicalId, record);
  }
  return settled;

  async function isGone(logicalId: string, record: ResourceState): Promise<boolean> {
    try {
      const { provider } = ctx.providerRegistry.getProviderFor({
        resourceType: RESOLVER,
        provisionedBy: record.provisionedBy,
      });
      const live = await withGuardReadRetry(
        async () =>
          provider.readCurrentState?.(
            record.physicalId,
            logicalId,
            RESOLVER,
            record.properties ?? {}
          ),
        'resolver check',
        { silent: true }
      );
      return live === RESOURCE_NOT_FOUND;
    } catch (error) {
      failed(
        opScope(ctx, logicalId, record, new Map()),
        error,
        safeMsg`  Rollback: could not check whether resolver ${shownLogicalId(logicalId)} still exists, which AWS deletes when a schema change removes its field. To leave it as it is, pass --orphan with its logical id to the rollback command`
      );
      return false;
    }
  }

  async function recreate(logicalId: string, record: ResourceState): Promise<void> {
    const secrets: RecordedSecretValues = new Map();
    const scope = opScope(ctx, logicalId, record, secrets);
    if (
      leafReadsSecret(
        JSON.stringify(record.properties ?? {}),
        new Set([...(s.unrestoredSecrets ?? []), ...unrestoredSecretsSoFar()])
      )
    ) {
      failed(
        scope,
        new Error('The secret it reads is not restored yet, and its restore generates a new value'),
        safeMsg`  Rollback: resolver ${shownLogicalId(logicalId)} is gone from AWS, and is not put back until the secret it reads is restored. To put it back with the secret as it is, pass --orphan with the logical id of the secret to the rollback command`
      );
      return;
    }
    const replay: FailedOpReplayResult = {
      failures: 0,
      warnings: 0,
      skipped: 0,
      interrupted: false,
      orphaned: [],
      rolledBackCreates: [],
      remainingFailedOps: [],
      leftInPlace: 0,
    };
    // A create whose answer is lost leaves the resolver at the new value: do not name an old version.
    const current = stateResources[logicalId]!;
    const unnamed = withRegeneratedVersions(current, resolver, new Map(), ctx.region);
    if (unnamed !== current) {
      stateResources[logicalId] = unnamed;
      await options.afterOp?.(logicalId);
    }
    try {
      await recreateFailedReplacedDeleted(
        {
          op: scope.op,
          stateResources,
          stackName,
          ctx,
          result: replay,
          mask: scope.masker.mask,
          secrets,
          resolver,
          options,
          newCopy: 'none',
          keepPending: () => {},
        },
        'schema-update'
      );
    } catch (error) {
      if (NO_FIELD.test(errorChainText(error))) {
        // An older deploy that also failed removed the field; rolling that one back restores both.
        ctx.logger.info(
          safeMsg`  Rollback: resolver ${shownLogicalId(logicalId)} stays deleted: the restored schema has no field for it, so an earlier deploy removed it`
        );
        return;
      }
      failed(
        scope,
        error,
        safeMsg`  Rollback: resolver ${shownLogicalId(logicalId)} is gone from AWS, and cdkd could not put it back. To leave it deleted, pass --orphan with its logical id to the rollback command`
      );
    }
    result.warnings += replay.warnings;
  }
}

interface OpScope {
  op: FailedOperation;
  masker: ReturnType<typeof createOpMasker>;
}

function opScope(
  ctx: RollbackExecutorContext,
  logicalId: string,
  record: ResourceState,
  secrets: RecordedSecretValues
): OpScope {
  const op: FailedOperation = {
    logicalId,
    changeType: 'UPDATE',
    resourceType: RESOLVER,
    physicalId: record.physicalId,
    previousState: record,
  };
  const masker = createOpMasker(ctx.logger, secrets, ctx.logOnlyNeedlesFor?.(logicalId));
  addRecordNames(masker, op, record);
  return { op, masker };
}

function errorChainText(error: unknown): string {
  const texts: string[] = [];
  for (let e = error, n = 0; e instanceof Error && n < 5; e = e.cause, n++) texts.push(e.message);
  return texts.join('\n');
}
