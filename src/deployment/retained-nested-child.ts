import { createHash } from 'node:crypto';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import { importableOutputKeys, isReadableBag, type StackState } from '../types/state.js';
import { getCurrentNestedStackContext } from '../provisioning/nested-stack-context.js';
import { getNestedCleanupQueue } from './nested-cleanup-scope.js';
import { markNonRetryable } from './retryable-errors.js';
import { moveRetainedEntries } from './retained-readoption.js';
import { CdkdError } from '../utils/error-handler.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import {
  cdkdRemedy,
  pasteableCommand,
  proseQuoted,
  withheldTargetClause,
} from '../utils/pasteable-command.js';
import { isUnfinishedCreateRow } from '../state/nested-child-record.js';
import { getLogger } from '../utils/logger.js';
import { removeStackRecord, type StackExportsRemover } from '../state/stack-record-removal.js';
import type { ExportIndexStore } from '../state/export-index-store.js';

type DetachBackend = Pick<
  S3StateBackend,
  | 'listStacks'
  | 'getState'
  | 'saveState'
  | 'deleteState'
  | 'loadRollbackJournal'
  | 'loadCreateTokenLedger'
  | 'loadRetainedRecord'
  | 'saveRetainedResources'
  | 'ensureRetainedTombstone'
>;

/**
 * Where a detached copy came from. Only `complete` makes it a stack of its own: a copy whose source
 * went some other way (a Delete removal) may name resources a later lifetime re-creates.
 */
export interface DetachedFrom {
  stackName: string;
  region: string;
  /** Set just before the sources go: only such a copy is completed by a re-run with no source. */
  removing?: true;
  complete?: true;
}

/** `detachingTo` marks a SOURCE being moved: nothing may delete or rewrite it but the move. */
type DetachedRecord = StackState & { detachedFrom?: DetachedFrom; detachingTo?: string };

export function detachingToOf(state: unknown): string | undefined {
  const to: unknown = (state as { detachingTo?: unknown } | null)?.detachingTo;
  return typeof to === 'string' && to !== '' ? to : undefined;
}

/**
 * A source a move has marked is left to that move: a Delete removal would delete the resources
 * its copy names, or, finding moved grandchildren gone, report them deleted and orphan them.
 */
export function refuseDetachingSource(stackName: string, state: unknown): void {
  const copy = detachingToOf(state);
  if (copy === undefined) return;
  throw refusal(
    safeMsg`Nested stack ${displayStackName(stackName)} is being kept as the stack ${displayStackName(copy)} ` +
      `(DeletionPolicy: Retain), and that move did not finish. Re-run the removal with Retain ` +
      safeMsg`to finish the move (a row to keep can be added back after it, as a new nested stack); ` +
      safeMsg`${cdkdRemedy('cdkd state destroy')} on the kept stack then deletes its resources.`
  );
}

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';
const MAX_DEPTH = 32;

/**
 * Deterministic per child lifetime, so a re-run after an interrupt picks the same name. No `~`:
 * the copy is a top-level stack.
 */
export function retainedChildStackName(
  parentStackName: string,
  logicalId: string,
  region: string,
  stackInstanceId: string | undefined
): string {
  const tail = createHash('sha256')
    .update(JSON.stringify(['cdkd:retained-nested-stack', parentStackName, logicalId, region]))
    .update('\u0000')
    .update(stackInstanceId ?? '')
    .digest('hex')
    .slice(0, 12);
  return `${parentStackName.replaceAll('~', '-')}-${logicalId}-retained-${tail}`;
}

export function detachedFromOf(state: unknown): DetachedFrom | undefined {
  const from: unknown = (state as { detachedFrom?: unknown } | null)?.detachedFrom;
  if (from === null || typeof from !== 'object') return undefined;
  const { stackName, region, removing, complete } = from as Record<string, unknown>;
  if (typeof stackName !== 'string' || typeof region !== 'string') return undefined;
  return {
    stackName,
    region,
    ...(removing === true && { removing: true as const }),
    ...(complete === true && { complete: true as const }),
  };
}

interface Entry {
  source: string;
  target: string;
  state: StackState;
  sourceEtag: string;
  parent?: { stackName: string; logicalId: string };
  targetEtag?: string;
}

function refusal(message: string): Error {
  return markNonRetryable(new CdkdError(message, 'NESTED_CHILD_DETACH_REFUSED'));
}

type ExportsReader = Partial<Pick<ExportIndexStore, 'readPersistedEntries'>>;

/** A record with no `exportNames` (written before v9) is judged by the index's own entries. */
async function mayExport(
  state: StackState,
  source: string,
  region: string,
  exportIndex: ExportsReader
): Promise<boolean> {
  if (state.exportNames !== undefined) return importableOutputKeys(state).length > 0;
  if (importableOutputKeys(state).length === 0) return false;
  const entries = await exportIndex.readPersistedEntries?.();
  if (entries === undefined) return exportIndex.readPersistedEntries === undefined;
  return [...entries.values()].some(
    (e) => e.producerStack === source && e.producerRegion === region
  );
}

async function collect(
  backend: DetachBackend,
  exportIndex: ExportsReader,
  source: string,
  target: string,
  region: string,
  parent: Entry['parent'],
  depth: number,
  out: Entry[]
): Promise<void> {
  if (depth > MAX_DEPTH) {
    throw refusal(
      safeMsg`Cannot keep nested stack ${displayStackName(source)}: its nested stacks go deeper than ${String(MAX_DEPTH)} levels.`
    );
  }
  const read = await backend.getState(source, region);
  if (!read) return;
  const state = read.state;
  const kept = safeMsg`Cannot keep nested stack ${displayStackName(source)} as a stack of its own`;
  if (!isReadableBag(state.resources)) {
    throw refusal(
      kept +
        ': its state record holds a resources container cdkd cannot read. The row was not dropped.'
    );
  }
  if (await mayExport(state, source, region, exportIndex)) {
    throw refusal(
      kept +
        `: it may export values another stack imports, and the exports would no longer ` +
        `name a stack that holds them. Remove its exports (or set the row's DeletionPolicy to ` +
        `Delete) and deploy before removing the row. The row was not dropped.`
    );
  }
  const journal = await backend.loadRollbackJournal(source, region);
  if (journal?.segments.some((s) => (s.failedOperations?.length ?? 0) > 0)) {
    throw refusal(
      kept +
        `: its rollback journal still records failed operations whose resources may be ` +
        safeMsg`in no state record. Finish them with ${proseQuoted(cdkdRemedy('cdkd rollback'))} on ` +
        `its root stack first. The row was not dropped.`
    );
  }
  const ledger = await backend.loadCreateTokenLedger(source, region);
  const recorded = new Set(Object.values(state.resources).map((r) => r?.physicalId));
  // A settled entry names a resource the record holds; any other may name an unrecorded create.
  const unsettled = Object.values(ledger?.sent ?? {}).some(
    (e) => e.createdId === undefined || !recorded.has(e.createdId) || (e.earlier?.length ?? 0) > 0
  );
  if (unsettled) {
    throw refusal(
      kept +
        `: its create-token ledger names creates no record may hold yet. Re-run the deploy ` +
        `that left them first. The row was not dropped.`
    );
  }
  out.push({ source, target, state, sourceEtag: read.etag, ...(parent && { parent }) });
  for (const [id, row] of Object.entries(state.resources)) {
    if (row?.resourceType !== NESTED_STACK_TYPE || row.provisionedBy === 'cc-api') continue;
    await collect(
      backend,
      exportIndex,
      `${source}~${id}`,
      `${target}~${id}`,
      region,
      { stackName: target, logicalId: id },
      depth + 1,
      out
    );
  }
}

function copyOf(entry: Entry, region: string): DetachedRecord {
  const {
    parentStack: _parentStack,
    parentLogicalId: _parentLogicalId,
    parentRegion: _parentRegion,
    detachingTo: _detachingTo,
    ...rest
  } = entry.state as DetachedRecord;
  return {
    ...rest,
    stackName: entry.target,
    region,
    ...(entry.parent && {
      parentStack: entry.parent.stackName,
      parentLogicalId: entry.parent.logicalId,
      parentRegion: region,
    }),
    detachedFrom: { stackName: entry.source, region },
  };
}

/** A copy whose source is still the same lifetime is this detach's own, so it may be rewritten. */
function isOwnCopy(existing: StackState, entry: Entry, region: string): boolean {
  const from = detachedFromOf(existing);
  return (
    from?.stackName === entry.source &&
    from.region === region &&
    from.complete !== true &&
    existing.stackInstanceId === entry.state.stackInstanceId
  );
}

type FinishBackend = Pick<
  DetachBackend,
  'getState' | 'saveState' | 'loadRetainedRecord' | 'saveRetainedResources'
>;

/** Re-reads under If-Match, so a copy that changed since fails the move. */
async function markRemoving(
  backend: FinishBackend,
  source: string,
  target: string,
  region: string
): Promise<void> {
  const read = await backend.getState(target, region);
  const from = detachedFromOf(read?.state);
  if (!read || from?.stackName !== source || from.complete === true || from.removing === true) {
    return;
  }
  await backend.saveState(
    target,
    region,
    { ...read.state, detachedFrom: { ...from, removing: true } } as DetachedRecord,
    { expectedEtag: read.etag }
  );
}

/** Where a delete later in this deploy finds the records of a kept stack. */
function noteKeptAs(source: string, target: string): void {
  getNestedCleanupQueue()?.tree.keptAs.set(source, target);
}

/** Re-reads under If-Match: a copy that changed since is left for the next run. */
async function markComplete(
  backend: FinishBackend,
  source: string,
  target: string,
  region: string
): Promise<void> {
  noteKeptAs(source, target);
  // Kept access keys the source's delete recorded at the source name follow the copy too.
  await moveRetainedEntries(backend, source, target, region);
  const read = await backend.getState(target, region);
  const from = detachedFromOf(read?.state);
  if (!read || from?.stackName !== source || from.complete === true) return;
  await backend.saveState(
    target,
    region,
    { ...read.state, detachedFrom: { ...from, complete: true } } as DetachedRecord,
    { expectedEtag: read.etag }
  );
}

/** The copies under `target`, deepest first, as their sources went. */
async function completeBelow(
  backend: FinishBackend & Pick<S3StateBackend, 'listStacks'>,
  source: string,
  target: string,
  region: string
): Promise<void> {
  const below = (await backend.listStacks(`${target}~`))
    .filter((r) => r.region === region && r.stackName.startsWith(`${target}~`))
    .sort((a, b) => b.stackName.split('~').length - a.stackName.split('~').length);
  for (const child of below) {
    const at = child.stackName.slice(target.length);
    if ((await backend.getState(`${source}${at}`, region)) !== null) continue;
    const copy = await backend.getState(child.stackName, region);
    if (detachedFromOf(copy?.state)?.removing !== true) continue;
    await markComplete(backend, `${source}${at}`, child.stackName, region);
  }
}

/**
 * A re-run after a kill that came after the sources went: no source is left to name the copy,
 * so the kept-stack names of this row are listed.
 */
async function finishInterruptedMove(
  backend: FinishBackend & Pick<S3StateBackend, 'listStacks'>,
  parentStackName: string,
  logicalId: string,
  region: string
): Promise<void> {
  const source = `${parentStackName}~${logicalId}`;
  const prefix = `${parentStackName.replaceAll('~', '-')}-${logicalId}-retained-`;
  for (const ref of await backend.listStacks(prefix)) {
    if (ref.region !== region || !ref.stackName.startsWith(prefix)) continue;
    if (ref.stackName.slice(prefix.length).includes('~')) continue;
    const top = await backend.getState(ref.stackName, region);
    const from = detachedFromOf(top?.state);
    // A copy never marked `removing` lost its source some other way (a Delete removal).
    if (from?.stackName !== source || (from.removing !== true && from.complete !== true)) continue;
    await completeBelow(backend, source, ref.stackName, region);
    await markComplete(backend, source, ref.stackName, region);
  }
}

/**
 * Moves a Retain-kept nested row's child records to a stack of their own before the row is
 * dropped: copies first (inert while their source lives), then deletes the sources deepest first.
 * Throws, keeping the row, on anything it cannot move.
 */
export async function detachKeptNestedChild(
  backend: DetachBackend,
  exportIndex: (StackExportsRemover & ExportsReader) | undefined,
  parentStackName: string,
  logicalId: string,
  region: string
): Promise<string | undefined> {
  const source = `${parentStackName}~${logicalId}`;
  const head = await backend.getState(source, region);
  if (!head) {
    await finishInterruptedMove(backend, parentStackName, logicalId, region);
    return undefined;
  }
  if (exportIndex === undefined) {
    throw new Error('Internal error: a nested stack cannot be kept without the exports index.');
  }
  const target = retainedChildStackName(
    parentStackName,
    logicalId,
    region,
    head.state.stackInstanceId
  );
  const entries: Entry[] = [];
  await collect(backend, exportIndex, source, target, region, undefined, 0, entries);
  for (const entry of entries) {
    const existing = await backend.getState(entry.target, region);
    if (!existing) continue;
    if (!isOwnCopy(existing.state, entry, region)) {
      throw refusal(
        safeMsg`Cannot keep nested stack ${displayStackName(entry.source)} as ${displayStackName(entry.target)}: ` +
          `a state record of that name already exists and is not a copy of it. cdkd does not ` +
          `overwrite it. The row was not dropped.`
      );
    }
    entry.targetEtag = existing.etag;
  }
  for (const entry of entries) {
    await backend.saveState(
      entry.target,
      region,
      copyOf(entry, region),
      entry.targetEtag !== undefined ? { expectedEtag: entry.targetEtag } : { mustNotExist: true }
    );
  }
  for (const entry of entries) noteKeptAs(entry.source, entry.target);
  // Every source is marked before the first `removing` mark: from then on a Delete removal of a
  // source refuses instead of leaving a copy a later re-run would complete.
  for (const entry of entries) {
    if (detachingToOf(entry.state) === entry.target) continue;
    await backend.saveState(
      entry.source,
      region,
      { ...entry.state, detachingTo: entry.target } as DetachedRecord,
      { expectedEtag: entry.sourceEtag }
    );
  }
  for (const entry of entries) await markRemoving(backend, entry.source, entry.target, region);
  // Deepest first: a grandchild source outliving its parent's would be adopted by a re-added row.
  for (const entry of [...entries].reverse()) {
    const { indexSettled } = await removeStackRecord(backend, exportIndex, {
      stackName: entry.source,
      region,
      mayPublish: true,
    });
    await indexSettled;
  }
  await completeBelow(backend, source, target, region);
  for (const entry of entries) await markComplete(backend, entry.source, entry.target, region);
  getLogger().info(
    safeMsg`Kept nested stack ${displayStackName(source)} as the stack ${displayStackName(target)} ` +
      safeMsg`(DeletionPolicy: Retain); a new row ${logicalId} starts an empty nested stack. ` +
      safeMsg`${cdkdRemedy('cdkd state destroy')} on that stack deletes the kept resources.`
  );
  return target;
}

function destroyChildRemedy(child: string, region: string): ReturnType<typeof pasteableCommand> {
  return pasteableCommand('cdkd state destroy', [
    { value: child, hole: 'stack', opts: { plainIdent: true } },
    { flag: '--stack-region', value: region, hole: 'region' },
  ]);
}

/** Ends a message with the command, after why it cannot name the stack if it cannot. */
export function destroyChildSentence(child: string, region: string): string {
  const remedy = destroyChildRemedy(child, region);
  const withheld = withheldTargetClause(
    remedy,
    'stack',
    'cdkd state destroy',
    "This nested stack's name"
  ).trimStart();
  return `${withheld && `${withheld} `}To delete its resources, run: ${remedy.command}`;
}

function keptUnfinishedChildWarning(child: string, region: string): string {
  return (
    safeMsg`Kept nested stack ${displayStackName(child)} where it is, as its DeletionPolicy retains it: ` +
    `its create never finished, so it does not become a stack of its own. ` +
    destroyChildSentence(child, region)
  );
}

/** The Retain arms' hook: a no-op for any other type. */
export async function keepRetainedNestedChild(
  resourceType: string,
  logicalId: string
): Promise<void> {
  if (resourceType !== NESTED_STACK_TYPE) return;
  const ctx = getCurrentNestedStackContext();
  if (!ctx) {
    throw new Error(
      'Internal error: a nested stack row was kept outside a nested-stack scope, so its child ' +
        'records cannot be moved. The row was not dropped.'
    );
  }
  // Its records are not a finished stack's: the failed create's journal still belongs to them.
  const parent = await ctx.stateBackend.getState(ctx.parentStackName, ctx.parentRegion);
  const rows = parent?.state.resources;
  if (isReadableBag(rows) && isUnfinishedCreateRow(rows![logicalId])) {
    const child = `${ctx.parentStackName}~${logicalId}`;
    if ((await ctx.stateBackend.getState(child, ctx.parentRegion)) !== null) {
      getLogger().warn(keptUnfinishedChildWarning(child, ctx.parentRegion));
    }
    return;
  }
  await detachKeptNestedChild(
    ctx.stateBackend,
    ctx.exportIndexStore,
    ctx.parentStackName,
    logicalId,
    ctx.parentRegion
  );
}

/**
 * A copy is a stack of its own only once its move completed. Before that it is inert: while its
 * source of the same lifetime exists both name the same resources, and once the source went
 * another way its resources may be gone and their names reused.
 */
export async function refuseInertDetachedCopy(
  backend: Pick<S3StateBackend, 'getState'>,
  stackName: string,
  state: StackState
): Promise<void> {
  const from = detachedFromOf(state);
  if (!from || from.complete === true) return;
  const source = await backend.getState(from.stackName, from.region);
  const sameLifetime = source !== null && source.state.stackInstanceId === state.stackInstanceId;
  throw refusal(
    safeMsg`${displayStackName(stackName)} is a copy of nested stack ${displayStackName(from.stackName)} ` +
      `that cdkd has not finished keeping as a stack of its own` +
      (sameLifetime
        ? '; both name the same resources. Re-run the deploy or destroy that removed its row; it finishes the move.'
        : safeMsg`, and that record is gone. If the deploy or destroy that removed its row was ` +
          `interrupted, re-run it to finish the move. Otherwise the record may name resources ` +
          safeMsg`deleted since or re-created under the same names: check them with ` +
          safeMsg`${cdkdRemedy('cdkd state show')}, then drop the record with ${cdkdRemedy('cdkd state orphan')}.`)
  );
}
