/**
 * #9641: a reversal's new copy is held only by readers this replay's moved-id cleanup removes, so
 * it is deleted once that cleanup ran, and kept when the cleanup did not run.
 */
import { describe, it, expect } from 'vite-plus/test';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  T, CR, topic, reader, xOp, type World, replay, splitWorld, oneStepWorld, createdWorld, cascadeWorld, listed, released, chainWorld,
} from './_queued-reader-hold-harness.js';

describe('a copy kept for readers the moved-id cleanup deletes (#9641)', () => {
  /** As oneStepWorld, with the old copy kept by the deploy: the reversal re-adopts it. */
  const readoptWorld = (): World => {
    const world = oneStepWorld();
    world.ops[0] = { ...world.ops[0]!, oldResourceRetained: true } as CompletedOperation;
    return world;
  };

  it('re-adopt: the kept new copy is deleted once the cleanup deleted its reader', async () => {
    const world = readoptWorld();
    const result = await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'X:x-new-2']);
    expect(world.state.X?.physicalId).toBe('x-old-1');
    expect(listed(world)).toEqual([]);
    expect(result.warnings).toBe(0);
    expect(result.failures).toBe(0);
  });

  it('re-adopt: a cleanup that fails keeps the new copy listed, as main does', async () => {
    const world: World = { ...readoptWorld(), failCleanup: true };
    const result = await replay(world);
    expect(world.deleted).toEqual([]);
    expect(listed(world)).toEqual(['R:r-fwd', 'X:x-new-2']);
    expect(result.warnings).toBeGreaterThan(0);
  });

  it("re-adopt: a record that takes the new copy's id after the keep keeps it", async () => {
    const world = readoptWorld();
    world.state.Y = topic('y-1', 'none');
    world.ops.unshift({
      logicalId: 'Y',
      changeType: 'UPDATE',
      resourceType: T,
      provisionedBy: 'sdk',
      physicalId: 'y-1',
      properties: { Tag: 'none' },
      previousState: topic('y-1', 'old'),
    } as unknown as CompletedOperation);
    world.movesTo = { Y: 'x-new-2' };
    const result = await replay(world);
    expect(world.state.Y?.physicalId).toBe('x-new-2');
    expect(world.deleted).not.toContain('X:x-new-2');
    expect(result.warnings).toBeGreaterThan(0);
  });

  it('re-adopt: an interrupt after the first cleanup delete releases nothing', async () => {
    const world: World = { ...readoptWorld(), interruptAfterFirstDelete: true };
    const result = await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd']);
    expect(result.interrupted).toBe(true);
    expect(listed(world)).toEqual(['X:x-new-2']);
  });

  it.each([
    ['split reversal', splitWorld, ['Reader:reader-old', 'X:x-new-2']],
    ['one-step reversal', oneStepWorld, ['R:r-fwd', 'X:x-new-2']],
    ['created resource', createdWorld, ['R:r-fwd', 'X:x-c']],
  ])('%s: kept at its step, deleted once the cleanup deleted its reader', async (_, make, gone) => {
    const world = make();
    const result = await replay(world);
    expect(world.deleted).toEqual(gone);
    expect(listed(world)).toEqual([]);
    expect(Object.hasOwn(world.state, 'X') && world.state.X?.physicalId === gone[1]!.slice(2)).toBe(
      false
    );
    expect(result.warnings).toBe(0);
    expect(result.failures).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.interrupted).toBe(false);
  });

  it.each([
    ['split', splitWorld, 'Reader:reader-old'],
    ['one-step', oneStepWorld, 'R:r-fwd'],
  ])('%s: a cleanup that fails keeps the new copy listed, as main does', async (_, make, row) => {
    const world = { ...make(), failCleanup: true };
    const result = await replay(world);
    expect(world.deleted).toEqual([]);
    expect(listed(world)).toEqual([row, 'X:x-new-2'].sort());
    expect(world.warns.some((w) => /x-new-2\) was not deleted/.test(w))).toBe(true);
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
    ['split', splitWorld, 'Reader:reader-old'],
    ['one-step', oneStepWorld, 'R:r-fwd'],
  ])(
    '%s: interrupted as the cleanup starts, both copies stay listed and a re-run deletes none',
    async (_, make, row) => {
      const world: World = { ...make(), interruptAtCleanup: true };
      await replay(world);
      expect(world.interruptFired).toBe(true);
      expect(world.deleted).toEqual([]);
      expect(listed(world)).toEqual([row, 'X:x-new-2'].sort());

      const rerun: World = { ...world, deleted: [], interruptAtCleanup: false };
      await replay(rerun);
      expect(rerun.deleted).toEqual([]);
      expect(listed(rerun)).toEqual([row, 'X:x-new-2'].sort());
    }
  );

  it('created resource: interrupted as the cleanup starts, it stays in state', async () => {
    const world: World = { ...createdWorld(), interruptAtCleanup: true };
    await replay(world);
    expect(world.interruptFired).toBe(true);
    expect(world.deleted).toEqual([]);
    expect(world.state.X?.physicalId).toBe('x-c');
    expect(listed(world)).toEqual(['R:r-fwd']);
  });

  it.each([
    ['split', splitWorld, 'Reader:reader-old'],
    ['one-step', oneStepWorld, 'R:r-fwd'],
    ['created', createdWorld, 'R:r-fwd'],
  ])(
    '%s: an interrupt after the cleanup\'s first delete releases nothing and is reported',
    async (_, make, row) => {
      const world: World = { ...make(), interruptAfterFirstDelete: true };
      const result = await replay(world);
      expect(world.interruptFired).toBe(true);
      expect(world.deleted).toEqual([row]);
      expect(result.interrupted).toBe(true);
      expect(world.deleted.some((d) => d.startsWith('X:'))).toBe(false);
    }
  );

  it('a cascade: the created resource goes first, then the new copy it read', async () => {
    const world: World = { ...cascadeWorld(), timeline: [] };
    const result = await replay(world);
    expect(
      world.timeline!.filter((e) => /the copies that used the kept copy of (C|X)/.test(e))
    ).toHaveLength(2);
    expect(world.deleted).toEqual(['R:r-fwd', 'C:c-1', 'X:x-new-2']);
    expect(listed(world)).toEqual([]);
    expect(world.state.C).toBeUndefined();
    expect(result.warnings).toBe(0);
  });

  it('R -> C -> X: released in order once R is deleted', async () => {
    const world = chainWorld();
    const result = await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'C:c-1', 'X:x-new-2']);
    expect(result.warnings).toBe(0);
  });

  it('R -> C -> X: an interrupt after the first release stops the next one and is reported', async () => {
    const world: World = { ...chainWorld(), interruptOnDelete: 'C:c-1' };
    const result = await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'C:c-1']);
    expect(result.interrupted).toBe(true);
    expect(listed(world)).toEqual(['X:x-new-2']);
  });

  it('R -> C -> X: a release whose delete fails keeps what it read, and counts a failure', async () => {
    const world: World = { ...chainWorld(), failDelete: ['C:c-1'] };
    const result = await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd']);
    expect(world.state.C?.physicalId).toBe('c-1');
    expect(listed(world)).toEqual(['X:x-new-2']);
    expect(result.failures).toBe(1);
    expect(result.warnings).toBe(1);
  });

  it('R -> C -> X: a cleanup that fails keeps the created resource and the new copy it reads', async () => {
    const world: World = { ...chainWorld(), failCleanup: true };
    await replay(world);
    expect(world.deleted).toEqual([]);
    expect(world.state.C?.physicalId).toBe('c-1');
    expect(listed(world)).toContain('X:x-new-2');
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
      expect(released(world)).toEqual(world.deleted);
    }
  });

  // Codex round 14, R1: the delete-first reversal is refused at its step for the kept C, as main
  // refuses it; the release deletes C afterwards and never re-runs the refused reversal.
  it('R -> C -> X, delete-first: the refused reversal stays as main left it', async () => {
    const world: World = { ...chainWorld() };
    world.ops[1] = { ...world.ops[1]!, oldDeletedBeforeCreate: true } as CompletedOperation;
    const result = await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'C:c-1']);
    expect(world.state.X?.physicalId).toBe('x-new-2');
    expect(result.skipped).toBe(1);
    expect(result.failures).toBe(0);
  });

  it('a reader whose revert failed keeps the copy, and nothing releases it', async () => {
    const world: World = { ...splitWorld(), failUpdate: ['Dest'], timeline: [] };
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

  it('a kept new copy that reads another kept new copy goes first', async () => {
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

  it('a queued id a record holds from the start is no holder: main deletes at the step', async () => {
    const world: World = { ...oneStepWorld(), timeline: [] };
    world.state.Other = reader('r-fwd', 'none', 'Custom::Other', []);
    await replay(world);
    expect(world.warns.some((w) => /Other records the same physical id/.test(w))).toBe(true);
    expect(world.deleted).toEqual(['X:x-new-2']);
    expect(world.timeline!.some((e) => /the copies that used the kept copy/.test(e))).toBe(false);
  });

  // Codex round 14, R3: a record takes R's id after X's keep; the cleanup settles R's entry unsent.
  it("a record that takes the reader's id after the keep keeps the copy", async () => {
    const world = oneStepWorld();
    world.state.Y = reader('y-1', 'none', 'Custom::Other', []);
    world.ops.unshift({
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
    expect(world.deleted).not.toContain('X:x-new-2');
  });

  it('a record that takes the new copy\'s id after the keep keeps it', async () => {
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
    expect(world.deleted).not.toContain('X:x-new-2');
  });

  it("a record that takes the created resource's id after the keep keeps it", async () => {
    const world = createdWorld();
    world.state.Y = reader('y-1', 'none', T, []);
    world.ops.unshift({
      logicalId: 'Y',
      changeType: 'UPDATE',
      resourceType: T,
      provisionedBy: 'sdk',
      physicalId: 'y-1',
      properties: world.state.Y.properties,
      previousState: reader('y-1', 'old', T, []),
    } as unknown as CompletedOperation);
    world.movesTo = { Y: 'x-c' };
    await replay(world);
    expect(world.state.Y?.physicalId).toBe('x-c');
    expect(world.deleted).not.toContain('X:x-c');
  });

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

  // Codex, PR review: a physical id is unique per provider, so another provider's copy under the
  // same id being deleted proves nothing about R's.
  it("another provider's copy under the reader's id, deleted, does not release the copy", async () => {
    const world: World = { ...oneStepWorld(), failDelete: ['R:r-fwd'] };
    withS(world, 'r-fwd');
    await replay(world);
    expect(world.deleted).toContain('S:r-fwd');
    expect(world.deleted).not.toContain('X:x-new-2');
    expect(listed(world)).toContain('X:x-new-2');
  });

  it('a reader the replay left live (UpdateReplacePolicy: Retain) keeps the copy', async () => {
    const world = oneStepWorld();
    withS(world, 's-fwd', { updateReplacePolicy: 'Retain' });
    await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd']);
    expect(listed(world)).toContain('X:x-new-2');
  });

  it('an unlisted moved-off reader whose delete fails keeps the copy', async () => {
    const world: World = { ...oneStepWorld(), failDelete: ['S:s-fwd'] };
    withS(world, 's-fwd', { noEchoLeaves: ['Secret'] } as Partial<ReturnType<typeof reader>>);
    await replay(world);
    expect(listed(world)).not.toContain('S:s-fwd');
    expect(world.deleted).toEqual(['R:r-fwd']);
    expect(world.deleted).not.toContain('X:x-new-2');
  });

  // Codex round 2, C2: a re-adopt whose new copy is kept by UpdateReplacePolicy: Retain leaves it
  // live in AWS, reading X.
  it("a re-adopt's Retain-kept new copy that reads the copy keeps it", async () => {
    const world = oneStepWorld();
    const ssm = 'AWS::SSM::Parameter';
    world.state.S = { ...reader('s-new', 'x-new-2', ssm), updateReplacePolicy: 'Retain' };
    world.ops.push({
      logicalId: 'S',
      changeType: 'UPDATE',
      resourceType: ssm,
      provisionedBy: 'sdk',
      physicalId: 's-new',
      properties: { Target: 'x-new-2' },
      previousState: reader('s-old', 'x-old-1', ssm),
      wasReplaced: true,
      oldResourceRetained: true,
    } as unknown as CompletedOperation);
    await replay(world);
    expect(world.state.S?.physicalId).toBe('s-old');
    expect(world.deleted).toEqual(['R:r-fwd']);
    expect(listed(world)).toContain('X:x-new-2');
  });

  // Codex round 2, C1: S's listed row is replaced by R's under the same physical id; R's delete
  // lands, S's fails, so S's copy stays live, reading X.
  it("an overwritten same-id reader whose delete fails keeps the copy", async () => {
    const world: World = { ...oneStepWorld(), failDelete: ['S:r-fwd'] };
    withS(world, 'r-fwd');
    world.ops.splice(1, 0, world.ops.pop()!);
    await replay(world);
    expect(world.deleted).toContain('R:r-fwd');
    expect(world.deleted).not.toContain('X:x-new-2');
  });

  it("a record of another type that takes the created resource's id keeps it", async () => {
    const world = createdWorld();
    world.state.Y = reader('y-1', 'none', CR, []);
    world.ops.unshift({
      logicalId: 'Y',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'y-1',
      properties: world.state.Y.properties,
      previousState: reader('y-1', 'old', CR, []),
    } as unknown as CompletedOperation);
    world.movesTo = { Y: 'x-c' };
    await replay(world);
    expect(world.state.Y?.physicalId).toBe('x-c');
    expect(world.deleted).not.toContain('X:x-c');
  });

  // Codex round 14, R1: a kept created resource the replay re-points moves off its created id. Its
  // release is refused (the record moved), so the new copy it read stays listed, as on main.
  it('a kept created resource the replay re-points is not released, nor what it read', async () => {
    const world: World = { ...chainWorld() };
    world.state.C = reader('c-1', 'x-new-2', CR);
    world.ops[0] = {
      ...world.ops[0]!,
      resourceType: CR,
      properties: world.state.C.properties,
    } as CompletedOperation;
    const result = await replay(world);
    expect(world.deleted).toEqual(['R:r-fwd', 'C:c-1']);
    expect(world.state.C?.physicalId).toBe('C-moved');
    expect(listed(world)).toEqual(['X:x-new-2']);
    // Both keeps still count, as on main.
    expect(result.warnings).toBe(2);
    expect(result.skipped).toBe(0);
  });
});
