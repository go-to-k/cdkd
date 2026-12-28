import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import type { RetainedResource } from '../../state/s3-state-backend/shared.js';
import type { Logger } from '../../types/config.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displayIdent, displaySafe, displayStackName, safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { isReplacementOp, resolveReplacementOldType } from './plan/classify.js';
import { keptCopiesWriter } from '../retained-readoption.js';
import { keepRetainedAccessKeys } from '../stack-access-keys.js';
import type { CompletedOperation, RollbackExecutorContext } from './types.js';
import {
  orphansAfterRollback,
  type ResourceState,
  type StackOrphanRecord,
  type StackState,
} from '../../types/state.js';
import type { RollbackJournalSegment } from '../../types/rollback-journal.js';
import { retainedRow, sameRetainedCopy } from '../retained-copy-identity.js';
import { completedReplayEntries, journaledOrphanPrintingBag } from '../secret-name-needles.js';

type RecordedCopy =
  | { resourceType?: unknown; physicalId?: unknown; properties?: unknown; provisionedBy?: unknown }
  | null
  | undefined;

/** Whether `record` names `copy`: proven one copy, by the rules every `retained.json` writer uses. */
function namesCopy(record: RecordedCopy, copy: ResourceState, type: string): boolean {
  if (record == null || typeof record.resourceType !== 'string') return false;
  if (typeof record.physicalId !== 'string') return false;
  return sameRetainedCopy(
    retainedRow('', {
      resourceType: record.resourceType,
      physicalId: record.physicalId,
      properties: record.properties,
      provisionedBy: record.provisionedBy,
    }),
    retainedRow('', { ...copy, resourceType: type })
  );
}

/**
 * The old copies a replacement kept under `UpdateReplacePolicy: Retain` that no record names once
 * the segment's replay ended: its journal entry is their only record, so they are decided on the
 * end state, whichever arm skipped, held or orphaned the op.
 */
export function unrecordedRetainedCopies(
  operations: readonly CompletedOperation[],
  records: Iterable<RecordedCopy>,
  keptAt?: number
): RetainedResource[] {
  const named: RecordedCopy[] = [...records];
  const out: RetainedResource[] = [];
  for (const op of operations) {
    if (!isReplacementOp(op) || op.oldDeletedBeforeCreate === true) continue;
    // `??`, not `||`: a journaled false is a deleted old copy, whatever the policy said.
    if (!(op.oldResourceRetained ?? op.previousState?.updateReplacePolicy === 'Retain')) continue;
    // An earlier run's landed save already made the old copy its record again.
    if (op.reversal !== undefined) continue;
    const old = op.previousState!;
    const oldType = resolveReplacementOldType(op);
    if (typeof old.physicalId !== 'string' || old.physicalId === '' || !oldType.ok) continue;
    if (named.some((record) => namesCopy(record, old, oldType.oldType))) continue;
    named.push({ ...old, resourceType: oldType.oldType });
    out.push(retainedRow(op.logicalId, { ...old, resourceType: oldType.oldType }, keptAt));
  }
  return out;
}

/** Every copy a record of the stack names: its resources, rollback orphans and listed copies. */
export function* recordedCopies(
  resources: Readonly<Record<string, RecordedCopy>>,
  ...hosts: ReadonlyArray<{ orphans?: unknown; supersededResources?: unknown }>
): Generator<RecordedCopy> {
  yield* Object.values(resources);
  for (const host of hosts) {
    for (const list of [host.orphans, host.supersededResources]) {
      if (!Array.isArray(list)) continue;
      for (const row of list as Array<{ state?: RecordedCopy } | null>) yield row?.state;
    }
  }
}

/** What the run's next save records: resources, listed copies and the orphans that survive it. */
export interface SavedView {
  resources: Readonly<Record<string, ResourceState>>;
  base: Pick<StackState, 'orphans' | 'supersededResources'>;
  superseded: { supersededResources?: unknown };
  minted: readonly StackOrphanRecord[];
}

/** One stack's keeper, called before each segment's journal entry goes. */
export function retainedCopiesKeeper(
  target: {
    backend: Parameters<typeof keptCopiesWriter>[0];
    stackName: string;
    region: string;
    logger: Pick<Logger, 'warn' | 'error'>;
  },
  ctx: Pick<RollbackExecutorContext, 'maskStackSecretNames'>,
  /** Undefined while the last save has not landed: nothing in memory is a record yet. */
  view: () => SavedView | undefined
): (
  segment: Pick<RollbackJournalSegment, 'operations' | 'importedResources' | 'timestamp'>
) => Promise<boolean> {
  const { backend, stackName, region, logger } = target;
  const write = keptCopiesWriter(backend, stackName, region);
  return (segment) => {
    const saved = view();
    const operations = segment.operations ?? [];
    const printing = journaledOrphanPrintingBag(
      completedReplayEntries(operations),
      saved?.resources ?? {}
    );
    return keepUnrecordedRetainedCopies({
      operations,
      records: [
        ...(saved === undefined
          ? []
          : recordedCopies(
              saved.resources,
              saved.superseded,
              { supersededResources: saved.base.supersededResources },
              orphansAfterRollback(saved.base, saved.minted)
            )),
        ...(segment.importedResources ?? []),
      ],
      ...(typeof segment.timestamp === 'number' && { keptAt: segment.timestamp }),
      write,
      stackName,
      logger,
      mask: (text) => ctx.maskStackSecretNames?.([printing])(text) ?? text,
    });
  };
}

/**
 * Before a segment's journal entry goes: records each retained copy no record names in the stack's
 * `retained.json` and says so. False when the write failed, so the caller keeps the segment.
 */
export async function keepUnrecordedRetainedCopies(input: {
  operations: readonly CompletedOperation[];
  records: Iterable<RecordedCopy>;
  /** When the failed deploy kept the copies: a holder of the name created later is not theirs. */
  keptAt?: number;
  write: (entries: readonly RetainedResource[]) => Promise<void>;
  stackName: string;
  logger: Pick<Logger, 'warn' | 'error'>;
  mask: (text: string) => string;
}): Promise<boolean> {
  const copies = unrecordedRetainedCopies(input.operations, input.records, input.keptAt);
  if (copies.length === 0) return true;
  const shown = (copy: RetainedResource): string =>
    displaySafe(input.mask(String(displayPhysicalId(copy.resourceType, copy.physicalId))));
  try {
    // An access key copy goes through the kept-key choke point first, which protects it too.
    for (const copy of copies) {
      await keepRetainedAccessKeys(copy.resourceType, copy.logicalId, copy.physicalId);
    }
    await input.write(copies);
  } catch (error) {
    input.logger.error(
      safeMsg`Could not record the old copies ${copies.map(shown).join(', ')} of ` +
        safeMsg`${displayStackName(input.stackName)} that UpdateReplacePolicy: Retain kept in AWS ` +
        safeMsg`(${input.mask(describeAwsFailure(error).summary)}); the rollback journal entry, their ` +
        `only record, is kept. Re-run the rollback once the state bucket accepts writes.`
    );
    return false;
  }
  for (const copy of copies) {
    input.logger.warn(
      safeMsg`  Rollback: ${displayIdent(copy.logicalId)}'s old copy ${shown(copy)} ` +
        safeMsg`(${displayIdent(copy.resourceType)}), kept in AWS by UpdateReplacePolicy: Retain, ` +
        `was not put back as its record, so cdkd listed it in the kept-resource record ` +
        safeMsg`(retained.json) of ${displayStackName(input.stackName)}. cdkd never deletes it, a ` +
        `destroy included: delete it by hand once its data is no longer needed, or adopt it with ` +
        safeMsg`${proseQuoted(cdkdRemedy('cdkd import'))}. A whole-stack ` +
        safeMsg`${proseQuoted(cdkdRemedy('cdkd state orphan'))} forgets the entry.`
    );
  }
  return true;
}
