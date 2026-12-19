/**
 * go-to-k/cdkd#7710: `cdkd destroy` and the creates only the stack's
 * create-token ledger names.
 *
 * `deleteState` deletes the ledger with the record, and the ledger can be the
 * ONLY record of a create a deploy sent and was killed before saving (an EFS
 * file system, an FSx file system, a CloudFront origin access identity). So
 * before either destroy path deletes the record, each such create is settled:
 * found by its create token and deleted through its provider, or let go of
 * when its `DeletionPolicy` keeps it. One that cannot be settled keeps the
 * record and the ledger, as `cdkd rollback` does (`rollback/ledger-hold.ts`),
 * and the next `cdkd deploy` takes the resource back by its token.
 *
 * A create the record's logical id also names is one too: a replacement's
 * re-create under a new token, killed before saving, leaves the record naming
 * the OLD resource. So every entry of a type found by its token (EFS, OAI) is
 * looked up, and a holder is settled unless the record or the journal named
 * its PHYSICAL id at the start. FSx has no such lookup: an FSx entry whose
 * logical id the record names is left alone, so a killed FSx replacement's new
 * file system is the residual this cannot close (its entry, and so the
 * resource, goes with the ledger).
 *
 * A holder this stack EVER recorded is not a killed create either: a rotation
 * that failed when a resource was kept (`UpdateReplacePolicy: Retain`, a
 * rollback keeping it) leaves the kept copy's token in the ledger. So before a
 * holder is deleted, the stack's history -- its earlier `state.json` versions
 * and its deployment events (`loadEverRecordedPhysicalIds`) -- must
 * positively not name it; a holder it names, or a history that cannot be read,
 * keeps the record. Read only once a holder is found.
 */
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
import type { DeleteResourceFrame } from './delete-resource.js';
import { loadEverRecordedPhysicalIds } from '../../../deployment/kept-in-history.js';
import { DeploymentEventsReader } from '../../../state/deployment-events-store.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { DestroyLogger, DestroyRunnerContext, DestroyRunnerResult } from './types.js';

/** A provider that finds the resources holding a ledger's create token. */
interface TokenLookup {
  findByCreateToken(resourceType: string, token: string): Promise<string[]>;
}

function findsByToken(provider: unknown): provider is ResourceProvider & TokenLookup {
  return (
    typeof provider === 'object' &&
    provider !== null &&
    typeof (provider as Partial<TokenLookup>).findByCreateToken === 'function'
  );
}

/** What {@link ledgerOnlyCreatesKeepRecord} reads. */
export interface LedgerOnlyCreatesFrame {
  ctx: Pick<DestroyRunnerContext, 'noEchoReresolver' | 'removeProtection' | 'stackDestroy'> & {
    stateBackend: CreateTokenLedgerBackend;
  };
  stackName: string;
  region: string;
  /** See {@link namedAtStart}. */
  named: NamedAtStart;
  /** The stack region's provider for a type (the destroy's registry). */
  providerFor: (resourceType: string) => ResourceProvider | Promise<ResourceProvider>;
  isInterrupted: () => boolean;
  /** See {@link stackHistory}. Rejects when the history cannot be read. */
  recordedBefore: () => Promise<ReadonlySet<string>>;
  logger: Pick<DestroyLogger, 'info' | 'warn' | 'debug'>;
  result: Pick<DestroyRunnerResult, 'deletedCount' | 'skippedCount'>;
}

/** What the record and the journal named when this destroy started. */
export interface NamedAtStart {
  logicalIds: ReadonlySet<string>;
  physicalIds: ReadonlySet<string>;
  /** By logical id: the recorded type and `DeletionPolicy`, when no template is at hand. */
  recorded: ReadonlyMap<string, { resourceType: string; deletionPolicy?: unknown }>;
}

/**
 * The ids the record named when this destroy started -- its rows,
 * rollback-orphan records and superseded rows -- and those its journaled
 * orphans name. The destroy deleted or kept each of those resources through
 * that record, so a token holder with one of these physical ids is not a
 * create only the ledger names.
 */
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

/**
 * The physical ids this stack's history names, read on first use and once
 * (`loadEverRecordedPhysicalIds`): the earlier `state.json` versions and the
 * deployment events, through the readers `kept-in-history.ts` uses.
 */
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

/**
 * A provider lookup for the empty-record path, which runs before the destroy
 * builds its registry: built on first use, inside the stack's AWS scope the
 * runner entered, so each provider captures the stack's region.
 */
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

/**
 * {@link ledgerOnlyCreatesKeepRecord} for the main destroy path, once its
 * deletes left nothing else to keep the record for: the stack region's
 * registry, the stack lock's interrupt.
 */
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
    // The summary's skip hints name this record. A Ctrl-C during the settle
    // kept it, so the runner's gated re-sync in its outer `finally`
    // (`result.interrupted ||= lock.interrupted && statePreserved`) reports
    // the interrupt; no second write here.
    frame.skippedStateTargets.add(stackName);
  }
  return kept;
}

/**
 * One `sent` entry's outcome: `drop` -- settled, its entry may go; `hold` --
 * left alone (its holder is the record's resource, or it cannot be looked up
 * and the record names its logical id), its entry stays; or why it could not
 * be settled.
 */
type Settled = 'drop' | 'hold' | { why: string };

const unsettledBecause = (why: string): Settled => ({ why });

/**
 * Settle each create the ledger names that the record does not; `true` when
 * one could not be settled, so the record and the ledger are kept (warned, and
 * counted in `skippedCount`, so the stack is reported not fully destroyed).
 * A ledger that cannot be read keeps them too. Runs under the stack lock.
 */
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
  // A name-adopting create's intent is not one: its resource holds the
  // deterministic name, which the next create of it meets (go-to-k/cdkd#4705).
  // It is never dropped here either.
  const entries = Object.entries(sent).filter(
    ([, entry]) => !entry.base.startsWith(ADOPTING_CREATE_BASE)
  );
  const unsettled = new Map<string, string>();
  const drop: string[] = [];
  for (const [logicalId, entry] of entries) {
    const outcome: Settled = frame.isInterrupted()
      ? unsettledBecause('the destroy was interrupted first')
      : await settle(frame, logicalId, entry.token);
    if (outcome === 'drop') drop.push(logicalId);
    else if (outcome !== 'hold') unsettled.set(logicalId, outcome.why);
  }
  if (unsettled.size === 0) return false;
  // The record and the ledger stay: the entries settled here go, so the
  // deploy the warning names takes back only the unsettled ones. An entry
  // whose holder is the record's own resource stays with the kept record. A
  // failed write leaves the settled entries; that deploy may then hand a
  // let-go resource back to the stack, which a later destroy settles again.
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

/** Settle one create the ledger alone names; see {@link ledgerOnlyCreatesKeepRecord}. */
const KNOWN_DELETION_POLICIES: ReadonlySet<string> = new Set([
  'Delete',
  'Retain',
  'RetainExceptOnCreate',
  'Snapshot',
]);

async function settle(
  frame: LedgerOnlyCreatesFrame,
  logicalId: string,
  token: string
): Promise<Settled> {
  const { ctx, logger, result, named } = frame;
  const recordNamesId = named.logicalIds.has(logicalId);
  const recorded = named.recorded.get(logicalId);
  const template: CloudFormationTemplate | undefined = ctx.noEchoReresolver?.templateOf(
    frame.stackName
  );
  const declared: unknown = template?.Resources?.[logicalId];
  const declaredType = (declared as { Type?: unknown } | null | undefined)?.Type;
  // The template's, else (no template, or the id left it) the record's.
  const fromTemplate = typeof declaredType === 'string';
  const resourceType = fromTemplate ? (declaredType as string) : recorded?.resourceType;
  if (resourceType === undefined) {
    if (recordNamesId) return 'hold';
    return unsettledBecause(
      template === undefined
        ? 'no synthesized template of this stack is at hand'
        : 'the synthesized template does not declare it'
    );
  }
  if (!LEDGER_TOKEN_RESOURCE_TYPES.has(resourceType)) {
    if (recordNamesId) return 'hold';
    return unsettledBecause(
      safeMsg`the template declares it as ${resourceType}, which takes no create token`
    );
  }
  const policy = fromTemplate
    ? (declared as { DeletionPolicy?: unknown }).DeletionPolicy
    : recorded?.deletionPolicy;
  // A value cdkd does not know (a typo, a non-string) fails closed: it might
  // have meant Retain.
  if (policy !== undefined && !KNOWN_DELETION_POLICIES.has(policy as string)) {
    return unsettledBecause(
      safeMsg`the template's DeletionPolicy for it (${typeof policy === 'string' ? policy : JSON.stringify(policy)}) is not one cdkd knows`
    );
  }
  // `RetainExceptOnCreate` keeps it too: destroy treats it as `Retain`
  // (`shouldRetainResource`, delete-resource.ts), as CloudFormation's
  // DeleteStack does -- the "on create" exception is a failed create's
  // rollback, and this is a stack deletion. Not looked up, so nothing is
  // counted: whatever holds the token stays in AWS. An entry the record's
  // logical id names may be its own kept resource's, so it stays.
  if (shouldRetainResource(typeof policy === 'string' ? (policy as 'Retain') : undefined)) {
    if (recordNamesId) return 'hold';
    logger.info(
      safeMsg`  ⊘ ${logicalId} (${resourceType}), which only the create-token ledger named, let go — DeletionPolicy: ${String(policy)}; kept in AWS if it exists`
    );
    return 'drop';
  }
  if (resourceType === 'AWS::FSx::FileSystem') {
    // No lookup by token: the residual in the module doc.
    if (recordNamesId) return 'hold';
    return unsettledBecause(
      'an FSx file system cannot be found by the client request token it was created with'
    );
  }
  let holdsRecorded = false;
  try {
    const provider = await frame.providerFor(resourceType);
    if (!findsByToken(provider)) {
      return unsettledBecause('its provider cannot find it by its create token');
    }
    const ids = await provider.findByCreateToken(resourceType, token);
    for (const physicalId of ids) {
      // The record's (or the journal's) own resource: deleted or kept through it.
      if (named.physicalIds.has(physicalId)) {
        holdsRecorded = true;
        continue;
      }
      if (frame.isInterrupted()) return unsettledBecause('the destroy was interrupted first');
      // Fail closed: a history that cannot be read cannot tell a killed
      // create from a resource this stack kept.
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
        await provider.delete(logicalId, physicalId, resourceType, undefined, deleteContext);
      } catch (error) {
        // go-to-k/cdkd#8636: a protection refusal names the flag; cdkd's own clause.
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
    // Never "not found": a lookup that failed cannot tell the token is unheld.
    return unsettledBecause(
      safeMsg`the lookup by its create token failed: ${describeAwsFailure(error).summary}`
    );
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
    safeMsg`Stack ${displayStackName(frame.stackName)} (${displaySafe(frame.region, { asciiOnly: true })}): state kept, with its create-token ledger: ${why} Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} next, with an app that declares them, which takes such a resource back by its create token; then ${proseQuoted(cdkdRemedy('cdkd destroy'))} again. Deleting the state now would drop the ledger, and with it the only record of that resource.`
  );
  return true;
}
