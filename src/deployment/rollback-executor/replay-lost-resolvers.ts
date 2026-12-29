import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { newMovedIdCleanupQueue } from './replay-moved-id-cleanup.js';
import type { ResourceState, StackState } from '../../types/state.js';
import { withStackScope } from '../../provisioning/resource-name.js';
import { nameScopeOf } from '../../state/name-generation.js';
import { stackInstanceIdOf } from '../../state/stack-instance-id.js';
import { nestedChildStackName } from '../nested-child-journal.js';
import { inheritProducerRegions } from '../producer-regions-scope.js';
import { producerRegionsFromState } from '../secret-region-classification.js';
import { stackSecretNamesMasker } from '../secret-name-needles.js';
import { replayStackRecordsView, withStackRecords } from '../stack-records-scope.js';
import { graphQLSchemaApiId, resolverApiId } from '../../provisioning/providers/appsync/shared.js';
import { asIsMessage, displayStackName, safeMsg } from '../../utils/display-safe.js';
import { noteRegeneratedSecrets, unrestoredSecretsSoFar } from './regenerated-scope.js';
import {
  leafReadsSecret,
  leafReadsSomeSecret,
  regeneratedSecretAddresses,
  revertRegeneratesSecret,
} from './regenerated-secrets.js';
import { deepEqual } from './plan/classify.js';
import { dynamicReferenceTokens } from '../secret-redaction.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import { rerunRollbackPhrase, shownLogicalId } from './messages.js';
import { addRecordNames, createOpMasker } from './names.js';
import { recordFailedOpRevertFailure } from './replay-failed-failure.js';
import {
  recreateFailedReplacedDeleted,
  type ReplacedDeletedScope,
} from './replay-failed-replaced-deleted.js';
import { withRegeneratedVersions } from './replay-props.js';
import { ReplayResolvers, replayProducerRegionEvidence } from './replay-secrets.js';
import type {
  CompletedOperation,
  FailedOperation,
  FailedOpReplayResult,
  RollbackExecutorContext,
  RollbackReplayResult,
} from './types.js';

const SCHEMA = 'AWS::AppSync::GraphQLSchema';
const RESOLVER = 'AWS::AppSync::Resolver';
const NESTED_STACK = 'AWS::CloudFormation::Stack';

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
  leaveNestedStacks: ReadonlySet<string>;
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
    leaveNestedStacks: orphanLogicalIds,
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
  /** Orphaned nested stacks: their resolvers are not checked. */
  leaveNestedStacks: ReadonlySet<string> | undefined;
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
  if (s.revertedSchemas.length === 0 || s.options.forDestroy === true) return true;
  const apis = new Set(
    s.revertedSchemas
      .map(({ logicalId }) => s.stateResources[logicalId]?.physicalId)
      .filter((id) => typeof id === 'string')
      .map(graphQLSchemaApiId)
  );
  const settled = await recreateLostIn(s, apis);
  if (s.result.interrupted) return false;
  return (await recreateLostInNestedStacks(s, apis)) && settled;
}

interface StackScope extends Omit<LostResolversScope, 'revertedSchemas' | 'leaveNestedStacks'> {
  /** Set in a nested stack, whose records the rollback does not save. */
  nested?: { orphanIt: string };
}

async function recreateLostIn(s: StackScope, apis: ReadonlySet<string>): Promise<boolean> {
  const { stateResources, stackName, ctx, result, options } = s;
  const inNested = s.nested ? safeMsg` of nested stack ${displayStackName(stackName)}` : '';
  const orphanIt = s.nested?.orphanIt ?? 'pass --orphan with its logical id';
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
        safeMsg`  Rollback: could not check whether resolver ${shownLogicalId(logicalId)}${asIsMessage(inNested)} still exists, which AWS deletes when a schema change removes its field. ${asIsMessage(wayOut(ctx, 'To leave it as it is', orphanIt))}`
      );
      return false;
    }
  }

  async function recreate(logicalId: string, record: ResourceState): Promise<void> {
    const secrets: RecordedSecretValues = new Map();
    const scope = opScope(ctx, logicalId, record, secrets);
    const text = JSON.stringify(record.properties ?? {});
    // A nested stack's own revert of the resolver needs it to exist, so there it does not wait.
    if (
      !s.nested &&
      leafReadsSecret(text, new Set([...(s.unrestoredSecrets ?? []), ...unrestoredSecretsSoFar()]))
    ) {
      failed(
        scope,
        new Error('The secret it reads is not restored yet, and its restore generates a new value'),
        safeMsg`  Rollback: resolver ${shownLogicalId(logicalId)} is gone from AWS, and is not put back until the secret it reads is restored. ${asIsMessage(wayOut(ctx, 'To put it back with the secret as it is', 'pass --orphan with the logical id of the secret'))}`
      );
      return;
    }
    if (s.nested && namedByReference(record)) {
      failed(
        scope,
        new Error('Its type or field name is a reference, which may resolve to another name now'),
        safeMsg`  Rollback: resolver ${shownLogicalId(logicalId)}${asIsMessage(inNested)} is gone from AWS, and is not put back: cdkd does not rewrite the record of a nested stack here. ${asIsMessage(wayOut(ctx, 'To leave it as it is', orphanIt))}`
      );
      return;
    }
    const warnOfSecret = (): void => {
      if (!s.nested || !leafReadsSomeSecret(text)) return;
      // Another stack may roll the secret back later, even in a later run.
      ctx.logger.warn(
        safeMsg`  Rollback: resolver ${shownLogicalId(logicalId)}${asIsMessage(inNested)} reads a Secrets Manager secret. If rolling back also generates a new value for that secret, the resolver may hold the value from before: change the resolver in the app, its code for example, and deploy to send it the new one`
      );
    };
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
      warnOfSecret();
    } catch (error) {
      if (NO_FIELD.test(errorChainText(error))) {
        // An older deploy that also failed removed the field; rolling that one back restores both.
        ctx.logger.info(
          safeMsg`  Rollback: resolver ${shownLogicalId(logicalId)}${asIsMessage(inNested)} stays deleted: the restored schema has no field for it, so an earlier deploy removed it`
        );
        return;
      }
      // Its answer may be lost, and a re-run then finds the resolver there.
      warnOfSecret();
      failed(
        scope,
        error,
        safeMsg`  Rollback: resolver ${shownLogicalId(logicalId)}${asIsMessage(inNested)} is gone from AWS, and cdkd could not put it back. ${asIsMessage(wayOut(ctx, 'To leave it as it is', orphanIt))}`
      );
    }
    result.warnings += replay.warnings;
  }
}

function namedByReference({ properties }: ResourceState): boolean {
  return ['ApiId', 'TypeName', 'FieldName'].some(
    (key) => dynamicReferenceTokens(String(properties?.[key] ?? '')).length > 0
  );
}

function wayOut(ctx: RollbackExecutorContext, to: string, orphanIt: string): string {
  return ctx.nestedChildRevert === true
    ? 'The schema is reverted inside the revert of a nested stack, which --orphan does not reach: fix the cause and run the rollback of the top-level stack again, or deploy the top-level stack'
    : `${to}, ${orphanIt} to ${rerunRollbackPhrase(ctx, 'the rollback command')}`;
}

/** The nested stacks' records are read only here, and only once a schema was put back. */
async function recreateLostInNestedStacks(
  s: LostResolversScope,
  apis: ReadonlySet<string>
): Promise<boolean> {
  const { otherStacks } = s.ctx;
  if (otherStacks === undefined) return true;
  let settled = true;
  let level = nestedStacksIn(s.stateResources, s.stackName)
    .filter(({ logicalId }) => s.leaveNestedStacks?.has(logicalId) !== true)
    .map((child) => ({
      ...child,
      ctx: s.ctx,
      orphanIt: safeMsg`leaving that whole nested stack as it is, pass --orphan with its logical id, ${shownLogicalId(child.logicalId)},`,
    }));
  while (level.length > 0) {
    const below: typeof level = [];
    for (let at = 0; at < level.length; at += READS_AT_ONCE) {
      if (s.options.isInterrupted?.() === true) {
        s.result.interrupted = true;
        return false;
      }
      const batch = level.slice(at, at + READS_AT_ONCE);
      const states = await Promise.allSettled(
        batch.map(({ stackName }) => otherStacks.stateOf(stackName))
      );
      for (const [
        k,
        { stackName, logicalId, parent, ctx: parentCtx, orphanIt },
      ] of batch.entries()) {
        const read = states[k]!;
        if (read.status === 'rejected') {
          settled = false;
          s.ctx.logger.warn(
            safeMsg`  Rollback: could not read the state of nested stack ${displayStackName(stackName)}, so cdkd did not check whether AWS deleted a resolver of it with a field the failed deploy removed. ${asIsMessage(wayOut(s.ctx, 'To skip the check', orphanIt))}`
          );
          recordFailedOpRevertFailure(
            { ...s, stackName: parent, mask: (text) => text },
            { logicalId, changeType: 'UPDATE', resourceType: NESTED_STACK },
            'recreate-failed-replaced-deleted',
            read.reason,
            undefined
          );
          continue;
        }
        const state = read.value;
        if (state === undefined) continue;
        // A copy: a re-created resolver keeps its id, so the nested stack's record stays true.
        const stateResources = { ...state.resources };
        const ctx = nestedContext(parentCtx, state);
        const childSettled = await withStackScope(
          nameScopeOf(stackName, stackInstanceIdOf(state, stackName), state),
          () =>
            withStackRecords(replayStackRecordsView(stateResources), () =>
              recreateLostIn(
                {
                  stateResources,
                  stackName,
                  ctx,
                  result: s.result,
                  leftAlone: new Set(),
                  unrestoredSecrets: s.unrestoredSecrets,
                  options: {
                    ...(s.options.isInterrupted && { isInterrupted: s.options.isInterrupted }),
                    // The child's own registry: its logical ids are not the parent's.
                    movedIdCleanups: newMovedIdCleanupQueue({}),
                  },
                  nested: { orphanIt },
                },
                apis
              )
            )
        );
        if (s.result.interrupted) return false;
        settled = childSettled && settled;
        below.push(
          ...nestedStacksIn(state.resources, stackName).map((child) => ({
            ...child,
            ctx,
            orphanIt,
          }))
        );
      }
    }
    level = below;
  }
  return settled;
}

function nestedStacksIn(
  resources: Record<string, ResourceState>,
  parent: string
): Array<{ logicalId: string; parent: string; stackName: string }> {
  return Object.entries(resources)
    .filter(([, { resourceType }]) => resourceType === NESTED_STACK)
    .map(([logicalId]) => ({
      logicalId,
      parent,
      stackName: nestedChildStackName(parent, logicalId),
    }));
}

function nestedContext(
  parent: RollbackExecutorContext,
  state: StackState
): RollbackExecutorContext {
  const producers = inheritProducerRegions(
    producerRegionsFromState(state),
    replayProducerRegionEvidence(parent)
  );
  return {
    providerRegistry: parent.providerRegistry,
    region: parent.region,
    logger: parent.logger,
    ...(parent.recordEvent && { recordEvent: parent.recordEvent }),
    // The nested stack's baseline is not rewritten.
    captureObservedState: false,
    // Which rollback a message tells the user to run again: the one that put the schema back.
    nestedChildStack: parent.nestedChildStack,
    nestedChildRevert: parent.nestedChildRevert,
    maskStackSecretNames: stackSecretNamesMasker(state.resources, undefined),
    importedProducerRegions: producers.regions,
    producerRegionsIncomplete: !producers.complete,
  };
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
