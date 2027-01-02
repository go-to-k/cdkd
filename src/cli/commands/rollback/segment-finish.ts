import { PartialFailureError } from '../../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { shownLogicalId } from '../../../deployment/rollback-executor/messages.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import {
  newerReaderRefusal,
  type NewerReaderArgs,
  type NewerReaderHit,
} from '../../../deployment/rollback-executor/newer-readers-preflight.js';
import {
  closedHeldWhy,
  segmentHolds,
  type HeldWhy,
  type SegmentHolds,
} from '../../../deployment/rollback-executor/segment-holds.js';
import { isNestedRecordName } from '../../../state/nested-stack-name.js';
import { replayRunView } from '../../../deployment/rollback-executor/replay-view.js';
import { splitDeferredReaders } from './deferred-readers.js';
import {
  revertsAhead,
  type RevertsAhead,
  withOtherWaits,
} from '../../../deployment/rollback-executor/reverts-ahead.js';
import type { CdkdError } from '../../../utils/error-handler.js';
import type { FailedOperation } from '../../../deployment/rollback-executor/types.js';

/** A segment's failed-op passes, as `splitDeferredReaders` splits them. */
export interface FailedPasses {
  now: FailedOperation[];
  deferred: FailedOperation[];
  late: FailedOperation[];
  awaits: Map<FailedOperation, ReadonlySet<string>>;
  ahead?: Map<FailedOperation, RevertsAhead>;
}

export type SegmentStart =
  | { kind: 'refused'; refusal: CdkdError }
  | { kind: 'run'; passes: FailedPasses; holds: SegmentHolds };

/** The one hold predicate the run and the plan call: the failed ops as the run's passes split them. */
export function holdsFor(
  args: Omit<NewerReaderArgs, 'failedOperations'>,
  passes: Pick<FailedPasses, 'now' | 'deferred' | 'late'>
): SegmentHolds {
  return segmentHolds({
    ...args,
    failedOperations: [...passes.now, ...passes.deferred, ...passes.late],
    laterFailed: [...passes.deferred, ...passes.late].map((op) => op.logicalId),
  });
}

export function failedPasses(
  failedToReplay: readonly FailedOperation[],
  stateResources: NewerReaderArgs['stateResources'],
  completedOps: NewerReaderArgs['operations']
): FailedPasses {
  return splitDeferredReaders(failedToReplay, stateResources, completedOps);
}

/**
 * Before a segment runs: hold what a record that stays reads, run the rest. Inside a nested child
 * the whole segment is refused, as before: only a top-level deploy converges it.
 */
export function startSegment(
  args: Omit<NewerReaderArgs, 'failedOperations'>,
  failedToReplay: readonly FailedOperation[],
  stackName: string
): SegmentStart {
  const passes = failedPasses(failedToReplay, args.stateResources, args.operations);
  const holds = holdsFor(args, passes);
  if (holds.hits.length > 0 && isNestedRecordName(stackName)) {
    return { kind: 'refused', refusal: newerReaderRefusal(holds.hits[0]!, stackName, true) };
  }
  // A hit always holds its target; should none be held, refuse the segment as before.
  if (holds.hits.length > 0 && holds.held.size === 0) {
    return { kind: 'refused', refusal: newerReaderRefusal(holds.hits[0]!, stackName, false) };
  }
  if (holds.held.size === 0) {
    const ahead = withOtherWaits(
      revertsAhead(
        [...passes.now, ...passes.awaits.keys()],
        args.stateResources,
        args.operations,
        args.orphanLogicalIds,
        replayRunView(args.moves, () => [])
      ),
      passes.awaits
    );
    return {
      kind: 'run',
      passes: {
        ...passes,
        now: passes.now.filter((op) => !ahead.has(op)),
        late: [...new Set([...passes.late, ...ahead.keys()])],
        ahead,
      },
      holds,
    };
  }
  const unheld = (op: FailedOperation): boolean => !holds.held.has(op.logicalId);
  return {
    kind: 'run',
    passes: {
      now: passes.now.filter(unheld),
      deferred: passes.deferred.filter(unheld),
      late: passes.late.filter(unheld),
      awaits: new Map([...passes.awaits].filter(([op]) => unheld(op))),
    },
    holds,
  };
}

const readerText = (hit: NewerReaderHit): string =>
  hit.copy === undefined
    ? safeMsg`${shownLogicalId(hit.reader)}, which a newer deploy wrote and its rollback left in state, reads ${shownLogicalId(hit.target)}`
    : safeMsg`the copy of ${shownLogicalId(hit.reader)} at ${displayPhysicalId(hit.copy.resourceType, hit.copy.physicalId)}, which a newer segment's rollback left in AWS and cdkd no longer manages, reads ${shownLogicalId(hit.target)}`;

/** Why the closure held `id`: what `why.from` is to it, one sentence with no `; `. */
function closureText(id: string, why: HeldWhy): string {
  const y = shownLogicalId(id);
  const x = shownLogicalId(why.from);
  switch (why.kind) {
    case 'reads':
      return safeMsg`${x} reads ${y}`;
    case 'after':
      return safeMsg`${y} comes after ${x} in this rollback's order`;
    case 'failed':
      return safeMsg`${y} is a failed operation replayed after the held completed ones`;
    case 'slot':
      return safeMsg`${y} and ${x} write one object in place`;
    case 'twin':
      return safeMsg`${y} is the same resource as ${x}`;
    case 'parent':
      return safeMsg`${y}'s delete may take ${x}, a child of its type`;
    case 'child':
      return safeMsg`${y} may be a child that ${x}'s delete takes`;
    case 'function':
      return safeMsg`${x} names the function ${y} writes`;
    case 'names-function':
      return safeMsg`${y} names the function ${x} writes`;
    case 'may-name':
      return safeMsg`${x}'s record holds a value cdkd cannot read, which may name ${y}`;
    case 'unreadable':
      return safeMsg`${y}'s record holds a value cdkd cannot read, which may name ${x}`;
    case 'named':
      return safeMsg`${x}'s record names ${y}`;
    case 'names':
      return safeMsg`${y}'s record names ${x}`;
  }
}

/** Each held op a hit does not name, and why: the sentences after the hits' reason. */
function closureReasons(holds: SegmentHolds, ids: readonly string[]): string {
  const texts = ids.flatMap((id) => {
    const why = holds.why?.get(id);
    return why === undefined ? [] : [closureText(id, why)];
  });
  return texts.join('. ');
}

/** The held ops and why, as the plan and the run both print it. */
export function heldLine(holds: SegmentHolds): string {
  const held = [...holds.held].sort();
  const ids = held.map(shownLogicalId).join(', ');
  const why = [...new Set(holds.hits.map(readerText))].join('; ');
  const more = closureReasons(holds, held);
  return `HELD ${ids}: left as the newer deploy left them, because ${why}${more === '' ? '' : `. ${more}`}`;
}

/** What ends a run that finished a segment with ops held: exit 2, and the way out. */
export function heldStopError(
  holds: SegmentHolds,
  stackName: string,
  olderSegments: number,
  warnings = 0
): Error {
  const deploy = proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`');
  const rerun = proseQuoted(cdkdRemedy('cdkd rollback', stackName), '`');
  const copyHeld = holds.hits.some((hit) => hit.copy !== undefined);
  return new PartialFailureError(
    `Rollback held ${holds.held.size} operation(s) that a newer deploy's resources still read, ` +
      `and rolled back the rest of the segment. The journal keeps the segment` +
      (olderSegments > 0 ? `, and its ${olderSegments} older segment(s) were not replayed` : '') +
      `. ` +
      (copyHeld
        ? safeMsg`A copy a newer rollback left in AWS holds them, which a re-run never clears: run ${deploy} to converge the stack; its success sets the journal aside.`
        : safeMsg`Run ${deploy} to converge the stack (its success sets the journal aside), or run ${rerun} again once nothing the newer deploy wrote reads them.`) +
      (warnings > 0
        ? ` ${warnings} other operation(s) were skipped or could not be recovered (see warnings above).`
        : '')
  );
}

/** The plan's line for the segments behind one that holds: the run stops there too. */
export function olderNotRun(olderSegments: number, held: number): string {
  return `\n  Segments 1-${olderSegments}: not run: a newer segment still holds ${held} operation(s).`;
}

/** The segment as far as it ran: a held op's old copy stays the journal's to record. */
export function ranPart<T extends { operations: readonly { logicalId: string }[] }>(
  segment: T,
  holds: SegmentHolds | undefined
): T {
  if (holds === undefined) return segment;
  return {
    ...segment,
    operations: segment.operations.filter((op) => !holds.held.has(op.logicalId)),
  };
}

/**
 * The holds as the run closed them over its own replay order: the ids it added are warned of, and
 * every later gate (retained copies, the stop's count) reads the closed set.
 */
export function widenedHolds(
  holds: SegmentHolds | undefined,
  closed: ReadonlySet<string> | undefined,
  logger: { warn(message: string): void }
): SegmentHolds | undefined {
  if (holds === undefined || closed === undefined) return holds;
  const why = closedHeldWhy(closed);
  const added = [...closed].filter((id) => !holds.held.has(id)).sort();
  if (added.length === 0) return holds;
  const ids = added.map(shownLogicalId).join(', ');
  const reasons = closureReasons({ ...holds, why }, added);
  logger.warn(
    reasons === ''
      ? safeMsg`  Also HELD ${asIsMessage(ids)}: the rollback's order puts them after an operation it holds`
      : safeMsg`  Also HELD ${asIsMessage(ids)}: ${asIsMessage(reasons)}`
  );
  return {
    ...holds,
    held: new Set([...holds.held, ...added]),
    why: new Map([...(holds.why ?? []), ...why]),
  };
}
