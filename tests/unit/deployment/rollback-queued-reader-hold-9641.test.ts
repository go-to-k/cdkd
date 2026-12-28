/**
 * #9641: a reversal's new copy is held only by readers this replay's moved-id cleanup removes, so
 * it is deleted once that cleanup ran, and kept when the cleanup did not run.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState, SupersededResourceRecord } from '../../../src/types/state.js';
import { namesSameResource } from '../../../src/deployment/superseded-resources.js';

const T = 'AWS::SNS::Topic';
const CR = 'Custom::Reader';
const topic = (physicalId: string, tag: string): ResourceState => ({
  physicalId,
  resourceType: T,
  properties: { Tag: tag },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});
const reader = (
  physicalId: string,
  reads: string,
  resourceType: string,
  dependencies: string[] = ['X']
): ResourceState => ({
  physicalId,
  resourceType,
  properties: {
    ...(resourceType === CR && { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:h' }),
    Target: reads,
  },
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});
const xOp = (): CompletedOperation =>
  ({
    logicalId: 'X',
    changeType: 'UPDATE',
    resourceType: T,
    provisionedBy: 'sdk',
    physicalId: 'x-new-2',
    properties: { Tag: 'new' },
    previousState: topic('x-old-1', 'old'),
    wasReplaced: true,
  }) as unknown as CompletedOperation;

interface World {
  state: Record<string, ResourceState>;
  ops: CompletedOperation[];
  rows: SupersededResourceRecord[];
  deleted: string[];
  warns: string[];
  failCleanup?: boolean;
  /** Ctrl-C lands after the last step, as the moved-id cleanup is about to run. */
  interruptAtCleanup?: boolean;
  interruptFired?: boolean;
  /** Deletes and warnings in the order they happened. */
  timeline?: string[];
  failUpdate?: string[];
  /** By logical id, the physical id a custom resource's update answers. */
  movesTo?: Record<string, string>;
  options?: Record<string, unknown>;
}

async function replay(world: World): Promise<{ interrupted: boolean }> {
  const provider = {
    create: vi.fn(async (logicalId: string) => ({
      physicalId: logicalId === 'X' ? 'x-fresh-3' : `${logicalId}-created`,
      attributes: {},
    })),
    update: vi.fn(async (logicalId: string, physicalId: string, resourceType: string) => {
      if (world.failUpdate?.includes(logicalId) === true) throw new Error('ValidationException');
      if (resourceType !== CR) return { physicalId, wasReplaced: false, attributes: {} };
      return {
        physicalId: world.movesTo?.[logicalId] ?? `${logicalId}-moved`,
        wasReplaced: true,
        attributes: {},
        oldPhysicalIdLeftForCleanup: true,
      };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      if (world.failCleanup === true && logicalId !== 'X') throw new Error('AccessDenied');
      world.deleted.push(`${logicalId}:${physicalId}`);
      world.timeline?.push(`deleted ${logicalId}:${physicalId}`);
    }),
    getAttribute: vi.fn(),
  };
  const ctx = {
    region: 'us-east-1',
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: (m: unknown) => {
        world.warns.push(String(m));
        world.timeline?.push(`warn ${String(m)}`);
      },
      error: vi.fn(),
    },
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    supersededResources: [],
  } as unknown as RollbackExecutorContext;
  const { rows } = world;
  return replayRollback(world.ops, world.state, 'S', ctx, {
    ...world.options,
    revisionMoves: new Map(),
    isInterrupted: () => {
      if (world.interruptAtCleanup !== true) return false;
      if (new Error().stack?.includes('runCleanups') !== true) return false;
      world.interruptFired = true;
      return true;
    },
    listedCopies: () => rows,
    onSuperseded: (e: SupersededResourceRecord) => {
      const others = rows.filter((r) => !namesSameResource(r.state, e.state));
      rows.splice(0, rows.length, ...others, e);
    },
    onSupersededSettled: (e: SupersededResourceRecord) => {
      const kept = rows.filter((r) => !namesSameResource(r.state, e.state));
      const settled = kept.length < rows.length;
      rows.splice(0, rows.length, ...kept);
      return settled;
    },
  } as never);
}

/** X's re-create splits from its new copy's delete: Dest reads X's new copy and is journaled. */
function splitWorld(): World {
  return {
    state: {
      X: topic('x-new-2', 'new'),
      Reader: reader('reader-old', 'x-new-2', CR),
      Dest: reader('dest-1', 'x-new-2', 'AWS::SSM::Parameter'),
    },
    ops: [
      xOp(),
      {
        logicalId: 'Dest',
        changeType: 'UPDATE',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        physicalId: 'dest-1',
        properties: { Target: 'x-new-2' },
        previousState: reader('dest-1', 'x-old-1', 'AWS::SSM::Parameter'),
      } as unknown as CompletedOperation,
    ],
    rows: [],
    deleted: [],
    warns: [],
  };
}

/** X reverses in one step: R's revert ran first and queued the copy it moved off, which reads X. */
function oneStepWorld(): World {
  return {
    state: { X: topic('x-new-2', 'new'), R: reader('r-fwd', 'x-new-2', CR) },
    ops: [
      xOp(),
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: CR,
        provisionedBy: 'sdk',
        physicalId: 'r-fwd',
        properties: reader('r-fwd', 'x-new-2', CR).properties,
        previousState: reader('r-fwd', 'none', CR, []),
      } as unknown as CompletedOperation,
    ],
    rows: [],
    deleted: [],
    warns: [],
  };
}

/** A created X: R's revert ran first and queued the copy it moved off, which reads X. */
function createdWorld(): World {
  return {
    state: { X: topic('x-c', 'new'), R: reader('r-fwd', 'x-c', CR) },
    ops: [
      {
        logicalId: 'X',
        changeType: 'CREATE',
        resourceType: T,
        provisionedBy: 'sdk',
        physicalId: 'x-c',
        properties: { Tag: 'new' },
      } as unknown as CompletedOperation,
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: CR,
        provisionedBy: 'sdk',
        physicalId: 'r-fwd',
        properties: reader('r-fwd', 'x-c', CR).properties,
        previousState: reader('r-fwd', 'none', CR, []),
      } as unknown as CompletedOperation,
    ],
    rows: [],
    deleted: [],
    warns: [],
  };
}

/** As oneStepWorld, plus a created C that reads X: C's delete waits too, and goes before X's. */
function cascadeWorld(): World {
  const world = oneStepWorld();
  world.state.C = reader('c-1', 'x-new-2', 'AWS::SSM::Parameter');
  world.state.R = { ...world.state.R!, dependencies: ['X', 'C'], properties: { ...world.state.R!.properties, Other: 'c-1' } };
  world.ops.unshift({
    logicalId: 'C',
    changeType: 'CREATE',
    resourceType: 'AWS::SSM::Parameter',
    provisionedBy: 'sdk',
    physicalId: 'c-1',
    properties: { Target: 'x-new-2' },
  } as unknown as CompletedOperation);
  world.ops[2] = { ...world.ops[2]!, properties: world.state.R.properties } as CompletedOperation;
  return world;
}

const listed = (world: World): string[] =>
  world.rows.map((r) => `${r.logicalId}:${r.state.physicalId}`).sort();

describe('a new copy held only by queued moved-id copies (#9641)', () => {
  it('split reversal: the new copy is deleted after the reader copy it held for', async () => {
    const world = splitWorld();
    await replay(world);
    expect(world.deleted).toEqual(['Reader:reader-old', 'X:x-new-2']);
    expect(listed(world)).toEqual([]);
    expect(world.warns.filter((w) => /was not deleted/.test(w))).toEqual([]);
  });

  it('one-step reversal: the new copy is deleted after the reader copy it held for', async () => {
    const world = oneStepWorld();
    await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'X:x-new-2']);
    expect(listed(world)).toEqual([]);
    expect(world.warns.filter((w) => /was not deleted/.test(w))).toEqual([]);
  });

  it('created resource: deleted after the reader copy it was kept for', async () => {
    const world = createdWorld();
    await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'X:x-c']);
    expect(world.state.X).toBeUndefined();
    expect(world.warns.filter((w) => /keeping created/.test(w))).toEqual([]);
  });

  it('created resource: a cleanup that fails keeps it in state', async () => {
    const world: World = { ...createdWorld(), failCleanup: true };
    await replay(world);
    expect(world.deleted).toEqual([]);
    expect(world.state.X?.physicalId).toBe('x-c');
    expect(world.warns.some((w) => /keeping created X \(x-c\)/.test(w))).toBe(true);
  });

  it('a copy waiting on the cleanup holds what it reads only until its own decision', async () => {
    const world = cascadeWorld();
    await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'C:c-1', 'X:x-new-2']);
    expect(listed(world)).toEqual([]);
  });

  it.each([
    ['split', splitWorld, 'Reader:reader-old'],
    ['one-step', oneStepWorld, 'R:r-fwd'],
  ])('%s: a cleanup that fails keeps the new copy listed', async (_, make, readerRow) => {
    const world = { ...make(), failCleanup: true };
    await replay(world);
    expect(world.deleted).toEqual([]);
    expect(listed(world)).toEqual([readerRow, 'X:x-new-2'].sort());
    expect(world.warns.some((w) => /x-new-2\) was not deleted/.test(w))).toBe(true);
  });

  it.each([
    ['split', splitWorld, 'Reader:reader-old'],
    ['one-step', oneStepWorld, 'R:r-fwd'],
  ])(
    '%s: interrupted as the cleanup starts, both copies stay listed and a re-run deletes none',
    async (_, make, readerRow) => {
      const world: World = { ...make(), interruptAtCleanup: true };
      await replay(world);
      expect(world.interruptFired).toBe(true);
      expect(world.deleted).toEqual([]);
      expect(listed(world)).toEqual([readerRow, 'X:x-new-2'].sort());
      expect(
        world.warns.some((w) => /x-new-2\) was not deleted: the rollback was interrupted/.test(w))
      ).toBe(true);

      const rerun: World = { ...world, deleted: [], interruptAtCleanup: false };
      await replay(rerun);
      expect(rerun.deleted).toEqual([]);
      expect(listed(rerun)).toEqual([readerRow, 'X:x-new-2'].sort());
    }
  );

  it('created resource: interrupted as the cleanup starts, it stays in state and the run reports the interrupt', async () => {
    const world: World = { ...createdWorld(), interruptAtCleanup: true };
    const result = await replay(world);
    expect(world.interruptFired).toBe(true);
    expect(result.interrupted).toBe(true);
    expect(world.deleted).toEqual([]);
    expect(world.state.X?.physicalId).toBe('x-c');
    expect(listed(world)).toEqual(['R:r-fwd']);
  });

  const order = (world: World, keepNeedle: RegExp, deleted: string): [number, number] => [
    world.timeline!.findIndex((e) => e.startsWith('warn ') && keepNeedle.test(e)),
    world.timeline!.indexOf(`deleted ${deleted}`),
  ];

  it('a reader whose revert failed decides the hold at its step, before the cleanup', async () => {
    const world: World = { ...splitWorld(), failUpdate: ['Dest'], timeline: [] };
    await replay(world);
    expect(world.deleted).not.toContain('X:x-new-2');
    expect(listed(world)).toContain('X:x-new-2');
    const [kept, cleaned] = order(world, /x-new-2\) was not deleted/, 'Reader:reader-old');
    expect(cleaned).toBeGreaterThanOrEqual(0);
    expect(kept).toBeGreaterThanOrEqual(0);
    expect(kept).toBeLessThan(cleaned);
  });

  it('a queued reader that also holds the copy another way decides the hold at its step', async () => {
    const world: World = {
      ...oneStepWorld(),
      timeline: [],
      options: { orphanedReaders: new Map([['R', new Set(['X'])]]) },
    };
    await replay(world);
    expect(world.deleted).not.toContain('X:x-new-2');
    expect(listed(world)).toContain('X:x-new-2');
    const [kept, cleaned] = order(world, /x-new-2\) was not deleted: R, left/, 'R:r-fwd');
    expect(cleaned).toBeGreaterThanOrEqual(0);
    expect(kept).toBeGreaterThanOrEqual(0);
    expect(kept).toBeLessThan(cleaned);
  });

  it('a new copy waiting on the cleanup holds the new copy it reads only until its own decision', async () => {
    const world = oneStepWorld();
    world.state.X = { ...world.state.X!, dependencies: ['Y'], properties: { Tag: 'new', Peer: 'y-new-2' } };
    world.ops[0] = { ...world.ops[0]!, properties: world.state.X.properties } as CompletedOperation;
    world.state.Y = topic('y-new-2', 'new');
    world.ops.push({
      ...xOp(),
      logicalId: 'Y',
      physicalId: 'y-new-2',
      previousState: topic('y-old-1', 'old'),
    } as unknown as CompletedOperation);
    await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'X:x-new-2', 'Y:y-new-2']);
    expect(listed(world)).toEqual([]);
  });

  /** R reads only a created C, which reads X's new copy: C's delete waits on R's cleanup. */
  function chainWorld(): World {
    const world = cascadeWorld();
    world.state.R = reader('r-fwd', 'c-1', CR, ['C']);
    world.ops[2] = { ...world.ops[2]!, properties: world.state.R.properties } as CompletedOperation;
    return world;
  }

  it('R -> C -> X: the new copy is deleted only after the created resource reading it', async () => {
    const world = chainWorld();
    await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'C:c-1', 'X:x-new-2']);
  });

  it('R -> C -> X: a cleanup that fails keeps the created resource and the new copy it reads', async () => {
    const world: World = { ...chainWorld(), failCleanup: true };
    await replay(world);
    expect(world.deleted).toEqual([]);
    expect(world.state.C?.physicalId).toBe('c-1');
    expect(listed(world)).toContain('X:x-new-2');
  });

  it('a queued copy whose id a record holds reads through that record, as on main', async () => {
    const world = oneStepWorld();
    world.state.Other = reader('r-fwd', 'none', 'Custom::Other', []);
    await replay(world);
    expect(world.warns.some((w) => /Other records the same physical id/.test(w))).toBe(true);
    expect(world.deleted).toEqual(['X:x-new-2']);
  });

  it.each([
    ['delete-first', { oldDeletedBeforeCreate: true }],
    ['create-first', {}],
  ])('R -> C -> X, %s: the new copy outlives the created resource that reads it', async (_, extra) => {
    for (const failCleanup of [false, true]) {
      const world: World = { ...chainWorld(), failCleanup, timeline: [] };
      world.ops[1] = { ...world.ops[1]!, ...extra } as CompletedOperation;
      await replay(world);
      const at = (e: string) => world.timeline!.indexOf(`deleted ${e}`);
      if (at('X:x-new-2') >= 0) expect(at('C:c-1')).toBeGreaterThanOrEqual(0);
      if (at('X:x-new-2') >= 0) expect(at('C:c-1')).toBeLessThan(at('X:x-new-2'));
    }
  });

  it('the deferred delete leaves a physical id a record took after the hold', async () => {
    const world = oneStepWorld();
    world.state.Y = reader('y-1', 'none', CR, []);
    world.ops.unshift({
      logicalId: 'Y',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'y-1',
      properties: world.state.Y.properties,
      previousState: reader('y-1', 'x-old-1', CR),
    } as unknown as CompletedOperation);
    world.movesTo = { Y: 'x-new-2' };
    await replay(world);
    expect(world.state.Y?.physicalId).toBe('x-new-2');
    expect(world.deleted).toEqual(['R:r-fwd', 'Y:y-1']);
    expect(world.warns.some((w) => /a record of this stack now holds its physical id/.test(w))).toBe(true);
  });
});
