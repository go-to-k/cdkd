/**
 * Settle ledger-only creates before deleting state: `deleteState` drops the ledger, maybe their
 * only record.
 */
import { withOwnDeleteDeadline } from '../../../deployment/own-delete-deadline.js';
import {
  ADOPTING_CREATE_BASE,
  LEDGER_TOKEN_RESOURCE_TYPES,
  ledgerForStack,
  type CreateTokenLedgerBackend,
} from '../../../provisioning/providers/create-token-ledger.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../provisioning/register-providers.js';
import { protectionRefusalNote } from '../../../provisioning/protection-refusal.js';
import type { DeleteContext } from '../../../provisioning/region-check.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import type { SentCreateToken } from '../../../state/create-token-ledger.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../types/resource.js';
import { shouldRetainResource, type StackState } from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displaySafe, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, plainOrDescribed, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  possibleTypes,
  tokenHolders,
  type TokenHolders,
} from '../../../provisioning/create-token-holders.js';
import type { DeleteResourceFrame } from './delete-resource.js';
import { loadEverRecordedPhysicalIds } from '../../../deployment/kept-in-history.js';
import { DeploymentEventsReader } from '../../../state/deployment-events-store.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { DestroyLogger, DestroyRunnerContext, DestroyRunnerResult } from './types.js';

export interface LedgerOnlyCreatesFrame {
  ctx: Pick<DestroyRunnerContext, 'noEchoReresolver' | 'removeProtection' | 'stackDestroy'> & {
    stateBackend: CreateTokenLedgerBackend;
  };
  stackName: string;
  region: string;
  named: NamedAtStart;
  providerFor: (resourceType: string) => ResourceProvider | Promise<ResourceProvider>;
  isInterrupted: () => boolean;
  recordedBefore: () => Promise<ReadonlySet<string>>;
  logger: Pick<DestroyLogger, 'info' | 'warn' | 'debug'>;
  result: Pick<DestroyRunnerResult, 'deletedCount' | 'skippedCount'>;
}

export interface NamedAtStart {
  logicalIds: ReadonlySet<string>;
  physicalIds: ReadonlySet<string>;
  recorded: ReadonlyMap<string, { resourceType: string; deletionPolicy?: unknown }>;
}

export function namedAtStart(
  state: Pick<StackState, 'resources' | 'orphans' | 'supersededResources'> | undefined,
  journaled: {
    segments: ReadonlyArray<{
      ops: ReadonlyArray<{
        logicalId: string;
        resourceType?: string;
        physicalId?: string | undefined;
      }>;
    }>;
  }
): NamedAtStart {
  const logicalIds = new Set<string>();
  const physicalIds = new Set<string>();
  const recorded = new Map<string, { resourceType: string; deletionPolicy?: unknown }>();
  const add = (logicalId: unknown, row: unknown): void => {
    if (typeof logicalId !== 'string') return;
    logicalIds.add(logicalId);
    const r = row as { physicalId?: unknown; resourceType?: unknown; deletionPolicy?: unknown };
    if (typeof r?.physicalId === 'string') physicalIds.add(r.physicalId);
    if (typeof r?.resourceType === 'string' && !recorded.has(logicalId)) {
      recorded.set(logicalId, { resourceType: r.resourceType, deletionPolicy: r.deletionPolicy });
    }
  };
  for (const [logicalId, row] of Object.entries(state?.resources ?? {})) add(logicalId, row);
  for (const entry of [
    ...(Array.isArray(state?.orphans) ? state.orphans : []),
    ...(Array.isArray(state?.supersededResources) ? state.supersededResources : []),
  ] as unknown[]) {
    const e = entry as { logicalId?: unknown; state?: unknown } | null;
    add(e?.logicalId, e?.state);
  }
  for (const segment of journaled.segments) for (const op of segment.ops) add(op.logicalId, op);
  return { logicalIds, physicalIds, recorded };
}

export function stackHistory(
  stateBackend: S3StateBackend,
  stackName: string,
  region: string
): () => Promise<ReadonlySet<string>> {
  let read: Promise<ReadonlySet<string>> | undefined;
  return () => {
    if (read === undefined) {
      const reader = new DeploymentEventsReader(stateBackend);
      read = loadEverRecordedPhysicalIds(
        {
          earlierStateResources: (s, r) => stateBackend.earlierStateResources(s, r),
          listRuns: (s, r) => reader.listRuns(s, r),
          readRunEvents: (s, r, id) => reader.readRunEvents(s, r, id),
        },
        stackName,
        region
      );
    }
    return read;
  };
}

export function lazyProviderFor(): (resourceType: string) => Promise<ResourceProvider> {
  let registry: Promise<ProviderRegistry> | undefined;
  return async (resourceType) => {
    registry ??= loadProviderClasses().then((classes) => {
      const built = new ProviderRegistry();
      registerAllProviders(built, classes);
      return built;
    });
    return (await registry).getProviderFor({ resourceType, provisionedBy: 'sdk' }).provider;
  };
}

export async function ledgerKeepsDestroyedRecord(
  frame: Pick<
    DeleteResourceFrame,
    | 'ctx'
    | 'state'
    | 'stackName'
    | 'logger'
    | 'result'
    | 'lock'
    | 'destroyProviderRegistry'
    | 'skippedStateTargets'
  >,
  region: string,
  journaled: Parameters<typeof namedAtStart>[1]
): Promise<boolean> {
  const { ctx, state, stackName, logger, result, lock, destroyProviderRegistry } = frame;
  const kept = await ledgerOnlyCreatesKeepRecord({
    ctx,
    stackName,
    region,
    named: namedAtStart(state, journaled),
    providerFor: (resourceType) =>
      destroyProviderRegistry.getProviderFor({ resourceType, provisionedBy: 'sdk' }).provider,
    isInterrupted: () => lock.interrupted,
    recordedBefore: stackHistory(ctx.stateBackend, stackName, region),
    logger,
    result,
  });
  if (kept) {
    frame.skippedStateTargets.add(stackName);
  }
  return kept;
}

type Settled = 'drop' | 'hold' | { why: string };

const unsettledBecause = (why: string): Settled => ({ why });

export async function ledgerOnlyCreatesKeepRecord(frame: LedgerOnlyCreatesFrame): Promise<boolean> {
  const { ctx, stackName, region, logger } = frame;
  const ledger = ledgerForStack(ctx.stateBackend, stackName, region);
  let sent: Record<string, SentCreateToken>;
  try {
    sent = await ledger.sentEntries();
  } catch (error) {
    logger.debug(safeMsg`Create-token ledger read failed: ${describeAwsFailure(error).summary}`);
    return keep(
      frame,
      'the create-token ledger could not be read, so whether it names a create no state record names is unknown.',
      1
    );
  }
  // Name-adopting create intents are skipped and never dropped: the next create meets the resource
  // by its name.
  const entries = Object.entries(sent).filter(
    ([, entry]) => !entry.base.startsWith(ADOPTING_CREATE_BASE)
  );
  const unsettled = new Map<string, string>();
  const drop: string[] = [];
  for (const [logicalId, entry] of entries) {
    const outcome: Settled = frame.isInterrupted()
      ? unsettledBecause('the destroy was interrupted first')
      : await settle(frame, logicalId, entry);
    if (outcome === 'drop') drop.push(logicalId);
    else if (outcome !== 'hold') unsettled.set(logicalId, outcome.why);
  }
  if (unsettled.size === 0) return false;
  if (drop.length > 0 && !(await ledger.letGo(drop))) {
    logger.debug('Could not let go of the settled create-token ledger entries');
  }
  const list = [...unsettled].map(([id, why]) => `${plainOrDescribed(id, 'logical id')} (${why})`);
  return keep(
    frame,
    `the create-token ledger names creates no state record names, and these could not be settled: ${list.join('; ')}.`,
    unsettled.size
  );
}

const KNOWN_DELETION_POLICIES: ReadonlySet<string> = new Set([
  'Delete',
  'Retain',
  'RetainExceptOnCreate',
  'Snapshot',
]);

async function settle(
  frame: LedgerOnlyCreatesFrame,
  logicalId: string,
  entry: SentCreateToken
): Promise<Settled> {
  const { ctx, logger, result, named } = frame;
  const recordNamesId = named.logicalIds.has(logicalId);
  const recorded = named.recorded.get(logicalId);
  const template: CloudFormationTemplate | undefined = ctx.noEchoReresolver?.templateOf(
    frame.stackName
  );
  const declared: unknown = template?.Resources?.[logicalId];
  const declaredType = (declared as { Type?: unknown } | null | undefined)?.Type;
  const rows = [
    ...(typeof declaredType === 'string'
      ? [
          {
            resourceType: declaredType,
            deletionPolicy: (declared as { DeletionPolicy?: unknown }).DeletionPolicy,
          },
        ]
      : []),
    ...(recorded !== undefined ? [recorded] : []),
  ];
  // Only a row of the type the token was sent for says whether to keep the resource.
  const row =
    entry.resourceType === undefined
      ? rows[0]
      : rows.find((r) => r.resourceType === entry.resourceType);
  if (row === undefined || !LEDGER_TOKEN_RESOURCE_TYPES.has(row.resourceType)) {
    if (recordNamesId && entry.resourceType === undefined) return 'hold';
    return settleWithoutPolicy(frame, entry);
  }
  const resourceType = row.resourceType;
  const policy = row.deletionPolicy;
  // An unknown DeletionPolicy value fails closed: it may have meant Retain.
  if (policy !== undefined && !KNOWN_DELETION_POLICIES.has(policy as string)) {
    return unsettledBecause(
      safeMsg`the template's DeletionPolicy for it (${typeof policy === 'string' ? policy : JSON.stringify(policy)}) is not one cdkd knows`
    );
  }
  // `RetainExceptOnCreate` keeps on destroy: the "on create" exception applies only to a failed
  // create's rollback.
  if (shouldRetainResource(typeof policy === 'string' ? (policy as 'Retain') : undefined)) {
    if (recordNamesId) return 'hold';
    logger.info(
      safeMsg`  ⊘ ${logicalId} (${resourceType}), which only the create-token ledger named, let go — DeletionPolicy: ${String(policy)}; kept in AWS if it exists`
    );
    return 'drop';
  }
  if (resourceType === 'AWS::FSx::FileSystem') {
    const settled = await settleWithoutPolicy(frame, entry, resourceType);
    if (!recordNamesId || typeof settled === 'string') return settled;
    // The record's own file system is the likely one, so this only tells the user.
    logger.warn(
      safeMsg`  ⚠ An interrupted deploy may have made another ${resourceType} for ${logicalId}: ${settled.why}`
    );
    return 'hold';
  }
  let holdsRecorded = false;
  try {
    const provider = await frame.providerFor(resourceType);
    const { ids } = await tokenHolders(resourceType, entry, () => provider);
    for (const physicalId of ids) {
      if (named.physicalIds.has(physicalId)) {
        holdsRecorded = true;
        continue;
      }
      if (frame.isInterrupted()) return unsettledBecause('the destroy was interrupted first');
      // Fail closed: unreadable history cannot tell a killed create from a resource this stack
      // kept.
      let recordedBefore: ReadonlySet<string>;
      try {
        recordedBefore = await frame.recordedBefore();
      } catch (error) {
        return unsettledBecause(
          safeMsg`the stack's history could not be read (${describeAwsFailure(error).summary}), so whether ${displayPhysicalId(resourceType, physicalId)}, which holds its create token, was recorded before is unknown`
        );
      }
      if (recordedBefore.has(physicalId)) {
        return unsettledBecause(
          safeMsg`${displayPhysicalId(resourceType, physicalId)} holds its create token, but this stack recorded it before, so it may have been kept on purpose; it was not deleted`
        );
      }
      const deleteContext: DeleteContext = {
        expectedRegion: frame.region,
        ...(ctx.removeProtection === true && { removeProtection: true }),
        ...(ctx.stackDestroy === true && { stackDestroy: true }),
      };
      try {
        await withOwnDeleteDeadline(
          {
            logicalId,
            resourceType,
            region: frame.region,
            minTimeoutMs: provider.getMinResourceTimeoutMs?.() ?? 0,
            label: logicalId,
            warn: (message) => logger.warn(message),
          },
          () => provider.delete(logicalId, physicalId, resourceType, undefined, deleteContext)
        );
      } catch (error) {
        return unsettledBecause(
          safeMsg`the delete of ${displayPhysicalId(resourceType, physicalId)} failed: ${describeAwsFailure(error).summary}` +
            protectionRefusalNote(error, physicalId, {
              command: 'destroy',
              resourceType,
              removeProtection: ctx.removeProtection,
            })
        );
      }
      result.deletedCount++;
      logger.info(
        safeMsg`  ✓ Deleted ${logicalId} (${resourceType} ${displayPhysicalId(resourceType, physicalId)}), which only the create-token ledger named`
      );
    }
    if (ids.length === 0) {
      logger.debug(
        safeMsg`No ${resourceType} holds ${logicalId}'s create token; nothing to delete`
      );
    }
  } catch (error) {
    // A failed lookup is never "not found": it cannot tell the token is unheld.
    return unsettledBecause(
      safeMsg`the lookup by its create token failed: ${describeAwsFailure(error).summary}`
    );
  }
  return holdsRecorded ? 'hold' : 'drop';
}

/** Deletes nothing: settles the entry only when AWS holds nothing its token can have made. */
async function settleWithoutPolicy(
  frame: LedgerOnlyCreatesFrame,
  entry: SentCreateToken,
  fallbackType?: string
): Promise<Settled> {
  let holdsRecorded = false;
  for (const resourceType of possibleTypes(entry, fallbackType)) {
    let holders: TokenHolders;
    try {
      holders = await tokenHolders(resourceType, entry, frame.providerFor);
    } catch (error) {
      return unsettledBecause(
        safeMsg`the lookup of an ${resourceType} by its create token failed: ${describeAwsFailure(error).summary}`
      );
    }
    const left = holders.ids.filter((id) => !frame.named.physicalIds.has(id));
    if (left.length > 0) {
      const shown = left.map((id) => displayPhysicalId(resourceType, id)).join(', ');
      return unsettledBecause(
        holders.exact
          ? safeMsg`${shown} holds its create token, and neither the template nor the state record says whether to keep it; it was not deleted`
          : safeMsg`${resourceType} ${shown} was created after its create was sent, and AWS does not report which create token made it; nothing was deleted. If it is not this stack's, ${proseQuoted(cdkdRemedy('cdkd state orphan'))} drops this record`
      );
    }
    if (holders.ids.length > 0) holdsRecorded = true;
  }
  return holdsRecorded ? 'hold' : 'drop';
}

function keep(
  frame: Pick<LedgerOnlyCreatesFrame, 'stackName' | 'region' | 'logger' | 'result'>,
  why: string,
  count: number
): true {
  frame.result.skippedCount += count;
  frame.logger.warn(
    safeMsg`Stack ${displayStackName(frame.stackName)} (${displaySafe(frame.region, { asciiOnly: true })}): state kept, with its create-token ledger: ${why} If AWS still holds such a resource, delete it there, or run ${proseQuoted(cdkdRemedy('cdkd deploy'))} with an app that declares it, which takes it back by its create token; then run ${proseQuoted(cdkdRemedy('cdkd destroy'))} again. Deleting the state now would drop the ledger, and with it the only record of that resource.`
  );
  return true;
}
