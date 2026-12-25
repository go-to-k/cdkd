import { createHash } from 'node:crypto';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import { importableOutputKeys, isReadableBag, type StackState } from '../types/state.js';
import { getCurrentNestedStackContext } from '../provisioning/nested-stack-context.js';
import { markNonRetryable } from './retryable-errors.js';
import { moveRetainedEntries } from './retained-readoption.js';
import { CdkdError } from '../utils/error-handler.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { getLogger } from '../utils/logger.js';
import { removeStackRecord, type StackExportsRemover } from '../state/stack-record-removal.js';

type DetachBackend = Pick<
  S3StateBackend,
  | 'getState'
  | 'saveState'
  | 'deleteState'
  | 'loadRollbackJournal'
  | 'loadRetainedRecord'
  | 'saveRetainedResources'
  | 'ensureRetainedTombstone'
>;

/** Where a detached copy came from: the copy is inert while that record lives in this lifetime. */
export interface DetachedFrom {
  stackName: string;
  region: string;
}

type DetachedRecord = StackState & { detachedFrom?: DetachedFrom };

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
  const { stackName, region } = from as Record<string, unknown>;
  if (typeof stackName !== 'string' || typeof region !== 'string') return undefined;
  return { stackName, region };
}

interface Entry {
  source: string;
  target: string;
  state: StackState;
  parent?: { stackName: string; logicalId: string };
  targetEtag?: string;
}

function refusal(message: string): Error {
  return markNonRetryable(new CdkdError(message, 'NESTED_CHILD_DETACH_REFUSED'));
}

async function collect(
  backend: DetachBackend,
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
  if (importableOutputKeys(state).length > 0) {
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
  out.push({ source, target, state, ...(parent && { parent }) });
  for (const [id, row] of Object.entries(state.resources)) {
    if (row?.resourceType !== NESTED_STACK_TYPE || row.provisionedBy === 'cc-api') continue;
    await collect(
      backend,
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
    existing.stackInstanceId === entry.state.stackInstanceId
  );
}

/**
 * Moves a Retain-kept nested row's child records to a stack of their own before the row is
 * dropped: copies first (inert while their source lives), then deletes the sources deepest first.
 * Throws, keeping the row, on anything it cannot move.
 */
export async function detachKeptNestedChild(
  backend: DetachBackend,
  exportIndex: StackExportsRemover | undefined,
  parentStackName: string,
  logicalId: string,
  region: string
): Promise<string | undefined> {
  const source = `${parentStackName}~${logicalId}`;
  const head = await backend.getState(source, region);
  if (!head) return undefined;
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
  await collect(backend, source, target, region, undefined, 0, entries);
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
    await backend.saveState(entry.target, region, copyOf(entry, region), {
      ...(entry.targetEtag !== undefined && { expectedEtag: entry.targetEtag }),
    });
    await moveRetainedEntries(backend, entry.source, entry.target, region);
  }
  // Deepest first: a grandchild source outliving its parent's would be adopted by a re-added row.
  for (const entry of [...entries].reverse()) {
    const { indexSettled } = await removeStackRecord(backend, exportIndex, {
      stackName: entry.source,
      region,
      mayPublish: true,
    });
    await indexSettled;
  }
  getLogger().info(
    safeMsg`Kept nested stack ${displayStackName(source)} as the stack ${displayStackName(target)} ` +
      safeMsg`(DeletionPolicy: Retain); a new row ${logicalId} starts an empty nested stack. ` +
      safeMsg`${cdkdRemedy('cdkd state destroy')} on that stack deletes the kept resources.`
  );
  return target;
}

/** The Retain arms' hook: a no-op for any other type, or outside a nested-stack scope. */
export async function keepRetainedNestedChild(
  resourceType: string,
  logicalId: string
): Promise<void> {
  if (resourceType !== NESTED_STACK_TYPE) return;
  const ctx = getCurrentNestedStackContext();
  if (!ctx) return;
  await detachKeptNestedChild(
    ctx.stateBackend,
    ctx.exportIndexStore,
    ctx.parentStackName,
    logicalId,
    ctx.parentRegion
  );
}

/**
 * A detached copy written before an interrupt is inert while its source record of the same
 * lifetime exists: both name the same resources, and the source's parent may still use them.
 */
export async function refuseInertDetachedCopy(
  backend: Pick<S3StateBackend, 'getState'>,
  stackName: string,
  state: StackState
): Promise<void> {
  const from = detachedFromOf(state);
  if (!from) return;
  const source = await backend.getState(from.stackName, from.region);
  if (!source || source.state.stackInstanceId !== state.stackInstanceId) return;
  throw refusal(
    safeMsg`${displayStackName(stackName)} is a copy of nested stack ${displayStackName(from.stackName)} ` +
      `that cdkd has not finished keeping as a stack of its own, and both name the same resources. ` +
      `Re-run the deploy or destroy that removed its row; it finishes the move.`
  );
}
