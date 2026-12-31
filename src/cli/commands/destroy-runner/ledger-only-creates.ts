/**
 * Settle ledger-only creates before deleting state: `deleteState` drops the ledger, maybe their
 * only record.
 */
import { withOwnDeleteDeadline } from '../../../deployment/own-delete-deadline.js';
import {
  CREATE_BY_NAME_BASE,
  isNameIntentBase,
  LEDGER_TOKEN_RESOURCE_TYPES,
  ledgerForStack,
  type CreateTokenLedger,
  type CreateTokenLedgerBackend,
  type SentCreateRef,
} from '../../../provisioning/providers/create-token-ledger.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../provisioning/register-providers.js';
import { protectionRefusalNote } from '../../../provisioning/protection-refusal.js';
import type { DeleteContext } from '../../../provisioning/region-check.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { sentCreatesOf, type SentCreateToken } from '../../../state/create-token-ledger.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../types/resource.js';
import { shouldRetainResource, type StackState } from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displaySafe, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, plainOrDescribed, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  describeHolders,
  strangerRemedy,
  TrackedCopies,
  untrackedHolders,
  warnLeftUnheld,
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
  /** The one `noteRecordedCreates` noted in before the deletes, if any ran. */
  ledger?: CreateTokenLedger;
  providerFor: (resourceType: string) => ResourceProvider | Promise<ResourceProvider>;
  isInterrupted: () => boolean;
  recordedBefore: () => Promise<ReadonlySet<string>>;
  logger: Pick<DestroyLogger, 'info' | 'warn' | 'debug'>;
  result: Pick<DestroyRunnerResult, 'deletedCount' | 'skippedCount'>;
}

interface RecordedRow {
  resourceType: string;
  physicalId?: string;
  deletionPolicy?: unknown;
}

export interface NamedAtStart {
  logicalIds: ReadonlySet<string>;
  copies: TrackedCopies;
  recorded: ReadonlyMap<string, RecordedRow>;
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
  const copies = new TrackedCopies();
  const recorded = new Map<string, RecordedRow>();
  const add = (logicalId: unknown, row: unknown): void => {
    if (typeof logicalId !== 'string') return;
    logicalIds.add(logicalId);
    const r = row as { physicalId?: unknown; resourceType?: unknown; deletionPolicy?: unknown };
    copies.add(r?.resourceType, r?.physicalId);
    if (typeof r?.resourceType === 'string' && !recorded.has(logicalId)) {
      recorded.set(logicalId, {
        resourceType: r.resourceType,
        ...(typeof r.physicalId === 'string' && { physicalId: r.physicalId }),
        deletionPolicy: r.deletionPolicy,
      });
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
  return { logicalIds, copies, recorded };
}

/** What the state and the journal name, as rows. */
export function* namedRows(
  state: Pick<StackState, 'resources'> | undefined,
  journaled: Parameters<typeof namedAtStart>[1]
): Generator<{ logicalId: string; resourceType?: unknown; physicalId?: unknown }> {
  for (const [logicalId, row] of Object.entries(state?.resources ?? {})) {
    yield { logicalId, resourceType: row?.resourceType, physicalId: row?.physicalId };
  }
  for (const segment of journaled.segments) yield* segment.ops;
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
  journaled: Parameters<typeof namedAtStart>[1],
  ledger: CreateTokenLedger
): Promise<boolean> {
  const { ctx, state, stackName, logger, result, lock, destroyProviderRegistry } = frame;
  const kept = await ledgerOnlyCreatesKeepRecord({
    ctx,
    stackName,
    region,
    named: namedAtStart(state, journaled),
    ledger,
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
  const ledger = frame.ledger ?? ledgerForStack(ctx.stateBackend, stackName, region);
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
  const unsettled: Array<{ logicalId: string; why: string }> = [];
  const drop: SentCreateRef[] = [];
  for (const [logicalId, latest] of Object.entries(sent)) {
    for (const entry of sentCreatesOf(latest)) {
      if (isNameIntentBase(entry.base)) {
        if (entry.base.startsWith(CREATE_BY_NAME_BASE) && !frame.named.logicalIds.has(logicalId)) {
          logger.warn(
            safeMsg`${logicalId} (${entry.base.slice(CREATE_BY_NAME_BASE.length)}): an earlier deploy of ` +
              safeMsg`this stack was about to create it under the name ${entry.token} and did not finish, ` +
              `so this destroy does not delete it. If a resource of that name exists in AWS and is yours, ` +
              `delete it by hand.`
          );
        }
        continue;
      }
      const outcome: Settled = frame.isInterrupted()
        ? unsettledBecause('the destroy was interrupted first')
        : await settle(frame, logicalId, entry);
      if (outcome === 'drop') drop.push({ logicalId, token: entry.token });
      else if (outcome !== 'hold') unsettled.push({ logicalId, why: outcome.why });
    }
  }
  if (unsettled.length === 0) return false;
  if (drop.length > 0 && !(await ledger.letGo(drop))) {
    logger.debug('Could not let go of the settled create-token ledger entries');
  }
  const list = unsettled.map(
    ({ logicalId, why }) => `${plainOrDescribed(logicalId, 'logical id')} (${why})`
  );
  return keep(
    frame,
    `the create-token ledger names creates no state record names, and these could not be settled: ${list.join('; ')}.`,
    unsettled.length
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
  const recorded = named.recorded.get(logicalId);
  const template: CloudFormationTemplate | undefined = ctx.noEchoReresolver?.templateOf(
    frame.stackName
  );
  const declared: unknown = template?.Resources?.[logicalId];
  const declaredType = (declared as { Type?: unknown } | null | undefined)?.Type;
  const declaredPolicy = (declared as { DeletionPolicy?: unknown } | null | undefined)
    ?.DeletionPolicy;
  const rows = [
    ...(typeof declaredType === 'string'
      ? [
          {
            resourceType: declaredType,
            // The record may predate the template's intrinsic, so only its "keep" is trusted.
            deletionPolicy:
              typeof declaredPolicy === 'object' &&
              recorded?.resourceType === declaredType &&
              keepsOnDestroy(recorded.deletionPolicy)
                ? recorded.deletionPolicy
                : declaredPolicy,
          },
        ]
      : []),
    ...(recorded !== undefined ? [recorded] : []),
  ];
  // Only a row of the type the token was sent for says whether to keep the resource. An entry with
  // no type goes by the first row that can be a token's.
  const typed = rows.find((row) =>
    entry.resourceType === undefined
      ? LEDGER_TOKEN_RESOURCE_TYPES.has(row.resourceType)
      : row.resourceType === entry.resourceType
  );
  if (
    typed !== undefined &&
    !KNOWN_DELETION_POLICIES.has((typed.deletionPolicy ?? 'Delete') as string)
  ) {
    return unknownPolicy(typed.deletionPolicy);
  }
  if (typed !== undefined && keepsOnDestroy(typed.deletionPolicy)) {
    return letGoUnderPolicy(frame, logicalId, typed);
  }

  let holders: TokenHolders | undefined;
  try {
    holders = await untrackedHolders(entry, {
      tracked: named.copies,
      providerFor: frame.providerFor,
      namedTypes: rows.map((row) => row.resourceType),
      ...(recorded?.physicalId !== undefined && {
        recorded: { resourceType: recorded.resourceType, physicalId: recorded.physicalId },
      }),
      ...(recorded !== undefined && {
        deleted: {
          types: [recorded.resourceType],
          warn: (left: TokenHolders) => warnLeftUnheld(logicalId, left),
        },
      }),
    });
  } catch (error) {
    // A failed lookup is never "not found": it cannot tell the token is unheld.
    return unsettledBecause(
      safeMsg`the lookup by its create token failed: ${describeAwsFailure(error).summary}`
    );
  }
  if (holders === undefined) {
    logger.debug(safeMsg`Nothing in AWS is left of ${logicalId}'s create token`);
    return named.logicalIds.has(logicalId) ? 'hold' : 'drop';
  }
  const { resourceType, ids } = holders;
  if (!holders.exact) {
    return unsettledBecause(
      `${describeHolders(holders)}; nothing was deleted. ${strangerRemedy()}`
    );
  }
  const row = rows.find((r) => r.resourceType === resourceType);
  if (row === undefined) {
    return unsettledBecause(
      `${describeHolders(holders)}, and neither the template nor the state record says whether to keep it; it was not deleted`
    );
  }
  // An unknown DeletionPolicy value fails closed: it may have meant Retain.
  if (!KNOWN_DELETION_POLICIES.has((row.deletionPolicy ?? 'Delete') as string)) {
    return unknownPolicy(row.deletionPolicy);
  }
  if (keepsOnDestroy(row.deletionPolicy)) return letGoUnderPolicy(frame, logicalId, row);
  const provider = await frame.providerFor(resourceType);
  for (const physicalId of ids) {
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
  return 'drop';
}

function unknownPolicy(policy: unknown): Settled {
  return unsettledBecause(
    safeMsg`the template's DeletionPolicy for it (${typeof policy === 'string' ? policy : JSON.stringify(policy)}) is not one cdkd knows`
  );
}

/**
 * `RetainExceptOnCreate` keeps on destroy: the "on create" exception applies only to a failed
 * create's rollback.
 */
function keepsOnDestroy(policy: unknown): boolean {
  return shouldRetainResource(typeof policy === 'string' ? (policy as 'Retain') : undefined);
}

function letGoUnderPolicy(
  frame: LedgerOnlyCreatesFrame,
  logicalId: string,
  { resourceType, deletionPolicy }: { resourceType: string; deletionPolicy?: unknown }
): Settled {
  if (frame.named.logicalIds.has(logicalId)) return 'hold';
  frame.logger.info(
    safeMsg`  ⊘ ${logicalId} (${resourceType}), which only the create-token ledger named, let go — DeletionPolicy: ${String(deletionPolicy)}; kept in AWS if it exists`
  );
  return 'drop';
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
