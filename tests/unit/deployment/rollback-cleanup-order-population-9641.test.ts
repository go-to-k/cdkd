/**
 * #9641, the class: over every copy-deleting step, reader shape, cleanup outcome, interrupt, id
 * take, second moved-off copy and `--orphan` reader, running the moved-id cleanup ahead of the
 * steps only adds deletes of copies main kept, never a copy a live copy still reads or a record
 * holds, deletes nothing after a Ctrl-C, and leaves nothing kept once its readers are gone.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { supersededAfterRollback } from '../../../src/deployment/superseded-resources.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import {
  CR,
  createdWorld,
  listed,
  oneStepWorld,
  reader,
  replay,
  splitWorld,
  type World,
} from './_queued-reader-hold-harness.js';

const early = vi.hoisted(() => ({ off: false }));
// Main then had no pass for the copies kept for the cleanup either (#9886).
vi.mock('../../../src/deployment/rollback-executor/kept-until-cleanup.js', async (original) => {
  const actual = await original<typeof import('../../../src/deployment/rollback-executor/kept-until-cleanup.js')>();
  return {
    ...actual,
    keptUntilCleanup: (...args: Parameters<typeof actual.keptUntilCleanup>) => {
      const real = actual.keptUntilCleanup(...args);
      return { ...real, take: (...kept: Parameters<typeof real.take>) => !early.off && real.take(...kept) };
    },
  };
});
vi.mock('../../../src/deployment/rollback-executor/ready-moved-id-cleanups.js', async (original) => {
  const actual = await original<typeof import('../../../src/deployment/rollback-executor/ready-moved-id-cleanups.js')>();
  return {
    ...actual,
    readyMovedIdCleanups: (...args: Parameters<typeof actual.readyMovedIdCleanups>) =>
      early.off
        ? { beforeStep: () => Promise.resolve(), stepDone: () => undefined }
        : actual.readyMovedIdCleanups(...args),
  };
});

type Kind = 'split' | 'one-step' | 'delete-first' | 'readopt' | 'created';
/** What R's moved-off copy reads: X's copy, a created C reading X, both, or nothing. */
type Shape = 'R-X' | 'R-C-X' | 'R-CX' | 'none';
type Interrupt = 'none' | 'after-reader-revert' | 'after-first-delete';
/** A second moved-off copy S under R's id whose delete fails, or R's failing; a reader of R's id. */
type Extra = 'none' | 'same-id-r-fails' | 'same-id-s-fails' | 'outside-reader' | 'reverts-onto';

interface Case {
  kind: Kind;
  shape: Shape;
  failCleanup: boolean;
  interrupt: Interrupt;
  takeR: boolean;
  extra: Extra;
  orphaned: boolean;
}

const SSM = 'AWS::SSM::Parameter';

function build(c: Case, sameHandler = false): { world: World; r: string; rId: string; xId: string } {
  const world =
    c.kind === 'split' ? splitWorld() : c.kind === 'created' ? createdWorld() : oneStepWorld();
  if (c.kind === 'readopt') {
    world.ops[0] = { ...world.ops[0]!, oldResourceRetained: true } as CompletedOperation;
  }
  if (c.kind === 'delete-first') {
    world.ops[0] = { ...world.ops[0]!, oldDeletedBeforeCreate: true } as CompletedOperation;
  }
  const r = c.kind === 'split' ? 'Reader' : 'R';
  const rId = c.kind === 'split' ? 'reader-old' : 'r-fwd';
  const xId = c.kind === 'created' ? 'x-c' : 'x-new-2';
  const setR = (state: ResourceState): void => {
    world.state[r] = state;
    const rOp = world.ops.findIndex((op) => op.logicalId === r);
    if (rOp >= 0) {
      world.ops[rOp] = { ...world.ops[rOp]!, properties: state.properties } as CompletedOperation;
    }
  };
  if (c.shape !== 'R-X') {
    if (c.shape !== 'none') {
      world.state.C = reader('c-1', xId, SSM);
      world.ops.unshift({
        logicalId: 'C',
        changeType: 'CREATE',
        resourceType: SSM,
        provisionedBy: 'sdk',
        physicalId: 'c-1',
        properties: { Target: xId },
      } as unknown as CompletedOperation);
    }
    if (c.shape === 'R-C-X') setR(reader(rId, 'c-1', CR, ['C']));
    if (c.shape === 'R-CX') {
      setR({ ...reader(rId, xId, CR, ['X', 'C']), properties: { ...reader(rId, xId, CR).properties, Other: 'c-1' } });
    }
    if (c.shape === 'none') setR(reader(rId, 'none', CR, []));
  }
  if (c.takeR) {
    world.state.Y = reader('y-1', 'none', 'Custom::Other', []);
    world.ops.push({
      logicalId: 'Y',
      changeType: 'UPDATE',
      resourceType: 'Custom::Other',
      provisionedBy: 'sdk',
      physicalId: 'y-1',
      properties: world.state.Y.properties,
      previousState: reader('y-1', 'old', 'Custom::Other', []),
    } as unknown as CompletedOperation);
    world.movesTo = { Y: rId };
  }
  if (c.extra === 'same-id-r-fails' || c.extra === 'same-id-s-fails') {
    const s = reader(rId, xId, CR);
    if (!sameHandler) s.properties = { ...s.properties, ServiceToken: 'arn:aws:lambda:us-east-1:1:function:other' };
    world.state.S = s;
    world.ops.push({
      logicalId: 'S',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: rId,
      properties: s.properties,
      previousState: { ...reader(rId, 'none', CR, []), properties: { ...s.properties, Target: 'none' } },
    } as unknown as CompletedOperation);
    world.failDelete = [c.extra === 'same-id-r-fails' ? `${r}:${rId}` : `S:${rId}`];
  }
  if (c.extra === 'outside-reader') world.state.Out = reader('out-1', rId, SSM, [r]);
  if (c.extra === 'reverts-onto') {
    world.state.Q = reader('q-1', 'none', SSM, []);
    world.ops.unshift({
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'q-1',
      properties: { Target: 'none' },
      previousState: reader('q-1', rId, SSM, [r]),
    } as unknown as CompletedOperation);
  }
  world.failCleanup = c.failCleanup;
  world.interruptOnUpdate = c.interrupt === 'after-reader-revert' ? r : undefined;
  world.interruptAfterFirstDelete = c.interrupt === 'after-first-delete';
  if (c.orphaned) world.options = { orphanedReaders: new Map([[r, new Set(['X'])]]) };
  return { world, r, rId, xId };
}

function leaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(leaves);
}

/** The logical ids whose starting copy is still live and reads `target`. */
function liveReadersOf(start: Record<string, ResourceState>, world: World, target: string): string[] {
  return Object.entries(start)
    .filter(([id, record]) => {
      const copy = `${id}:${record.physicalId}`;
      if (world.deleted.includes(copy)) return false;
      // A record that took the id owns what lives under it.
      const takenBy = Object.entries(world.state).some(
        ([other, now]) => other !== id && now.physicalId === record.physicalId
      );
      if (takenBy) return false;
      const now = world.state[id];
      const props = now?.physicalId === record.physicalId ? now.properties : record.properties;
      return leaves(props).includes(target);
    })
    .map(([id]) => id);
}

const cases: Case[] = [];
for (const kind of ['split', 'one-step', 'delete-first', 'readopt', 'created'] as const) {
  for (const shape of ['R-X', 'R-C-X', 'R-CX', 'none'] as const) {
    // Split's reader is outside the journal: it reads nothing the failed deploy created.
    if (kind === 'split' && shape !== 'R-X') continue;
    for (const failCleanup of [false, true]) {
      for (const interrupt of ['none', 'after-reader-revert', 'after-first-delete'] as const) {
        for (const takeR of [false, true]) {
          for (const extra of ['none', 'same-id-r-fails', 'same-id-s-fails', 'outside-reader', 'reverts-onto'] as const) {
            if (extra !== 'none' && (shape !== 'R-X' || takeR)) continue;
            for (const orphaned of [false, true]) {
              cases.push({ kind, shape, failCleanup, interrupt, takeR, extra, orphaned });
            }
          }
        }
      }
    }
  }
}

describe('the moved-id cleanup ahead of the steps, over every shape (#9641)', () => {
  it.each([
    ['Old', '***'],
    ['Renamed', 'fn'],
  ])('settles a masked permission once after deleting %s', (logicalId, functionName) => {
    const state = reader('shared', 'x-new-2', 'AWS::Lambda::Permission');
    const entry = {
      logicalId: 'Old',
      supersededAt: 1,
      state: { ...state, properties: { FunctionName: '***' } },
    };
    const cleanup = segmentCleanupOptions(true, { supersededResources: [entry] });
    const deleted = {
      ...entry,
      logicalId,
      state: { ...state, properties: { FunctionName: functionName } },
    };
    expect(cleanup.onSupersededSettled(deleted)).toBe(true);
    expect(cleanup.listedCopies()).toEqual([]);
    expect(cleanup.onSupersededSettled(deleted)).toBe(false);
  });

  it.each(['Reader', 'S'])(
    'settles both state lists but keeps another handler listed under %s',
    (logicalId) => {
      const first = {
        logicalId: 'Reader',
        supersededAt: 1,
        state: reader('shared', 'x-new-2', CR),
      };
      const second = {
        logicalId,
        supersededAt: 1,
        state: { ...first.state, properties: { ServiceToken: 'other', Target: 'x-new-2' } },
      };
      const saved = supersededAfterRollback(
        { supersededResources: [first] },
        { supersededResources: [second] },
        {}
      );
      expect(saved.supersededResources).toEqual([first, second]);
      const cleanup = segmentCleanupOptions(
        true,
        { supersededResources: [first] },
        {
          supersededResources: [structuredClone(first), second],
        }
      );
      expect(cleanup.onSupersededSettled(first)).toBe(true);
      expect(cleanup.listedCopies()).toEqual([second]);
      expect(cleanup.onSupersededSettled(first)).toBe(false);
    }
  );

  it('settles another logical id when its scope proves that it names the deleted copy', () => {
    const state = reader('shared', 'x-new-2', SSM);
    const entry = { logicalId: 'Old', supersededAt: 1, state };
    const cleanup = segmentCleanupOptions(true, { supersededResources: [entry] });
    expect(cleanup.onSupersededSettled({ ...entry, logicalId: 'Renamed' })).toBe(true);
    expect(cleanup.listedCopies()).toEqual([]);
  });

  it.each([
    ['same-id-r-fails', false],
    ['same-id-s-fails', false],
    ['same-id-r-fails', true],
    ['same-id-s-fails', true],
    ['both-deleted', false],
    ['both-deleted', true],
  ] as const)(
    'keeps X until both readers delete their copies (%s, shared handler %s)',
    async (outcome, sameHandler) => {
      const { world, r, rId, xId } = build({
        kind: 'split',
        shape: 'R-X',
        failCleanup: false,
        interrupt: 'none',
        takeR: false,
        extra: outcome === 'both-deleted' ? 'same-id-r-fails' : outcome,
        orphaned: false,
      }, sameHandler);
      if (outcome === 'both-deleted') world.failDelete = [];
      await replay(world);
      if (outcome === 'both-deleted') {
        expect(world.deleted).toEqual(
          expect.arrayContaining([`${r}:${rId}`, `S:${rId}`, `X:${xId}`])
        );
        expect(listed(world)).toEqual([]);
        return;
      }
      const failed = outcome === 'same-id-r-fails' ? r : 'S';
      const succeeded = failed === r ? 'S' : r;
      expect(world.deleted).toContain(`${succeeded}:${rId}`);
      expect(world.deleted).not.toContain(`X:${xId}`);
      expect(listed(world)).toContain(`${failed}:${rId}`);
      expect(listed(world)).not.toContain(`${succeeded}:${rId}`);
      expect(listed(world)).toContain(`X:${xId}`);
    }
  );

  it('only adds deletes main kept, never under a live reader or a record, none after a Ctrl-C', async () => {
    const tally = { fixed: 0, asMain: 0, converged: 0, held: 0, interrupted: 0, extras: 0 };
    for (const c of cases) {
      const label = JSON.stringify(c);
      early.off = true;
      const main = build(c);
      await replay(main.world);
      early.off = false;
      const fix = build(c);
      const start = structuredClone(fix.world.state);
      const result = await replay(fix.world);
      const { xId } = fix;
      const added = fix.world.deleted.filter((d) => !main.world.deleted.includes(d));
      const dropped = main.world.deleted.filter((d) => !fix.world.deleted.includes(d));

      // A Ctrl-C stops main's end-of-replay cleanup; this one may have sent a moved-off delete before.
      const movedOff = Object.entries(start)
        .filter(([id, record]) => fix.world.state[id]?.physicalId !== record.physicalId)
        .map(([id, record]) => `${id}:${record.physicalId}`);
      const mayAdd = [`X:${xId}`, 'C:c-1', ...(result.interrupted ? movedOff : [])];
      for (const d of added) expect(mayAdd, label).toContain(d);
      // A reader left by --orphan keeps X at its step, where main's waiting split may delete it.
      if (!result.interrupted) {
        expect(dropped.filter((d) => !(c.orphaned && d === `X:${xId}`)), label).toEqual([]);
      }
      // A delete main sends too is main's verdict.
      for (const d of fix.world.deleted.filter((d) => !main.world.deleted.includes(d))) {
        const [id, physicalId] = [d.slice(0, d.indexOf(':')), d.slice(d.indexOf(':') + 1)];
        expect(liveReadersOf(start, fix.world, physicalId), `${label} ${d}`).toEqual([]);
        const holders = Object.entries(fix.world.state).filter(
          ([other, record]) => other !== id && record.physicalId === physicalId
        );
        expect(holders, `${label} ${d}`).toEqual([]);
      }
      if (fix.world.interruptFired === true) {
        expect(fix.world.deleted.length, label).toBe(fix.world.deletedAtInterrupt);
        tally.interrupted++;
      }
      if (c.takeR) {
        expect(fix.world.deleted, label).not.toContain(`${fix.r}:${fix.rId}`);
        tally.held++;
      }
      if (c.extra !== 'none') {
        expect(added, label).toEqual([]);
        tally.extras++;
      }
      if (c.orphaned) expect(added, label).not.toContain(`X:${xId}`);

      if (added.includes(`X:${xId}`)) tally.fixed++;
      if (added.length === 0 && dropped.length === 0) tally.asMain++;
      const clean =
        c.shape !== 'none' &&
        !c.failCleanup &&
        c.interrupt === 'none' &&
        !c.takeR &&
        c.extra === 'none' &&
        !c.orphaned;
      if (clean) {
        tally.converged++;
        expect(listed(fix.world), label).toEqual([]);
        expect(fix.world.state.C, label).toBeUndefined();
        if (c.kind === 'created') expect(fix.world.state.X, label).toBeUndefined();
        expect(result, label).toMatchObject({ warnings: 0, failures: 0, skipped: 0 });
        // Main's split waits for the cleanup already; every other kind keeps X there.
        if (c.kind !== 'split') expect(main.world.deleted, label).not.toContain(`X:${xId}`);
      }
    }
    expect(cases.length).toBeGreaterThanOrEqual(500);
    expect(tally.fixed).toBeGreaterThanOrEqual(12);
    expect(tally.asMain).toBeGreaterThanOrEqual(300);
    expect(tally.converged).toBeGreaterThanOrEqual(12);
    expect(tally.held).toBeGreaterThanOrEqual(100);
    expect(tally.interrupted).toBeGreaterThanOrEqual(100);
    expect(tally.extras).toBeGreaterThanOrEqual(100);
  });
});
