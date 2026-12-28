/**
 * #9641, the class: over every reader shape, cleanup outcome, interrupt and id take, the release
 * step only adds deletes of copies main kept, never of one a live copy still reads or a record
 * holds, none after an interrupt, and leaves no copy kept once every reader of it is gone.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  CR,
  T,
  createdWorld,
  listed,
  oneStepWorld,
  reader,
  replay,
  splitWorld,
  type World,
} from './_queued-reader-hold-harness.js';

const release = vi.hoisted(() => ({ off: false }));
vi.mock('../../../src/deployment/rollback-executor/replay-kept-release.js', async (original) => {
  const actual =
    await original<typeof import('../../../src/deployment/rollback-executor/replay-kept-release.js')>();
  return {
    ...actual,
    releaseKeptCopies: (...args: Parameters<typeof actual.releaseKeptCopies>) =>
      release.off ? Promise.resolve() : actual.releaseKeptCopies(...args),
  };
});

type Kind = 'split' | 'one-step' | 'readopt' | 'created';
/** What R's moved-off copy reads: X's copy, a created C reading X, both, or nothing. */
type Shape = 'R-X' | 'R-C-X' | 'R-CX' | 'none';
type Interrupt = 'none' | 'at-cleanup' | 'after-first-delete';
type Take = 'none' | 'R' | 'X' | 'C';

interface Case {
  kind: Kind;
  shape: Shape;
  failCleanup: boolean;
  interrupt: Interrupt;
  take: Take;
  orphaned: boolean;
}

const SSM = 'AWS::SSM::Parameter';

function build(c: Case): { world: World; r: string; rId: string; xId: string } {
  const world =
    c.kind === 'split' ? splitWorld() : c.kind === 'created' ? createdWorld() : oneStepWorld();
  if (c.kind === 'readopt') {
    world.ops[0] = { ...world.ops[0]!, oldResourceRetained: true } as CompletedOperation;
  }
  const r = c.kind === 'split' ? 'Reader' : 'R';
  const rId = c.kind === 'split' ? 'reader-old' : 'r-fwd';
  const xId = c.kind === 'created' ? 'x-c' : 'x-new-2';
  const setR = (state: ReturnType<typeof reader>): void => {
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
  if (c.take !== 'none') {
    const type = c.take === 'R' ? CR : c.take === 'X' ? T : SSM;
    const taken = c.take === 'R' ? rId : c.take === 'X' ? xId : 'c-1';
    world.state.Y = { ...reader('y-1', 'none', type, []), resourceType: type };
    world.ops.unshift({
      logicalId: 'Y',
      changeType: 'UPDATE',
      resourceType: type,
      provisionedBy: 'sdk',
      physicalId: 'y-1',
      properties: world.state.Y.properties,
      previousState: { ...reader('y-1', 'old', type, []), resourceType: type },
    } as unknown as CompletedOperation);
    world.movesTo = { Y: taken };
  }
  world.failCleanup = c.failCleanup;
  world.interruptAtCleanup = c.interrupt === 'at-cleanup';
  world.interruptAfterFirstDelete = c.interrupt === 'after-first-delete';
  world.timeline = [];
  if (c.orphaned) world.options = { orphanedReaders: new Map([[r, new Set(['X'])]]) };
  return { world, r, rId, xId };
}

const cases: Case[] = [];
for (const kind of ['split', 'one-step', 'readopt', 'created'] as const) {
  for (const shape of ['R-X', 'R-C-X', 'R-CX', 'none'] as const) {
    // A reader outside the journal moves only when it reads the re-created X.
    if (kind === 'split' && (shape === 'R-C-X' || shape === 'none')) continue;
    for (const failCleanup of [false, true]) {
      for (const interrupt of ['none', 'at-cleanup', 'after-first-delete'] as const) {
        for (const take of ['none', 'R', 'X', 'C'] as const) {
          if (take === 'C' && (shape === 'R-X' || shape === 'none')) continue;
          for (const orphaned of [false, true]) {
            cases.push({ kind, shape, failCleanup, interrupt, take, orphaned });
          }
        }
      }
    }
  }
}

describe('the release step over every reader, cleanup, interrupt and take shape (#9641)', () => {
  it('only adds deletes main kept, never under a live reader or a record, none after an interrupt', async () => {
    const tally = { released: 0, keptAsMain: 0, converged: 0, takenKept: 0, interruptKept: 0 };
    for (const c of cases) {
      const label = JSON.stringify(c);
      release.off = true;
      const main = build(c);
      await replay(main.world);
      release.off = false;
      const fix = build(c);
      const result = await replay(fix.world);
      const { r, rId, xId } = fix;
      const extra = fix.world.deleted.filter((d) => !main.world.deleted.includes(d));

      expect(fix.world.deleted.slice(0, main.world.deleted.length), label).toEqual(
        main.world.deleted
      );
      for (const d of extra) expect([`X:${xId}`, 'C:c-1'], label).toContain(d);
      const at = (d: string): number => fix.world.deleted.indexOf(d);
      const rReadsX = c.shape === 'R-X' || c.shape === 'R-CX';
      const rReadsC = c.shape === 'R-C-X' || c.shape === 'R-CX';
      const cReadsX = c.shape !== 'R-X' && c.shape !== 'none';
      if (extra.includes(`X:${xId}`)) {
        if (rReadsX) expect(at(`${r}:${rId}`), label).toBeGreaterThanOrEqual(0);
        if (cReadsX) expect(at('C:c-1'), label).toBeGreaterThanOrEqual(0);
        if (cReadsX) expect(at('C:c-1'), label).toBeLessThan(at(`X:${xId}`));
        expect(c.take, label).not.toBe('X');
        expect(c.orphaned, label).toBe(false);
      }
      if (extra.includes('C:c-1')) {
        if (rReadsC) expect(at(`${r}:${rId}`), label).toBeGreaterThanOrEqual(0);
        expect(c.take, label).not.toBe('C');
      }
      if (c.take === 'R') expect(extra, label).toEqual([]);
      if (c.interrupt !== 'none') expect(extra, label).toEqual([]);

      if (extra.length > 0) tally.released++;
      if (extra.length === 0 && main.world.deleted.length === fix.world.deleted.length) {
        tally.keptAsMain++;
      }
      if (c.take !== 'none' && extra.length === 0) tally.takenKept++;
      if (c.interrupt !== 'none' && result.interrupted) tally.interruptKept++;
      if (c.interrupt === 'at-cleanup') expect(fix.world.interruptFired, label).toBe(true);
      const clean =
        c.shape !== 'none' &&
        !c.failCleanup &&
        c.interrupt === 'none' &&
        c.take === 'none' &&
        !c.orphaned;
      if (clean) {
        tally.converged++;
        expect(listed(fix.world), label).toEqual([]);
        expect(fix.world.state.C, label).toBeUndefined();
        if (c.kind === 'created') expect(fix.world.state.X, label).toBeUndefined();
        expect(result.warnings, label).toBe(0);
        expect(result.failures, label).toBe(0);
        expect(result.skipped, label).toBe(0);
      }
    }
    expect(cases.length).toBeGreaterThanOrEqual(300);
    expect(tally.released).toBeGreaterThanOrEqual(15);
    expect(tally.keptAsMain).toBeGreaterThanOrEqual(100);
    expect(tally.converged).toBeGreaterThanOrEqual(8);
    expect(tally.takenKept).toBeGreaterThanOrEqual(30);
    expect(tally.interruptKept).toBeGreaterThanOrEqual(5);
  });
});
