/**
 * go-to-k/cdkd#9562: runs the real `cdkd rollback` plan and the real replay over one journal, so a
 * test compares the deletes the run sends with the plan's lines. A custom resource's update answers
 * another physical id when `movesTo` names one, as a handler deriving its id from its properties.
 */
import { expect, vi } from 'vite-plus/test';
import { PlannedRepoints } from '../../../src/cli/commands/rollback/preview-holds.js';
import { PlannedGate } from '../../../src/cli/commands/rollback/preview-left-live.js';
import { mayMoveReaders } from '../../../src/deployment/rollback-executor/plan/reader-repoints.js';
import { printRollbackPlanSegments } from '../../../src/cli/commands/rollback/preview.js';
import { failedOpsToReplay } from '../../../src/cli/commands/rollback/render.js';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { RevisionMoves } from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { ResourceState, SupersededResourceRecord } from '../../../src/types/state.js';
import { namesSameResource } from '../../../src/deployment/superseded-resources.js';

export const UPSTREAM_TYPE = 'AWS::SNS::Topic';
export const READER_TYPE = 'Custom::Reader';
export const PLAIN_READER_TYPE = 'AWS::SSM::Parameter';

export const upstream = (physicalId: string, tag: string): ResourceState => ({
  physicalId,
  resourceType: UPSTREAM_TYPE,
  properties: { Tag: tag },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

export const reader = (
  physicalId: string,
  reads: string,
  resourceType = READER_TYPE
): ResourceState => ({
  physicalId,
  resourceType,
  properties: {
    ...(resourceType === READER_TYPE && { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:h' }),
    Target: reads,
  },
  attributes: {},
  dependencies: ['X'],
  provisionedBy: 'sdk',
});

/** X's replacement: the deploy moved it from `from` to `to`. */
export const replacedX = (from: string, to: string, extra: Record<string, unknown> = {}) =>
  ({
    logicalId: 'X',
    changeType: 'UPDATE',
    resourceType: UPSTREAM_TYPE,
    provisionedBy: 'sdk',
    physicalId: to,
    properties: { Tag: 'new' },
    previousState: upstream(from, 'old'),
    wasReplaced: true,
    ...extra,
  }) as unknown as CompletedOperation;

/** A reader's op the deploy journaled without changing it (its record is as before). */
export const unchangedReader = (logicalId: string, record: ResourceState): CompletedOperation =>
  ({
    logicalId,
    changeType: 'UPDATE',
    resourceType: record.resourceType,
    provisionedBy: 'sdk',
    physicalId: record.physicalId,
    properties: record.properties,
    previousState: structuredClone(record),
  }) as unknown as CompletedOperation;

export interface Journal {
  /** Oldest first, as the journal holds them. */
  segments: Array<{
    ops: CompletedOperation[];
    failed?: FailedOperation[];
    previousDependencies?: Record<string, string[]>;
    /** Any other journal-segment field, as a removed segment's rollback leaves it. */
    extra?: Record<string, unknown>;
  }>;
  state: Record<string, ResourceState>;
  /** `cdkd rollback --revert-failed`. */
  revertFailed?: boolean;
  /** The record's `supersededResources`. */
  listed?: SupersededResourceRecord[];
}

export async function planText(
  journal: Journal,
  /** The state backend nested rows read their child through. */
  stateBackend: object = {}
): Promise<string> {
  const info: string[] = [];
  await printRollbackPlanSegments({
    journal: {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: journal.segments.map(({ ops, failed, previousDependencies, extra }, i) => ({
        ...extra,
        timestamp: typeof extra?.['timestamp'] === 'number' ? extra['timestamp'] : i + 1,
        operations: ops,
        ...(failed !== undefined && { failedOperations: failed }),
        ...(previousDependencies !== undefined && { previousDependencies }),
        reason: 'no-rollback-failure',
        initialDeploy: false,
      })),
    },
    logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
    options: { revertFailed: journal.revertFailed === true },
    inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
    planStateView: structuredClone(journal.state),
    listedCopies: structuredClone(journal.listed ?? []),
    providerRegistry: { getProviderFor: () => ({ provider: {}, provisionedBy: 'sdk' }) },
    region: 'us-east-1',
    setup: { stateBackend },
    stackName: 'S',
    orphanLogicalIds: new Set(),
  } as never);
  return info.join('\n');
}

export interface RunOutcome {
  /** `<logicalId>:<physicalId>` of every Delete the run sends. */
  deleted: string[];
  /** Logical ids the run sent an update. */
  updated: string[];
}

export async function runReplay(
  journal: Journal,
  world: {
    /** The id X's re-create is answered. */
    recreatedId: string;
    /** By logical id, the id a custom resource's update answers instead of its own. */
    movesTo?: Record<string, string>;
    /** By logical id, the attributes an update answers. */
    updateAttributes?: Record<string, Record<string, unknown>>;
  }
): Promise<RunOutcome> {
  const deleted: string[] = [];
  const updated: string[] = [];
  const provider = {
    create: vi.fn(async (logicalId: string) => ({
      physicalId: logicalId === 'X' ? world.recreatedId : `${logicalId}-created`,
      attributes: {},
    })),
    update: vi.fn(async (logicalId: string, physicalId: string, resourceType: string) => {
      updated.push(logicalId);
      const to = world.movesTo?.[logicalId];
      return to !== undefined && resourceType.startsWith('Custom::')
        ? { physicalId: to, wasReplaced: true, attributes: {}, oldPhysicalIdLeftForCleanup: true }
        : { physicalId, wasReplaced: false, attributes: world.updateAttributes?.[logicalId] ?? {} };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      deleted.push(`${logicalId}:${physicalId}`);
    }),
    getAttribute: vi.fn(),
  };
  const ctx = {
    region: 'us-east-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    supersededResources: [],
  } as unknown as RollbackExecutorContext;
  const moves: RevisionMoves = new Map();
  const records = structuredClone(journal.state);
  const rows: SupersededResourceRecord[] = structuredClone(journal.listed ?? []);
  const listing = {
    listedCopies: () => rows,
    onSuperseded: (entry: SupersededResourceRecord) => rows.push(entry),
    onSupersededSettled: (entry: SupersededResourceRecord) => {
      const kept = rows.filter((row) => !namesSameResource(row.state, entry.state));
      const settled = kept.length < rows.length;
      rows.splice(0, rows.length, ...kept);
      return settled;
    },
  };
  // Newest first, one shared state and moves, as `cdkd rollback` replays them.
  for (const { ops, failed } of [...journal.segments].reverse()) {
    let movedUpstreams: string[] = [];
    // As `cdkd rollback` picks them (render.ts `failedOpsToReplay`).
    const replayed = failedOpsToReplay(failed ?? [], journal.revertFailed === true);
    if (replayed.length > 0) {
      const result = await replayFailedOperations(replayed, records, 'S', ctx, {
        revisionMoves: moves,
        ...listing,
      });
      movedUpstreams = result.movedUpstreams ?? [];
    }
    await replayRollback(ops, records, 'S', ctx, {
      revisionMoves: moves,
      reversalUpstreams: movedUpstreams,
      ...listing,
    } as never);
  }
  // The plan seeds only steps `mayMoveReaders` names: every move the run made must come from one,
  // or a new move source in the run hides its readers from the plan.
  const ops = journal.segments.flatMap(({ ops, failed }) => [...ops, ...(failed ?? [])]);
  for (const id of moves.keys()) {
    expect(
      ops.some((op) => op.logicalId === id && mayMoveReaders(op, journal.state)),
      `the run moved readers of ${id}, which mayMoveReaders does not seed`
    ).toBe(true);
  }
  return { deleted, updated };
}

/** The plan line naming a reader the run may re-point. */
export const repointLine = (shown: string, logicalId: string): string | undefined =>
  shown
    .split('\n')
    .find((line) => line.startsWith(`  - (decided at run time) ${logicalId} (`));

/** The plan with every prediction switched off: what it showed before re-points were modelled. */
async function plainPlanText(journal: Journal): Promise<string> {
  const spies = [
    vi.spyOn(PlannedRepoints.prototype, 'note').mockReturnValue(new Map()),
    vi.spyOn(PlannedRepoints.prototype, 'readers').mockReturnValue([]),
    vi.spyOn(PlannedRepoints.prototype, 'reaches').mockReturnValue(undefined),
    vi.spyOn(PlannedGate.prototype, 'held').mockReturnValue(new Set()),
  ];
  try {
    return await planText(journal);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/**
 * Re-points only add to the plan: every other line is as it was, bar a pure skip of an op a move
 * reaches. A prediction feeding the plan's own verdicts hid deletes (a placeholder id read as a
 * newer reader's refusal, or as a hold keeping a created resource).
 */
export async function expectOnlyAdded(journal: Journal): Promise<void> {
  const shown = (await planText(journal)).split('\n');
  const plain = (await plainPlanText(journal)).split('\n');
  const repointed = new Set(
    shown
      .map((l) => /^ {2}- \(decided at run time\) (\S+) \([^)]*\) — (may be updated to read|if what)/.exec(l)?.[1])
      .filter((id): id is string => id !== undefined)
  );
  expect(repointed.size).toBeGreaterThan(0);
  const isRepoint = (l: string): boolean =>
    /\) — (may be updated to read what the rollback restores|if what the rollback restores)/.test(l);
  const relabeled = (l: string): boolean =>
    [...repointed].some(
      (id) =>
        new RegExp(`^ {2}- skip +${id} \\(.*(already reverted|left nothing to revert)`).test(l)
    ) && !shown.includes(l);
  // Past a newer-reader check a move may decide, the run's verdict is unknown: every row there
  // shows its worst case, so only check that no row the plain plan showed is dropped.
  // Past the first worst case the plain plan lacks (a moved check, or a row after a move), every
  // row shows its worst case.
  const cut = shown.findIndex(
    (l) => /^ {4}May be (?:REFUSED|HELD) at run time|^ {2}- \(decided at run time\)/.test(l) && !plain.includes(l) && !isRepoint(l)
  );
  const head = (cut < 0 ? shown : shown.slice(0, cut)).filter((l) => !isRepoint(l));
  const plainKept = plain.filter((l) => !relabeled(l));
  expect(head).toEqual(plainKept.slice(0, head.length));
  if (cut >= 0) {
    const rowId = (l: string): string | undefined => /^ {2}- (?:\([^)]*\) |\S+ +)(\S+) \(/.exec(l)?.[1];
    const past = shown.slice(cut);
    const tailIds = new Set(past.map(rowId));
    for (const l of plainKept.slice(head.length)) {
      const id = rowId(l);
      if (id !== undefined) expect(tailIds, `row ${id} dropped past a moved check`).toContain(id);
    }
    // A row the plain plan shows past there carries its own worst-case line in its own segment,
    // not only a re-point, nor one in another segment.
    let worst = new Set<string | undefined>();
    let rows: string[] = [];
    const flush = (): void => {
      for (const l of rows) {
        const id = rowId(l);
        if (id !== undefined) expect(worst, `row ${id} past a moved check has no worst case`).toContain(id);
      }
      worst = new Set();
      rows = [];
    };
    for (const l of past) {
      if (/^ {2}Segment \d+\/\d+/.test(l)) flush();
      else if (/^ {2}- \(decided at run time/.test(l) && !isRepoint(l)) worst.add(rowId(l));
      // A row left as-is sends nothing.
      else if (/^ {2}- /.test(l) && !/^ {2}- \((decided at run time|left as-is)/.test(l)) rows.push(l);
    }
    flush();
  }
}

/** Whether some line for `logicalId` names the delete of an id its update moves off. */
export const namedMovedOff = (shown: string, logicalId: string): boolean =>
  shown
    .split('\n')
    .some(
      (line) =>
        line.includes(`) ${logicalId} (`) || line.includes(` ${logicalId} (`)
          ? /moves off/.test(line) && line.includes(` ${logicalId} (`)
          : false
    );
