/**
 * go-to-k/cdkd#9446: the plan and the run decide a copy its readers still use through the same
 * verdicts (rollback-executor/plan/new-copy-readers.ts). Each case runs the real replay and the
 * real plan over one segment and compares what each deletes.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  previewNestedChildRevert,
  printRollbackPlanSegments,
} from '../../../src/cli/commands/rollback/preview.js';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { RevisionMoves } from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { ResourceState, SupersededResourceRecord } from '../../../src/types/state.js';

const TYPE = 'AWS::SNS::Topic';

const record = (physicalId: string, dependencies: string[] = [], tag = 'new'): ResourceState => ({
  physicalId,
  resourceType: TYPE,
  properties: { TopicName: physicalId, Tag: tag },
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});

const op = (
  logicalId: string,
  changeType: 'CREATE' | 'UPDATE',
  physicalId: string,
  extra: Record<string, unknown> = {}
): CompletedOperation =>
  ({
    logicalId,
    changeType,
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId,
    properties: { TopicName: physicalId, Tag: 'new' },
    ...extra,
  }) as unknown as CompletedOperation;

const listedRow = (logicalId: string, state: ResourceState): SupersededResourceRecord => ({
  logicalId,
  supersededAt: 1,
  state,
});

async function plan(
  ops: CompletedOperation[] | CompletedOperation[][],
  state: Record<string, ResourceState>,
  listed: SupersededResourceRecord[]
): Promise<string> {
  // Oldest first, as the journal holds them.
  const segments = (Array.isArray(ops[0]) ? ops : [ops]) as CompletedOperation[][];
  const info: string[] = [];
  await printRollbackPlanSegments({
    journal: {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: segments.map((operations, i) => ({
        timestamp: i + 1,
        operations,
        reason: 'no-rollback-failure',
        initialDeploy: false,
      })),
    },
    logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
    options: {},
    inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
    planStateView: structuredClone(state),
    listedCopies: structuredClone(listed),
    providerRegistry: {},
    region: 'us-east-1',
    setup: { stateBackend: {} },
    stackName: 'S',
    orphanLogicalIds: new Set(),
  } as never);
  return info.join('\n');
}

async function run(
  ops: CompletedOperation[] | CompletedOperation[][],
  state: Record<string, ResourceState>,
  listed: SupersededResourceRecord[]
): Promise<string[]> {
  const segments = (Array.isArray(ops[0]) ? ops : [ops]) as CompletedOperation[][];
  const deleted: string[] = [];
  const provider = {
    create: vi.fn(async (_id: string, _type: string, props: Record<string, unknown>) => ({
      physicalId: String(props['TopicName']),
      attributes: {},
    })),
    update: vi.fn(async (_id: string, physicalId: string) => ({
      physicalId,
      wasReplaced: false,
      attributes: {},
    })),
    delete: vi.fn(async (_id: string, physicalId: string) => {
      deleted.push(physicalId);
    }),
    getAttribute: vi.fn(),
  };
  const rows = structuredClone(listed);
  const ctx = {
    region: 'us-east-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    supersededResources: rows,
  } as unknown as RollbackExecutorContext;
  const moves: RevisionMoves = new Map();
  const records = structuredClone(state);
  // Newest first, one shared state, moves and listed copies, as `cdkd rollback` replays them.
  for (const operations of [...segments].reverse()) {
    await replayRollback(operations, records, 'S', ctx, {
      revisionMoves: moves,
      listedCopies: () => rows,
      onSuperseded: (entry: SupersededResourceRecord) => rows.push(entry),
    } as never);
  }
  return deleted;
}

/** Whether the plan shows the run's deletes: a delete line, or a reversal that deletes its new copy. */
const planDeletes = (shown: string, logicalId: string): boolean =>
  new RegExp(`- delete +${logicalId}\\b`).test(shown) ||
  new RegExp(`reverse-replace ${logicalId}\\b[^\\n]*delete new`).test(shown);

describe('the plan and the run agree on a copy its readers still use (#9446)', () => {
  it('a created resource a kept one reads is kept too, by its current dependencies', async () => {
    const ops = [op('R', 'CREATE', 'r'), op('A', 'CREATE', 'a')];
    const state = { R: record('r', ['A']), A: record('a') };
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const shown = await plan(ops, state, listed);
    const deleted = await run(ops, state, listed);
    expect(deleted).toEqual([]);
    expect(shown).toMatch(/keep +R\b/);
    expect(shown).toMatch(/keep +A\b/);
    expect(planDeletes(shown, 'R') || planDeletes(shown, 'A')).toBe(false);
  });

  it("a listed copy whose own delete-first reversal runs still reads the held copy", async () => {
    const ops = [
      op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true }),
      op('Q', 'UPDATE', 'q', { previousState: record('q-old', ['R'], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true }),
    ];
    const state = { R: record('r'), Q: record('q') };
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const shown = await plan(ops, state, listed);
    const deleted = await run(ops, state, listed);
    expect(deleted).not.toContain('r');
    expect(shown).toMatch(/keep +R\b/);
    expect(planDeletes(shown, 'R')).toBe(false);
  });

  it.each([
    ['create-first', { oldDeletedBeforeCreate: false }],
    ['re-adopting', { oldResourceRetained: true }],
  ])('a %s reversal keeps its new copy listed, and the plan says so', async (_what, extra) => {
    const ops = [
      op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, ...extra }),
    ];
    const state = { R: record('r') };
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const shown = await plan(ops, state, listed);
    const deleted = await run(ops, state, listed);
    expect(deleted).not.toContain('r');
    expect(shown).toMatch(/keep new listed for the next deploy/);
    expect(planDeletes(shown, 'R')).toBe(false);
  });

  it("a listed reader a moved-id cleanup deletes is decided at run time: the plan shows the delete", async () => {
    const qCleanup = {
      ...op('Q', 'UPDATE', 'q', { previousState: { ...record('q-old', ['R'], 'old'), resourceType: 'Custom::Q' }, wasReplaced: true, oldPhysicalIdLeftForCleanup: true }),
      resourceType: 'Custom::Q',
    } as CompletedOperation;
    const ops = [
      op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true }),
      qCleanup,
    ];
    const state = { R: record('r'), Q: { ...record('q'), resourceType: 'Custom::Q' } };
    const listed = [listedRow('Q', { ...record('q-old', ['R']), resourceType: 'Custom::Q' })];
    const shown = await plan(ops, state, listed);
    expect(shown).toMatch(/decided at run time[^\n]*reverse-replace R\b[^\n]*delete new/);
  });

  it('a create-first reversal whose new copy cannot be listed is held by both', async () => {
    const T = 'AWS::IAM::Policy';
    const ops = [
      { ...op('R', 'UPDATE', 'r', { previousState: { ...record('r0', [], 'old'), resourceType: T }, wasReplaced: true }), resourceType: T } as CompletedOperation,
    ];
    const state = { R: { ...record('r'), resourceType: T } };
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const shown = await plan(ops, state, listed);
    const deleted = await run(ops, state, listed);
    expect(deleted).not.toContain('r');
    expect(shown).toMatch(/keep +R\b/);
  });

  it('a retained new copy is never held: both reverse and leave it untracked', async () => {
    const ops = [
      op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true }),
    ];
    const state = { R: { ...record('r'), updateReplacePolicy: 'Retain' as const } };
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const shown = await plan(ops, state, listed);
    const deleted = await run(ops, state, listed);
    expect(deleted).not.toContain('r');
    expect(shown).not.toMatch(/keep +R\b/);
    expect(shown).toMatch(/reverse-replace R\b[^\n]*RETAINED/);
  });

  it.each([
    ['a create-first reversal lists its new copy, which then keeps what it reads', {}, true],
    ['a retained new copy is not listed, so what it reads goes', { updateReplacePolicy: 'Retain' as const }, false],
  ])('%s', async (_what, policy, keptX) => {
    const newer = [op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true })];
    const older = [op('X', 'CREATE', 'x')];
    const state = { R: { ...record('r', ['X']), ...policy }, X: record('x') };
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const shown = await plan([older, newer], state, listed);
    const deleted = await run([older, newer], state, listed);
    expect(deleted.includes('x')).toBe(!keptX);
    expect(planDeletes(shown, 'X')).toBe(!keptX);
  });

  it('a row the run decides at run time never hides an older delete behind a refusal', async () => {
    const newer = [
      op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true, oldResourceMaySurvive: 'unconfirmed' }),
      op('D', 'UPDATE', 'd', { previousState: record('d', ['R'], 'old') }),
    ];
    const older = [op('R', 'CREATE', 'r0'), op('D', 'CREATE', 'd'), op('T', 'CREATE', 't')];
    const state = { R: record('r'), D: record('d', ['R']), T: record('t') };
    const shown = await plan([older, newer], state, [listedRow('Q', record('q-old', ['R']))]);
    expect(shown).toMatch(/decided at run time/);
    expect(shown).not.toMatch(/^ +REFUSED:/m);
    expect(shown).toMatch(/May be REFUSED at run time/);
    expect(planDeletes(shown, 'T')).toBe(true);
  });

  it("a nested child's plan never hides an older delete behind a refusal after a row decided at run time", async () => {
    const newer = [
      op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true, oldResourceMaySurvive: 'unconfirmed' }),
      op('D', 'UPDATE', 'd', { previousState: record('d', ['R'], 'old') }),
    ];
    const older = [op('R', 'CREATE', 'r0'), op('D', 'CREATE', 'd'), op('T', 'CREATE', 't')];
    const segments = [older, newer].map((operations, i) => ({
      timestamp: i + 1,
      runId: 'r1',
      reason: 'nested-pending-parent',
      initialDeploy: false,
      operations,
    }));
    const shown = (
      await previewNestedChildRevert(
        {
          getState: vi.fn(async () => ({
            state: { version: 10, stackName: 'P~C', region: 'us-east-1', outputs: {}, lastModified: 0, resources: { R: record('r'), D: record('d', ['R']), T: record('t') }, supersededResources: [listedRow('Q', record('q-old', ['R']))] },
          })),
          loadRollbackJournal: vi.fn().mockResolvedValue({ segments }),
        } as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      )
    ).join('\n');
    expect(shown).toMatch(/decided at run time/);
    expect(shown).not.toMatch(/^ +REFUSED:/m);
    expect(planDeletes(shown, 'T')).toBe(true);
  });

  it('a kept copy the run lists only after an AWS identity read holds nothing in the plan', async () => {
    const B = 'AWS::S3::Bucket';
    const newer = [{ ...op('R', 'UPDATE', 'r', { previousState: { ...record('r0', [], 'old'), resourceType: B }, wasReplaced: true }), resourceType: B } as CompletedOperation];
    const older = [op('A', 'CREATE', 'a')];
    const state = { R: { ...record('r', ['A']), resourceType: B }, A: record('a') };
    const shown = await plan([older, newer], state, [listedRow('Q', record('q-old', ['R']))]);
    expect(shown).toMatch(/keep new listed/);
    expect(shown).toMatch(/decided at run time[^\n]*delete +A\b/);
  });

  it("a failed op not replayed still blocks the reversal's delete-first, as in the run", async () => {
    const failedX = { logicalId: 'X', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', replacedResourceDeleted: true, replacedPhysicalId: 'x-old', attemptedProperties: {} };
    const ops = [
      op('R', 'UPDATE', 'r', { previousState: { ...record('r0', [], 'old'), properties: { TopicName: 'r0', Tag: 'old', Target: 'x-old' } }, wasReplaced: true, oldDeletedBeforeCreate: true }),
    ];
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [{ timestamp: 1, operations: ops, failedOperations: [failedX], reason: 'no-rollback-failure', initialDeploy: false }] },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: {},
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { R: record('r') },
      listedCopies: [listedRow('Q', record('q-old', ['R']))],
      providerRegistry: {},
      region: 'us-east-1',
      setup: { stateBackend: {} },
      stackName: 'S',
      orphanLogicalIds: new Set(),
    } as never);
    // Blocked, the reversal goes create-first and keeps its new copy listed.
    expect(info.join('\n')).toMatch(/keep new listed/);
    expect(info.join('\n')).not.toMatch(/keep +R\b/);
  });

  it('with no reader both reverse and delete the new copy', async () => {
    const ops = [
      op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true }),
    ];
    const state = { R: record('r') };
    const shown = await plan(ops, state, []);
    const deleted = await run(ops, state, []);
    expect(deleted).toContain('r');
    expect(planDeletes(shown, 'R')).toBe(true);
  });
});
