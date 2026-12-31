/**
 * #9641: a copy read only by a copy this replay's moved-id cleanup deletes is deleted at its own
 * step, because that cleanup now runs first, once nothing left to replay can read the moved-off id.
 */
import { describe, it, expect } from 'vite-plus/test';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  CR, topic, reader, xOp, type World, replay, splitWorld, oneStepWorld, createdWorld, cascadeWorld, listed, chainWorld,
} from './_queued-reader-hold-harness.js';

/** As oneStepWorld, with the old copy kept by the deploy: the reversal re-adopts it. */
const readoptWorld = (): World => {
  const world = oneStepWorld();
  world.ops[0] = { ...world.ops[0]!, oldResourceRetained: true } as CompletedOperation;
  return world;
};

/** A second custom resource S, journaled like R, that reads X and moves off `sPhysical`. */
const withS = (world: World, sPhysical: string, extra: Partial<ReturnType<typeof reader>> = {}): void => {
  const s = {
    ...reader(sPhysical, 'x-new-2', CR),
    properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:other', Target: 'x-new-2' },
    ...extra,
  };
  world.state.S = s;
  world.ops.push({
    logicalId: 'S',
    changeType: 'UPDATE',
    resourceType: CR,
    provisionedBy: 'sdk',
    physicalId: sPhysical,
    properties: s.properties,
    previousState: { ...reader(sPhysical, 'none', CR, []), properties: { ...s.properties, Target: 'none' } },
  } as unknown as CompletedOperation);
};

describe('a copy read by a copy the moved-id cleanup deletes (#9641)', () => {
  it.each([
    ['split reversal', splitWorld, ['Reader:reader-old', 'X:x-new-2']],
    ['one-step reversal', oneStepWorld, ['R:r-fwd', 'X:x-new-2']],
    ['re-adopt', readoptWorld, ['R:r-fwd', 'X:x-new-2']],
    ['created resource', createdWorld, ['R:r-fwd', 'X:x-c']],
  ])('%s: the reader goes first, then the copy, with exit 0', async (_, make, gone) => {
    const world: World = { ...make(), timeline: [] };
    const result = await replay(world);
    expect(world.deleted).toEqual(gone);
    expect(listed(world)).toEqual([]);
    expect(world.state.X?.physicalId).not.toBe(gone[1]!.slice(2));
    expect(world.warns.filter((w) => /not deleted|still (uses|reads|read)|kept/.test(w))).toEqual([]);
    expect(result).toMatchObject({ warnings: 0, failures: 0, skipped: 0, interrupted: false });
  });

  it.each([
    ['split', splitWorld, 'Reader:reader-old'],
    ['one-step', oneStepWorld, 'R:r-fwd'],
    ['re-adopt', readoptWorld, 'R:r-fwd'],
  ])('%s: a cleanup that fails keeps the new copy listed, as main does', async (_, make, row) => {
    const world = { ...make(), failCleanup: true };
    const result = await replay(world);
    expect(world.deleted).toEqual([]);
    expect(listed(world)).toEqual([row, 'X:x-new-2'].sort());
    expect(result.warnings).toBeGreaterThan(0);
  });

  it('created resource: a cleanup that fails keeps it in state, as main does', async () => {
    const world: World = { ...createdWorld(), failCleanup: true };
    await replay(world);
    expect(world.deleted).toEqual([]);
    expect(world.state.X?.physicalId).toBe('x-c');
    expect(world.warns.some((w) => /keeping created X \(x-c\)/.test(w))).toBe(true);
  });

  it.each([
    ['split', splitWorld, 'Reader'],
    ['one-step', oneStepWorld, 'R'],
    ['re-adopt', readoptWorld, 'R'],
    ['created', createdWorld, 'R'],
  ])('%s: a Ctrl-C after the reader reverted deletes nothing more', async (_, make, r) => {
    const world: World = { ...make(), interruptOnUpdate: r };
    const result = await replay(world);
    expect(world.interruptFired).toBe(true);
    expect(world.deleted).toEqual([]);
    expect(result.interrupted).toBe(true);
  });

  it.each([
    ['split', splitWorld],
    ['one-step', oneStepWorld],
    ['re-adopt', readoptWorld],
    ['created', createdWorld],
  ])("%s: a Ctrl-C during the reader's cleanup stops before the copy it read", async (_, make) => {
    const world: World = { ...make(), interruptAfterFirstDelete: true };
    const result = await replay(world);
    expect(world.deleted).toHaveLength(1);
    expect(world.deleted.some((d) => d.startsWith('X:'))).toBe(false);
    expect(result.interrupted).toBe(true);
  });

  it('R -> {C, X}: R, then the created C, then the new copy', async () => {
    const world = cascadeWorld();
    const result = await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'C:c-1', 'X:x-new-2']);
    expect(listed(world)).toEqual([]);
    expect(world.state.C).toBeUndefined();
    expect(result.warnings).toBe(0);
  });

  it.each([
    ['create-first', {}],
    ['delete-first', { oldDeletedBeforeCreate: true }],
  ])('R -> C -> X, %s: R, then C, then the new copy, with nothing skipped', async (_, extra) => {
    const world = chainWorld();
    world.ops[1] = { ...world.ops[1]!, ...extra } as CompletedOperation;
    const result = await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'C:c-1', 'X:x-new-2']);
    expect(result).toMatchObject({ warnings: 0, failures: 0, skipped: 0 });
  });

  it.each([
    ['one-step', oneStepWorld, 'x-new-2'],
    ['re-adopt', readoptWorld, 'x-new-2'],
    ['created', createdWorld, 'x-c'],
  ])('%s: a created resource reading the moved-off id goes first, then it, then the copy', async (_, make, xId) => {
    const world = make();
    const ssm = 'AWS::SSM::Parameter';
    world.state.D = reader('d-1', 'r-fwd', ssm, ['R']);
    world.ops.push({
      logicalId: 'D',
      changeType: 'CREATE',
      resourceType: ssm,
      provisionedBy: 'sdk',
      physicalId: 'd-1',
      properties: { Target: 'r-fwd' },
    } as unknown as CompletedOperation);
    const result = await replay(world);
    expect(world.deleted).toEqual(['D:d-1', 'R:r-fwd', `X:${xId}`]);
    expect(result).toMatchObject({ warnings: 0, failures: 0, skipped: 0 });
  });

  it('R -> C -> X: a cleanup that fails keeps the created resource and the new copy it reads', async () => {
    const world: World = { ...chainWorld(), failCleanup: true };
    await replay(world);
    expect(world.deleted).toEqual([]);
    expect(world.state.C?.physicalId).toBe('c-1');
    expect(listed(world)).toContain('X:x-new-2');
  });

  it('a reader whose revert failed keeps the copy', async () => {
    const world: World = { ...splitWorld(), failUpdate: ['Dest'] };
    await replay(world);
    expect(world.deleted).toEqual(['Reader:reader-old']);
    expect(listed(world)).toContain('X:x-new-2');
  });

  it('a queued reader that also holds the copy another way keeps it', async () => {
    const world: World = {
      ...oneStepWorld(),
      options: { orphanedReaders: new Map([['R', new Set(['X'])]]) },
    };
    await replay(world);
    expect(world.deleted).not.toContain('X:x-new-2');
    expect(listed(world)).toContain('X:x-new-2');
  });

  it('a new copy that reads another new copy goes first', async () => {
    const world = oneStepWorld();
    world.state.X = {
      ...world.state.X!,
      dependencies: ['Y'],
      properties: { Tag: 'new', Peer: 'y-new-2' },
    };
    world.ops[0] = { ...world.ops[0]!, properties: world.state.X.properties } as CompletedOperation;
    world.state.Y = topic('y-new-2', 'new');
    world.ops.push({
      ...xOp(),
      logicalId: 'Y',
      physicalId: 'y-new-2',
      previousState: topic('y-old-1', 'old'),
    } as unknown as CompletedOperation);
    const result = await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'X:x-new-2', 'Y:y-new-2']);
    expect(listed(world)).toEqual([]);
    expect(result.warnings).toBe(0);
  });

  it('a moved-off id a record holds from the start is settled unsent at the end', async () => {
    const world: World = { ...oneStepWorld(), timeline: [] };
    world.state.Other = reader('r-fwd', 'none', 'Custom::Other', []);
    await replay(world);
    expect(world.warns.some((w) => /Other records the same physical id/.test(w))).toBe(true);
    // R's queued copy reads X at X's step, so the gate keeps X, as main does.
    expect(world.deleted).toEqual([]);
  });

  it('X read by R and by a copy left live untracked is kept, as main keeps it', async () => {
    const world = oneStepWorld();
    const other = 'arn:aws:lambda:us-east-1:1:function:other';
    world.state.S = {
      ...reader('s-fwd', 'x-new-2', CR),
      properties: { ServiceToken: other, Target: 'x-new-2' },
      noEchoLeaves: [['Secret']],
    } as ReturnType<typeof reader>;
    world.ops.unshift({
      logicalId: 'S',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 's-fwd',
      properties: world.state.S.properties,
      previousState: { ...reader('s-fwd', 'none', CR, []), properties: { ServiceToken: other, Target: 'none' } },
    } as unknown as CompletedOperation);
    world.failDelete = ['S:s-fwd'];
    await replay(world);
    expect(world.deleted).toContain('R:r-fwd');
    expect(world.deleted).not.toContain('X:x-new-2');
  });

  // A listed row a record holds reads as no reader, at X's step as on main: only R's id stays.
  it("a record that takes the reader's id before its cleanup keeps that id, as main does", async () => {
    const world = oneStepWorld();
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
    world.movesTo = { Y: 'r-fwd' };
    await replay(world);
    expect(world.state.Y?.physicalId).toBe('r-fwd');
    expect(world.deleted).not.toContain('R:r-fwd');
    expect(world.warns.some((w) => /Y records the same physical id/.test(w))).toBe(true);
  });

  it('a record outside the replay that reads the moved-off id keeps it and what it reads', async () => {
    const world = oneStepWorld();
    world.state.Out = reader('out-1', 'r-fwd', 'AWS::SSM::Parameter', ['R']);
    await replay(world);
    expect(world.deleted).not.toContain('R:r-fwd');
    expect(world.deleted).not.toContain('X:x-new-2');
  });

  it('an op still to be reverted onto the moved-off id holds its cleanup to the end', async () => {
    const world = oneStepWorld();
    const ssm = 'AWS::SSM::Parameter';
    world.state.Q = reader('q-1', 'none', ssm, []);
    world.ops.unshift({
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: ssm,
      provisionedBy: 'sdk',
      physicalId: 'q-1',
      properties: { Target: 'none' },
      previousState: reader('q-1', 'r-fwd', ssm, ['R']),
    } as unknown as CompletedOperation);
    await replay(world);
    expect(world.state.Q?.properties).toEqual({ Target: 'r-fwd' });
    expect(world.deleted).not.toContain('R:r-fwd');
    expect(world.deleted).not.toContain('X:x-new-2');
  });

  // Two copies under one physical id share one listed row: settling either drops both.
  it.each([
    ["the reader's delete fails, the other's lands", 'R:r-fwd'],
    ["the other's delete fails, the reader's lands", 'S:r-fwd'],
  ])('two moved-off copies under one id: %s, and the copy stays, as main', async (_, failing) => {
    const world: World = { ...oneStepWorld(), failDelete: [failing] };
    withS(world, 'r-fwd');
    await replay(world);
    expect(world.deleted).not.toContain('X:x-new-2');
    expect(world.deleted).not.toContain(failing);
  });

  it('a second moved-off reader whose cleanup is not yet sendable keeps the copy, as main', async () => {
    const world = oneStepWorld();
    withS(world, 's-fwd');
    world.state.Out = reader('out-1', 's-fwd', 'AWS::SSM::Parameter', ['S']);
    await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd']);
    expect(listed(world)).toEqual(['S:s-fwd', 'X:x-new-2']);
  });

  it("a listed new copy reading the moved-off id is deleted first, then the id", async () => {
    const world = splitWorld();
    world.state.X = { ...world.state.X!, dependencies: ['R'], properties: { Tag: 'new', Peer: 'r-fwd' } };
    world.ops[0] = { ...world.ops[0]!, properties: world.state.X.properties } as CompletedOperation;
    world.state.R = reader('r-fwd', 'none', CR, []);
    world.ops.unshift({
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'r-fwd',
      properties: world.state.R.properties,
      previousState: reader('r-fwd', 'old', CR, []),
    } as unknown as CompletedOperation);
    const result = await replay(world);
    expect(world.deleted.indexOf('X:x-new-2')).toBeGreaterThanOrEqual(0);
    expect(world.deleted.indexOf('R:r-fwd')).toBeGreaterThan(world.deleted.indexOf('X:x-new-2'));
    expect(result.warnings).toBe(0);
  });

  it('an unlisted moved-off copy reading the moved-off id goes first', async () => {
    const world = oneStepWorld();
    world.state.S = {
      ...reader('s-fwd', 'r-fwd', CR, ['R']),
      properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:other', Target: 'r-fwd' },
      noEchoLeaves: [['Secret']],
    } as ReturnType<typeof reader>;
    world.ops.unshift({
      logicalId: 'S',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 's-fwd',
      properties: world.state.S.properties,
      previousState: { ...reader('s-fwd', 'none', CR, []), properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:other', Target: 'none' } },
    } as unknown as CompletedOperation);
    await replay(world);
    expect(listed(world)).not.toContain('S:s-fwd');
    expect(world.deleted.indexOf('S:s-fwd')).toBeGreaterThanOrEqual(0);
    expect(world.deleted.indexOf('R:r-fwd')).toBeGreaterThan(world.deleted.indexOf('S:s-fwd'));
  });

  it('a delete-first X waits for a created reader of the moved-off id, then converges', async () => {
    const world = oneStepWorld();
    world.ops[0] = { ...world.ops[0]!, oldDeletedBeforeCreate: true } as CompletedOperation;
    world.state.D = reader('d-1', 'r-fwd', 'AWS::SSM::Parameter', ['R']);
    world.ops.push({
      logicalId: 'D',
      changeType: 'CREATE',
      resourceType: 'AWS::SSM::Parameter',
      provisionedBy: 'sdk',
      physicalId: 'd-1',
      properties: { Target: 'r-fwd' },
    } as unknown as CompletedOperation);
    const result = await replay(world);
    expect(result).toMatchObject({ failures: 0, skipped: 0 });
    expect(world.deleted.indexOf('D:d-1')).toBeLessThan(world.deleted.indexOf('R:r-fwd'));
    expect(world.deleted.indexOf('R:r-fwd')).toBeLessThan(world.deleted.indexOf('X:x-new-2'));
  });

  it('a journaled failed op whose old record reads the moved-off id holds it to the end, then X goes after it', async () => {
    const world = oneStepWorld();
    world.options = {
      failedOperations: [
        {
          logicalId: 'F',
          changeType: 'UPDATE',
          resourceType: 'AWS::SSM::Parameter',
          provisionedBy: 'sdk',
          physicalId: 'f-1',
          previousState: reader('f-1', 'r-fwd', 'AWS::SSM::Parameter', ['R']),
        },
      ],
    };
    await replay(world);
    // R stays queued at X's step, so X is kept until R's id was sent its Delete.
    expect(world.deleted).toEqual(['R:r-fwd', 'X:x-new-2']);
  });

  it("a delete-first X converges past an op whose old record only depends on the reader", async () => {
    const world = oneStepWorld();
    world.ops[0] = { ...world.ops[0]!, oldDeletedBeforeCreate: true } as CompletedOperation;
    world.state.D = reader('d-1', 'new', 'AWS::SSM::Parameter', []);
    world.ops.unshift({
      logicalId: 'D',
      changeType: 'UPDATE',
      resourceType: 'AWS::SSM::Parameter',
      provisionedBy: 'sdk',
      physicalId: 'd-1',
      properties: world.state.D.properties,
      previousState: reader('d-1', 'old', 'AWS::SSM::Parameter', ['R']),
    } as unknown as CompletedOperation);
    const result = await replay(world);
    expect(result).toMatchObject({ failures: 0, skipped: 0 });
    expect(world.deleted).toEqual(expect.arrayContaining(['R:r-fwd', 'X:x-new-2']));
  });

  it('a Ctrl-C right after the early cleanup leaves the split new copy listed', async () => {
    const world = splitWorld();
    for (const id of ['D', 'Z']) {
      world.state[id] = reader(`${id}-1`, 'new', 'AWS::SSM::Parameter', []);
      world.ops.unshift({
        logicalId: id,
        changeType: 'UPDATE',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        physicalId: `${id}-1`,
        properties: world.state[id].properties,
        previousState: reader(`${id}-1`, 'old', 'AWS::SSM::Parameter', id === 'D' ? ['Reader'] : []),
      } as unknown as CompletedOperation);
    }
    world.interruptOnDelete = 'Reader:reader-old';
    const result = await replay(world);
    expect(result.interrupted).toBe(true);
    expect(world.deleted).not.toContain('X:x-new-2');
    expect(listed(world)).toContain('X:x-new-2');
  });

  it('a late failed op still to revert onto the moved-off id holds its cleanup', async () => {
    const world = oneStepWorld();
    const ssm = 'AWS::SSM::Parameter';
    world.state.F = reader('f-1', 'none', ssm, []);
    const late = {
      logicalId: 'F',
      changeType: 'UPDATE',
      resourceType: ssm,
      provisionedBy: 'sdk',
      physicalId: 'f-1',
      previousState: reader('f-1', 'r-fwd', ssm, ['R']),
    };
    world.options = {
      lateFailedOps: {
        ops: [late],
        awaits: new Map([[late, new Set(['X'])]]),
        run: async () => {
          world.state.F = late.previousState;
          return { interrupted: false, movedUpstreams: [] };
        },
      },
    };
    await replay(world);
    expect(world.state.F?.properties).toEqual({ Target: 'r-fwd' });
    expect(world.deleted).not.toContain('R:r-fwd');
  });
});
