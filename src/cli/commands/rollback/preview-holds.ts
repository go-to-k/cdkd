import type { ResourceState, SupersededResourceRecord } from '../../../types/state.js';
import type { CompletedOperation } from '../../../deployment/rollback-executor/types.js';
import type { NewCopyReaders } from '../../../deployment/rollback-executor/replay-scope.js';
import {
  createdDeleteVerdict,
  readoptVerdict,
  restoredRecordsOf,
  reversalOrder,
  reversalVerdict,
} from '../../../deployment/rollback-executor/plan/new-copy-readers.js';
import {
  deleteFirstBlockers,
  isReplacementOp,
  movedIdLeftForCleanup,
  orphanedReaderRefs,
  resolveReplacementOldType,
} from '../../../deployment/rollback-executor/plan.js';
import {
  heldBehind,
  orphanedReplacements,
  type UnrestoredKind,
} from '../../../deployment/rollback-executor/unrestored-replacements.js';
import { listedCopyReaders } from '../../../deployment/rollback-executor/listed-copy-readers.js';
import {
  dropHeldSuperseded,
  supersededResourcesOf,
} from '../../../deployment/superseded-resources.js';
import { startedCredentialReaders } from '../../../deployment/credential-rotation-marks.js';
import { SURVIVOR_LIVE_READ_TYPES } from '../../../deployment/rollback-executor/replaced-survivor.js';
import { SDK_PHYSICAL_ID_CLASSES } from '../../../deployment/physical-id-classes.js';
import { valueMentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { nameKeyFor } from '../../../deployment/replacement-name-holder/holder-probe.js';
import { SENT_NAME_REWRITTEN } from '../../../deployment/replacement-name-holder/name-keys.js';

import type { FailedOperation } from '../../../deployment/rollback-executor/types.js';
import type { RollbackPlanItem } from '../../../deployment/rollback-executor.js';

/** Rows the run lists only once a live read proves the kept copy's identity. */
const UNPROVEN_ROWS = new WeakSet<SupersededResourceRecord>();

/**
 * What the run will do with an item's copy that its readers still use, through the run's own
 * verdicts (rollback-executor/plan/new-copy-readers.ts). `runtime`: the run decides it from what it
 * meets (an AWS read, a moved-id cleanup's timing, a kept key's owner), so the plan cannot.
 */
export type PlannedHold = 'held' | 'in-use' | 'kept-listed' | 'runtime';

/** The plan assumes every op succeeds; skips and refusals leave a replacement unrestored. */
const SKIPS: ReadonlySet<string> = new Set([
  'unrecoverable-delete',
  'skip-mismatch',
  'skip-absent',
]);

export function predictHolds(args: {
  plan: readonly RollbackPlanItem[];
  view: Record<string, ResourceState>;
  /** The record's `supersededResources`; a new copy the run keeps listed is added, as the run does. */
  listed: SupersededResourceRecord[];
  /** Every journal segment, for the moved-id cleanups that delete a listed copy during the run. */
  journalOps: readonly CompletedOperation[];
  failedOps: readonly FailedOperation[];
  orphanLogicalIds: ReadonlySet<string>;
  /** This run's `--orphan` readers across segments (`orphanReaders`). */
  orphanedReaders?: ReadonlyMap<string, ReadonlySet<string>>;
  nested: boolean;
}): Map<RollbackPlanItem, PlannedHold> {
  const { plan, listed, orphanLogicalIds, nested } = args;
  // The records as the run leaves them step by step: a restore takes the old record back, a
  // created resource's delete drops it, and a kept copy stays.
  const view: Record<string, ResourceState> = { ...args.view };
  // Every step save of the run drops a listed copy a live record of its type holds again
  // (superseded-resources.ts `supersededAfterRollback`), and the plan drops it at each of its steps.
  const dropHeld = (): void => {
    const host = { supersededResources: [...listed] };
    dropHeldSuperseded(host, view);
    listed.splice(0, listed.length, ...supersededResourcesOf(host));
  };
  dropHeld();
  // The run asks a reversal's readers again after its re-create, whose record may hold one
  // (replay-reverse-replacement/finish.ts), and a split reversal's at its later delete step.
  const askedAfterRecreate = (
    op: CompletedOperation,
    item: RollbackPlanItem,
    current: ResourceState,
    deletedFirst: boolean
  ): PlannedHold | undefined => {
    if (item.deletesNewLater === true) return 'runtime';
    if (op.previousState === undefined || idUnknown(oldTypeOf(op), op.previousState)) {
      return 'runtime';
    }
    // The step leaves this record in the view whatever the answer.
    view[op.logicalId] = op.previousState;
    const readers = readersOf(op);
    if (readers === 'runtime') return 'runtime';
    const verdict = reversalVerdict(readers, current, deletedFirst);
    return verdict.kind === 'proceed' && !verdict.keptListed ? undefined : 'kept-listed';
  };
  const ops = plan.map((item) => item.op);
  const restored = restoredRecordsOf(ops);
  const blockers = deleteFirstBlockers(ops, args.failedOps);
  const cleaned = args.journalOps
    .filter(movedIdLeftForCleanup)
    .map((op) => [op.logicalId, op.previousState!.physicalId] as const);
  const orphaned = new Map(args.orphanedReaders ?? []);
  for (const [id, refs] of orphanedReaderRefs(ops, view, orphanLogicalIds)) {
    orphaned.set(id, new Set([...(orphaned.get(id) ?? []), ...refs]));
  }
  const unrestored: Map<string, UnrestoredKind> = orphanedReplacements(ops, view, orphanLogicalIds);
  const runtimeIds = new Set<string>();
  const kept = new Set<string>();
  const out = new Map<RollbackPlanItem, PlannedHold>();
  const readersOf = (op: CompletedOperation): NewCopyReaders | 'runtime' => {
    const listedReaders = listedCopyReaders(op.logicalId, listed, view, restored);
    const rows = listed.filter((row) => listedReaders.includes(row.logicalId));
    // A copy a moved-id cleanup deletes during the run reads the new copy only until then; one
    // a reversal keeps is listed only once AWS proves its identity.
    if (
      rows.some(
        (row) =>
          UNPROVEN_ROWS.has(row) ||
          cleaned.some(([id, pid]) => row.logicalId === id && row.state.physicalId === pid)
      )
    ) {
      return 'runtime';
    }
    if (
      op.resourceType === 'AWS::IAM::User' &&
      listed.some((row) => row.heldForCredentialReaders)
    ) {
      return 'runtime';
    }
    const started = startedCredentialReaders(op, nested);
    const orphanedIds = [...orphaned]
      .filter(([id, refs]) => id !== op.logicalId && refs.has(op.logicalId))
      .map(([id]) => id);
    const keptIds = [...kept].filter(
      (id) => id !== op.logicalId && view[id]?.dependencies?.includes(op.logicalId) === true
    );
    return {
      blocking: [],
      settled: [...new Set([...orphanedIds, ...started, ...listedReaders, ...keptIds])].sort(),
      settledOrphaned: orphanedIds,
      settledStarted: started,
      settledListed: listedReaders,
      settledKept: keptIds,
      recordSuperseded: () => undefined,
    };
  };
  for (const item of plan) {
    const { op, action } = item;
    const current = view[op.logicalId];
    let hold: PlannedHold | undefined;
    const deps = op.previousState?.dependencies ?? [];
    const behind =
      action === 'revert' || action.startsWith('reverse-replacement')
        ? heldBehind(op.previousState, op.logicalId, unrestored)
        : undefined;
    if (
      deps.some((d: unknown) => typeof d === 'string' && runtimeIds.has(d)) &&
      behind === undefined
    ) {
      hold = 'runtime';
    } else if (behind !== undefined) {
      hold = behind.failed.length > 0 ? 'in-use' : 'held';
    } else if (current !== undefined) {
      const readers = readersOf(op);
      if (readers === 'runtime') {
        if (action.startsWith('reverse-replacement') || action.startsWith('delete'))
          hold = 'runtime';
      } else if (action === 'reverse-replacement') {
        // An old copy that may survive is read from AWS first, and may be re-adopted.
        if (op.oldResourceMaySurvive !== undefined) hold = 'runtime';
        else {
          const order = reversalOrder(op, current, readers, blockers.get(op));
          const verdict = reversalVerdict(readers, current, order.deletedFirst);
          hold =
            verdict.kind === 'proceed'
              ? verdict.keptListed
                ? askedAfterRecreate(op, item, current, order.deletedFirst)
                : undefined
              : verdict.kind;
        }
      } else if (action === 'reverse-replacement-readopt') {
        const verdict = readoptVerdict(readers, current);
        hold =
          verdict.kind === 'proceed'
            ? verdict.keptListed
              ? 'kept-listed'
              : undefined
            : verdict.kind;
      } else if (op.changeType === 'CREATE' && action.startsWith('delete')) {
        const verdict = createdDeleteVerdict(readers);
        if (verdict.kind !== 'proceed') hold = verdict.kind;
      }
    }
    if (hold !== undefined) out.set(item, hold);
    // replay-completed.ts: a kept created resource and a held reversal both keep what they read.
    if (hold === 'held') kept.add(op.logicalId);
    if (hold === undefined || hold === 'kept-listed' || hold === 'runtime') {
      if (op.changeType === 'CREATE' && action.startsWith('delete')) delete view[op.logicalId];
      else if (
        (action === 'revert' || action.startsWith('reverse-replacement')) &&
        op.previousState !== undefined
      ) {
        view[op.logicalId] = op.previousState;
      }
    }
    if (hold === 'kept-listed' && current !== undefined) {
      const row = { logicalId: op.logicalId, supersededAt: 0, state: current };
      // replaced-survivor.ts `keptCopyIdentity`: such a copy is listed only if AWS answers.
      if (SURVIVOR_LIVE_READ_TYPES[current.resourceType] !== undefined) UNPROVEN_ROWS.add(row);
      listed.push(row);
    }
    if (isReplacementOp(op)) {
      if (hold === 'runtime') runtimeIds.add(op.logicalId);
      else if (hold === 'held' || SKIPS.has(action)) unrestored.set(op.logicalId, 'left');
      else if (hold === 'in-use' || action.startsWith('refuse-'))
        unrestored.set(op.logicalId, 'failed');
    }
    const writes = hold === undefined || hold === 'runtime';
    if (
      writes &&
      ((action === 'revert' && idUnknown(op.resourceType, op.previousState)) ||
        (action.startsWith('reverse-replacement') && idUnknown(oldTypeOf(op), op.previousState)))
    ) {
      dropRowsAnUnknownIdMayHold(listed);
    }
    dropHeld();
  }
  return out;
}

/** Types whose id a write derives from the recorded properties, so it is the old record's. */
const PROPERTY_DERIVED_IDS: ReadonlySet<string> = new Set(
  SDK_PHYSICAL_ID_CLASSES.filter(
    ([, idClass]) => idClass === 'name' || idClass === 'composite'
  ).map(([type]) => type)
);

/**
 * A write whose id the plan cannot know: one AWS mints or cdkd generates (a name the record's name
 * key does not carry is generated again, under the run's stack and logical id), one a provider
 * rewrites, a custom resource's (any id), a type not classified, or a name or scope a dynamic
 * reference resolves. An in-place revert counts: some providers' `update()` replaces the resource
 * (IAM role, ACM certificate, EC2 route, ...).
 */
export function idUnknown(type: string | undefined, record: ResourceState | undefined): boolean {
  if (record === undefined || type === undefined || !PROPERTY_DERIVED_IDS.has(type)) return true;
  if (Object.hasOwn(SENT_NAME_REWRITTEN, type)) return true;
  if (valueMentionsDynamicReference(record.properties)) return true;
  const key = nameKeyFor(type);
  const id = record.physicalId;
  if (key === undefined || typeof id !== 'string' || id === '') return true;
  const read = (path: readonly string[]): unknown => {
    let value: unknown = record.properties;
    for (const step of path) {
      value =
        typeof value === 'object' && value !== null
          ? (value as Record<string, unknown>)[step]
          : undefined;
    }
    return value;
  };
  // A scope the id leaves out (an ECS service's short ARN) comes back in the id AWS returns now.
  const segments = id.split(/[:/]/);
  const scoped = (key.scope ?? []).every((path) => {
    const value = read(path);
    const tail = typeof value === 'string' ? value.split(/[:/]/).pop() : undefined;
    return tail !== undefined && tail !== '' && segments.includes(tail);
  });
  return (
    !scoped ||
    !key.name.some((path) => {
      const value = read(path);
      return (
        typeof value === 'string' &&
        value !== '' &&
        (id === value || id.endsWith(`:${value}`) || id.endsWith(`/${value}`))
      );
    })
  );
}

/**
 * Such a write may land on a listed copy's id, and a record of that id holds the row
 * (superseded-resources.ts `supersededHolderOf`, any type): no row reads anything after, bar one
 * held for credential readers, which no record holds.
 */
export function dropRowsAnUnknownIdMayHold(listed: SupersededResourceRecord[]): void {
  listed.splice(
    0,
    listed.length,
    ...listed.filter((row) => row.heldForCredentialReaders !== undefined)
  );
}

function oldTypeOf(op: CompletedOperation): string | undefined {
  const resolved = resolveReplacementOldType(op);
  return resolved.ok ? resolved.oldType : undefined;
}
