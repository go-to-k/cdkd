/**
 * go-to-k/cdkd#9838: generated nested child journals of 1-3 newer segments, against a model of what
 * AWS holds. The failed updates the oldest segment's guard holds off are the same whether the newer
 * segments are still journaled (`nestedLeftAttempts`) or were dropped onto it one by one
 * (`carrySupersededIds`), and cover every attempt AWS still holds on a copy its record names.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import { nestedLeftAttempts } from '../../../src/deployment/rollback-executor/segment-attempt-guard.js';
import { carrySupersededIds } from '../../../src/state/s3-state-backend/shared.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction/pairs.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { LeftAttempt } from '../../../src/types/rollback-journal-left-attempts.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::SQS::Queue';
const IDS = ['C0', 'C1', 'C2'];
const KEYS = ['V', 'K', 'S'] as const;
type Kind = 'none' | 'update' | 'failed' | 'nothing' | 'deleteFirst' | 'failedDeleteFirst';
interface Plan {
  kind: Kind;
  /** Which of V, K, S the write changes. */
  keys: [boolean, boolean, boolean];
}
const plan = fc.record({
  kind: fc.constantFrom<Kind>(
    'none',
    'update',
    'failed',
    'nothing',
    'deleteFirst',
    'failedDeleteFirst'
  ),
  keys: fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()),
});
const world = fc.array(fc.array(plan, { minLength: 3, maxLength: 3 }), {
  minLength: 1,
  maxLength: 3,
});

/** C2's S is a secret: the journal masks it, AWS holds its real value. */
const SECRET_ID = 'C2';
const journaled = (id: string, real: Record<string, string>): Record<string, unknown> =>
  id === SECRET_ID ? { ...real, S: SECRET_MASK } : { ...real };

function build(plans: Plan[][]) {
  const live = new Map<string, Record<string, string>>();
  const records = new Map<string, { physicalId: string; real: Record<string, string> }>();
  for (const id of IDS) {
    const real = { V: `${id}v0`, K: `${id}k0`, S: `${id}s0` };
    live.set(`${id}-0`, { ...real });
    records.set(id, { physicalId: `${id}-0`, real });
  }
  const recordOf = (id: string): ResourceState => {
    const r = records.get(id)!;
    return {
      physicalId: r.physicalId,
      resourceType: TYPE,
      properties: journaled(id, r.real),
      attributes: {},
      dependencies: [],
    };
  };
  // Each failed update with an attempt: what it wrote, by copy.
  const attempts: { id: string; copy: string; wrote: Record<string, string>; masked: boolean }[] =
    [];
  const segments: RollbackJournalSegment[] = [
    {
      timestamp: 0,
      runId: 'run-0',
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations: [],
    },
  ];
  plans.forEach((deploy, d) => {
    const v = d + 1;
    const operations: CompletedOperation[] = [];
    const failedOperations: FailedOperation[] = [];
    deploy.forEach((p, i) => {
      const id = IDS[i]!;
      const rec = records.get(id)!;
      // A deploy cannot update a copy an earlier failed replacement deleted.
      if (!live.has(rec.physicalId)) return;
      const changed = KEYS.filter((_, k) => p.keys[k]);
      // A deploy sends no update that changes nothing.
      if (changed.length === 0) return;
      const next = { ...rec.real };
      for (const key of changed) next[key] = `${id}${key}${p.kind}${v}`;
      const previousState = recordOf(id);
      const base = {
        logicalId: id,
        changeType: 'UPDATE' as const,
        resourceType: TYPE,
        previousState,
      };
      if (p.kind === 'update') {
        const now = live.get(rec.physicalId)!;
        for (const key of changed) now[key] = next[key]!;
        rec.real = next;
        operations.push({ ...base, physicalId: rec.physicalId, properties: journaled(id, next) });
      } else if (p.kind === 'failed') {
        // AWS took the attempt: the worst case cdkd cannot tell from one that applied nothing.
        const now = live.get(rec.physicalId)!;
        const wrote: Record<string, string> = {};
        for (const key of changed) wrote[key] = now[key] = next[key]!;
        attempts.push({ id, copy: rec.physicalId, wrote, masked: id === SECRET_ID });
        failedOperations.push({
          ...base,
          physicalId: rec.physicalId,
          attemptedProperties: journaled(id, next),
          reads: [],
        });
      } else if (p.kind === 'nothing') {
        failedOperations.push({ ...base, physicalId: rec.physicalId, reads: [] });
      } else if (p.kind === 'deleteFirst') {
        live.delete(rec.physicalId);
        const copy = `${id}-${v}`;
        live.set(copy, { ...next });
        records.set(id, { physicalId: copy, real: next });
        operations.push({
          ...base,
          physicalId: copy,
          properties: journaled(id, next),
          oldDeletedBeforeCreate: true,
        });
      } else if (p.kind === 'failedDeleteFirst') {
        live.delete(rec.physicalId);
        failedOperations.push({
          ...base,
          physicalId: rec.physicalId,
          attemptedProperties: journaled(id, next),
          oldDeletedBeforeCreate: true,
          replacementOrphaned: 'delete-first',
          reads: [],
        });
      }
    });
    segments.push({
      timestamp: v,
      runId: `run-${v}`,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations,
      ...(failedOperations.length > 0 && { failedOperations }),
    });
  });
  // An attempt AWS still holds a value of.
  const held = new Set(
    attempts
      .filter((a) =>
        Object.entries(a.wrote).some(([key, value]) => live.get(a.copy)?.[key] === value)
      )
      .map((a) => a.id)
  );
  // Ids whose attempt the journal masks a key of: the one residual.
  const masked = new Set(attempts.filter((a) => a.masked).map((a) => a.id));
  const named = new Map([...records].map(([id, r]) => [id, r.physicalId]));
  return { segments, held, masked, named };
}

/** The copies `entries` name, with their keys: what a guard reads. */
const shown = (entries: readonly LeftAttempt[] | undefined): string[] =>
  (entries ?? []).map((e) => `${e.logicalId}@${e.physicalId}:${JSON.stringify(e.keys)}`).sort();

function counted(plans: Plan[][]) {
  const { segments, held, named } = build(plans);
  const oldest = segments[0]!;
  const journaledNow = nestedLeftAttempts(segments, oldest, new Map());
  const dropped = structuredClone(segments);
  for (let s = dropped.length - 1; s > 0; s--) carrySupersededIds(dropped[s]!, dropped[s - 1]);
  // Those whose copy the record still names: the rest a guard drops without a read.
  const alive = journaledNow.filter((e) => named.get(e.logicalId) === e.physicalId);
  return { journaledNow, carried: dropped[0]!.leftAttempts, alive, held };
}

describe('nested child journals: the failed updates the oldest segment guards against', () => {
  it('match, journaled or dropped, and cover every attempt AWS holds', () => {
    fc.assert(
      fc.property(world, (plans) => {
        const { journaledNow, carried, alive, held } = counted(plans);
        expect(shown(carried)).toEqual(shown(journaledNow));
        for (const id of held) expect(alive.map((e) => e.logicalId)).toContain(id);
      }),
      {
        numRuns: Number(process.env['CDKD_NESTED_RUNS'] ?? 2000),
        ...(process.env['CDKD_NESTED_SEED'] !== undefined && {
          seed: Number(process.env['CDKD_NESTED_SEED']),
        }),
      }
    );
  });

  // A dropped child segment keeping a failed delete-first replacement names no attempt.
  it('a failed delete-first replacement names no attempt', () => {
    const none: Plan = { kind: 'none', keys: [false, false, false] };
    const { journaledNow, carried } = counted([
      [{ kind: 'update', keys: [true, false, false] }, none, none],
      [
        none,
        { kind: 'failedDeleteFirst', keys: [true, false, false] },
        { kind: 'update', keys: [true, false, false] },
      ],
    ]);
    expect(journaledNow).toEqual([]);
    expect(carried).toBeUndefined();
  });

  // A failed update a newer in-place update overwrote stays: a read of AWS retires it.
  it('keeps a failed update a newer in-place update overwrote, with the keys it sent', () => {
    const none: Plan = { kind: 'none', keys: [false, false, false] };
    const { journaledNow, carried, held } = counted([
      [{ kind: 'failed', keys: [true, false, false] }, none, none],
      [{ kind: 'update', keys: [true, false, false] }, none, none],
    ]);
    expect(held.size).toBe(0);
    expect(shown(journaledNow)).toEqual(['C0@C0-0:["V"]']);
    expect(shown(carried)).toEqual(shown(journaledNow));
  });
});
