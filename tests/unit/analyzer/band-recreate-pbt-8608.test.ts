/**
 * go-to-k/cdkd#8608, the property twin of `specs/tla/band-recreate`'s
 * `NoRegrownDetector` (CdkdBandRecreate.tla:83): whatever mix of anomaly
 * detectors, band alarms, static alarms and recorded dependencies a stack
 * holds, no delete graph deletes a detector while a band alarm deleted in the
 * same pass still exists.
 *
 * The fake CloudWatch carries the measured trait: a detector deleted while a
 * band alarm is live comes back. Each graph is walked as the executor
 * schedules it — `cdkd destroy` / `cdkd state destroy` level by level
 * (`buildDeleteGraph`), a deploy's removals and the cleanup of replaced old
 * copies in any order their wait sets allow (`buildDeletionDependencies`,
 * `cleanupDeleteOrder`), a rollback's CREATE deletes one at a time
 * (`sortRollbackCreates`); a resource deleted in the same level as a band alarm
 * counts as concurrent, so it regrows too.
 *
 * CDKD_PBT_SEED explores another seed and CDKD_PBT_RUNS sets the run count.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import type { DeleteOrderingResource } from '../../../src/analyzer/implicit-delete-deps.js';
import { buildDeleteGraph } from '../../../src/cli/commands/destroy-runner/under-lock-steps.js';
import { buildDeletionDependencies } from '../../../src/deployment/deploy-engine/dependencies.js';
import { cleanupDeleteOrder } from '../../../src/deployment/deploy-engine/replacement/cleanup-order.js';
import { sortRollbackCreates } from '../../../src/deployment/rollback-executor/plan.js';
import type { StackState } from '../../../src/types/state.js';

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

const seed = process.env['CDKD_PBT_SEED'] ? Number(process.env['CDKD_PBT_SEED']) : undefined;
const numRuns = process.env['CDKD_PBT_RUNS'] ? Number(process.env['CDKD_PBT_RUNS']) : 200;

type Kind = 'detector' | 'band' | 'bandObserved' | 'static' | 'queue';

const KIND_RECORD: Record<Kind, DeleteOrderingResource> = {
  detector: { resourceType: 'AWS::CloudWatch::AnomalyDetector' },
  band: {
    resourceType: 'AWS::CloudWatch::Alarm',
    properties: {
      ThresholdMetricId: 'ad1',
      Metrics: [{ Id: 'ad1', Expression: 'ANOMALY_DETECTION_BAND(m1, 2)' }],
    },
  },
  bandObserved: {
    resourceType: 'AWS::CloudWatch::Alarm',
    properties: {},
    observedProperties: { Metrics: [{ Id: 'ad1', Expression: 'ANOMALY_DETECTION_BAND(m1)' }] },
  },
  static: { resourceType: 'AWS::CloudWatch::Alarm', properties: { Threshold: 1 } },
  queue: { resourceType: 'AWS::SQS::Queue' },
};

const isBand = (k: Kind): boolean => k === 'band' || k === 'bandObserved';

/** A stack: kinds, and per resource the earlier indexes it depends on. */
const stackArb = fc
  .array(fc.constantFrom<Kind>('detector', 'band', 'bandObserved', 'static', 'queue'), {
    minLength: 1,
    maxLength: 7,
  })
  .chain((kinds) =>
    fc.tuple(
      fc.constant(kinds),
      fc.tuple(
        ...kinds.map((_, i) =>
          i === 0 ? fc.constant<number[]>([]) : fc.subarray([...Array(i).keys()], { maxLength: Math.min(i, 2) })
        )
      )
    )
  );

function recordsOf(kinds: Kind[], deps: number[][]): Record<string, DeleteOrderingResource> {
  const out: Record<string, DeleteOrderingResource> = {};
  kinds.forEach((kind, i) => {
    // A detector or queue names only the metric's source (a queue); an alarm
    // can name anything. A detector reaching a band alarm through recorded
    // dependencies is not a shape a template produces, and the recorded
    // order would win there by design (go-to-k/cdkd#7888).
    const allowed = deps[i]!.filter(
      (d) => kind === 'band' || kind === 'bandObserved' || kind === 'static' || kinds[d] === 'queue'
    );
    out[`R${i}`] = { ...KIND_RECORD[kind], dependencies: allowed.map((d) => `R${d}`) };
  });
  return out;
}

function stateOf(records: Record<string, DeleteOrderingResource>): StackState {
  return {
    version: 18,
    stackName: 'S',
    region: 'us-east-1',
    resources: Object.fromEntries(
      Object.entries(records).map(([id, r]) => [
        id,
        {
          physicalId: `${id}-physical`,
          resourceType: r.resourceType,
          properties: r.properties ?? {},
          ...(r.observedProperties !== undefined && { observedProperties: r.observedProperties }),
          dependencies: [...(r.dependencies ?? [])],
        },
      ])
    ),
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
}

/** Fake CloudWatch: deleting a detector in a step where a band alarm is still live regrows it. */
function regrowsByLevels(kinds: Kind[], levels: string[][]): boolean {
  const live = new Set(kinds.map((_, i) => `R${i}`));
  for (const level of levels) {
    const bandLive = [...live].some((id) => isBand(kinds[Number(id.slice(1))]!));
    for (const id of level) {
      if (kinds[Number(id.slice(1))] === 'detector' && bandLive) return true;
    }
    for (const id of level) live.delete(id);
  }
  return false;
}

/** The same walk over wait sets (id -> ids deleted before it), one ready batch at a time. */
function levelsOfWaits(waits: ReadonlyMap<string, ReadonlySet<string>>, ids: string[]): string[][] {
  const done = new Set<string>();
  const levels: string[][] = [];
  while (done.size < ids.length) {
    const ready = ids.filter((id) => !done.has(id) && [...(waits.get(id) ?? [])].every((w) => done.has(w)));
    expect(ready.length, 'a wait cycle').toBeGreaterThan(0);
    levels.push(ready);
    for (const id of ready) done.add(id);
  }
  return levels;
}

describe('no delete graph regrows an anomaly detector (go-to-k/cdkd#8608)', () => {
  it('destroy, deploy removals and the cleanup of old copies', () => {
    fc.assert(
      fc.property(stackArb, ([kinds, deps]) => {
        const records = recordsOf(kinds, deps);
        const state = stateOf(records);
        const ids = Object.keys(records);

        // destroy / state destroy: levels run in reverse creation order.
        const { executionLevels } = buildDeleteGraph(state, logger as never);
        expect(regrowsByLevels(kinds, [...executionLevels].reverse())).toBe(false);

        // Deploy removals: removal id -> the removals deleted before it.
        const removal = buildDeletionDependencies(new Set(ids), state, logger);
        expect(regrowsByLevels(kinds, levelsOfWaits(removal, ids))).toBe(false);

        // Cleanup of replaced old copies (no removal order between them).
        const nodes = ids.map((id) => ({
          id,
          kind: 'deferred' as const,
          logicalId: id,
          resourceType: records[id]!.resourceType,
          dependencies: records[id]!.dependencies ?? [],
          physicalId: `${id}-old`,
          properties: {
            ...(records[id]!.properties ?? {}),
            ...(records[id]!.observedProperties ?? {}),
          },
        }));
        expect(regrowsByLevels(kinds, levelsOfWaits(cleanupDeleteOrder(nodes), ids))).toBe(false);

        // A rollback deleting them all as the failed deploy's creates, run one
        // at a time in the order it returns, for either completion order.
        for (const completed of [ids, [...ids].reverse()]) {
          const ops = completed.map((logicalId) => ({
            logicalId,
            changeType: 'CREATE' as const,
            resourceType: records[logicalId]!.resourceType,
          }));
          const order = sortRollbackCreates(ops, state.resources).map((op) => [op.logicalId]);
          expect(regrowsByLevels(kinds, order)).toBe(false);
        }
      }),
      { numRuns, ...(seed !== undefined && { seed }) }
    );
  });
});
