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
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { RevisionMoves } from '../../../src/deployment/rollback-executor/revision-readers.js';
import { planRollback } from '../../../src/deployment/rollback-executor/plan.js';
import { predictHolds, writesUnknownIds } from '../../../src/cli/commands/rollback/preview-holds.js';
import {
  dropHeldSuperseded,
  namesSameResource,
  supersededResourcesOf,
} from '../../../src/deployment/superseded-resources.js';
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
  // As `cdkd rollback` does before its first segment (`recordsToReplay`).
  const startHost = { supersededResources: [...rows] };
  dropHeldSuperseded(startHost, records);
  rows.splice(0, rows.length, ...supersededResourcesOf(startHost));
  // Newest first, one shared state, moves and listed copies, as `cdkd rollback` replays them.
  for (const operations of [...segments].reverse()) {
    await replayRollback(operations, records, 'S', ctx, {
      revisionMoves: moves,
      listedCopies: () => rows,
      onSuperseded: (entry: SupersededResourceRecord) => rows.push(entry),
      // As the driver's settle: every listed row naming the same resource goes.
      onSupersededSettled: (entry: SupersededResourceRecord) => {
        const kept = rows.filter((row) => !namesSameResource(row.state, entry.state));
        const settled = kept.length < rows.length;
        rows.splice(0, rows.length, ...kept);
        return settled;
      },
      // As `cdkd rollback`'s step save does (`supersededAfterRollback`).
      afterOp: () => {
        const host = { supersededResources: [...rows] };
        dropHeldSuperseded(host, records);
        rows.splice(0, rows.length, ...supersededResourcesOf(host));
      },
    } as never);
  }
  return deleted;
}

/** Whether the plan shows the run's deletes: a delete line, or a reversal that deletes its new copy. */
const planDeletes = (shown: string, logicalId: string): boolean =>
  new RegExp(`- delete +${logicalId}\\b`).test(shown) ||
  new RegExp(`decided at run time\\) ${logicalId}\\b[^\\n]*may (delete|re-create)`).test(shown) ||
  new RegExp(`if not kept\\) delete +${logicalId}\\b`).test(shown) ||
  new RegExp(`reverse-replace ${logicalId}\\b[^\\n]*delete new`).test(shown);

const byName = (
  stacks: Record<string, { resources: Record<string, ResourceState>; segments: unknown[]; listed?: SupersededResourceRecord[] }>
) => ({
  getState: vi.fn(async (name: string) =>
    stacks[name] === undefined
      ? null
      : {
          state: {
            version: 10, stackName: name, region: 'us-east-1', outputs: {}, lastModified: 0,
            resources: stacks[name]!.resources,
            ...(stacks[name]!.listed && { supersededResources: stacks[name]!.listed }),
          },
        }
  ),
  loadRollbackJournal: vi.fn(async (name: string) => (stacks[name] === undefined ? null : { segments: stacks[name]!.segments })),
});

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
    ['create-first', { oldDeletedBeforeCreate: false }, true],
    ['re-adopting', { oldResourceRetained: true }, false],
  ])('a %s reversal keeps its new copy listed, and the plan says so or leaves it to the run', async (_what, extra, recreates) => {
    const ops = [
      op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, ...extra }),
    ];
    const state = { R: record('r') };
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const shown = await plan(ops, state, listed);
    const deleted = await run(ops, state, listed);
    expect(deleted).not.toContain('r');
    // The run asks again after a re-create, whose id may hold the reader; a re-adopt creates nothing.
    expect(/decided at run time/.test(shown)).toBe(recreates);
    expect(/keep new listed for the next deploy/.test(shown)).toBe(!recreates);
    expect(planDeletes(shown, 'R')).toBe(recreates);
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
    // Never hidden; a listed copy may hold the delete, so the plan shows the worst case either way.
    expect(planDeletes(shown, 'X')).toBe(true);
    expect(shown).toMatch(/decided at run time\) X\b/);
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
    // A top-level stack holds what a newer record reads and runs the rest (#9469).
    expect(shown).toMatch(/May be HELD at run time/);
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
    const newer = [{ ...op('R', 'UPDATE', 'r', { previousState: { ...record('r0', [], 'old'), resourceType: B, properties: { BucketName: 'r0', Tag: 'old' } }, wasReplaced: true }), resourceType: B } as CompletedOperation];
    const older = [op('A', 'CREATE', 'a')];
    const state = { R: { ...record('r', ['A']), resourceType: B }, A: record('a') };
    const shown = await plan([older, newer], state, [listedRow('Q', record('q-old', ['R']))]);
    expect(shown).toMatch(/decided at run time/);
    expect(planDeletes(shown, 'A')).toBe(true);
    expect(shown).toMatch(/decided at run time[^\n]*\bA\b/);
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
    // Blocked, the reversal goes create-first, which the run decides after its re-create.
    expect(info.join('\n')).toMatch(/decided at run time/);
    expect(info.join('\n')).not.toMatch(/keep +R\b/);
  });

  it.each([
    ['a held reversal keeps what its new copy reads, as a kept create does', { oldDeletedBeforeCreate: true }, {}, false, false],
    // Decided at run time: the plan shows the worst case.
    ['a create-first reversal lists its new copy, which then keeps what it reads', {}, {}, false, true],
    ['a re-adopt whose new copy is retained lists nothing, so what it reads goes', { oldResourceRetained: true }, { updateReplacePolicy: 'Retain' as const }, true, true],
  ])('%s, in one segment', async (_what, extra, policy, deletesA, shownA) => {
    const ops = [
      op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, ...extra }),
      op('A', 'CREATE', 'a'),
    ];
    const state = { R: { ...record('r', ['A']), ...policy }, A: record('a') };
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const shown = await plan(ops, state, listed);
    const deleted = await run(ops, state, listed);
    expect(deleted.includes('a')).toBe(deletesA);
    expect(planDeletes(shown, 'A')).toBe(shownA);
  });

  it("an older op shows the delete it sends whichever way a row decided at run time goes", async () => {
    const qCleanup = {
      ...op('Q', 'UPDATE', 'q', { previousState: { ...record('q-old', ['D'], 'old'), resourceType: 'Custom::Q' }, wasReplaced: true, oldPhysicalIdLeftForCleanup: true }),
      resourceType: 'Custom::Q',
    } as CompletedOperation;
    const newer = [
      op('D', 'UPDATE', 'd', { previousState: { ...record('d0', [], 'old'), deletionPolicy: 'Retain' }, wasReplaced: true, oldDeletedBeforeCreate: true }),
      qCleanup,
    ];
    const older = [op('D', 'CREATE', 'd')];
    const state = { D: { ...record('d'), deletionPolicy: 'Delete' as const }, Q: { ...record('q'), resourceType: 'Custom::Q' } };
    const listed = [listedRow('Q', { ...record('q-old', ['D']), resourceType: 'Custom::Q' })];
    const shown = await plan([older, newer], state, listed);
    expect(shown).toMatch(/decided at run time/);
    expect(planDeletes(shown, 'D')).toBe(true);
  });

  it("a nested child's plan shows the kept branch of a row decided at run time too", async () => {
    const qCleanup = {
      ...op('Q', 'UPDATE', 'q', { previousState: { ...record('q-old', ['D'], 'old'), resourceType: 'Custom::Q' }, wasReplaced: true, oldPhysicalIdLeftForCleanup: true }),
      resourceType: 'Custom::Q',
    } as CompletedOperation;
    const newer = [
      op('D', 'UPDATE', 'd', { previousState: { ...record('d0', [], 'old'), deletionPolicy: 'Retain' }, wasReplaced: true, oldDeletedBeforeCreate: true }),
      qCleanup,
    ];
    const segments = [[op('D', 'CREATE', 'd')], newer].map((operations, i) => ({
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
            state: {
              version: 10, stackName: 'P~C', region: 'us-east-1', outputs: {}, lastModified: 0,
              resources: { D: { ...record('d'), deletionPolicy: 'Delete' }, Q: { ...record('q'), resourceType: 'Custom::Q' } },
              supersededResources: [listedRow('Q', { ...record('q-old', ['D']), resourceType: 'Custom::Q' })],
            },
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
    expect(planDeletes(shown, 'D')).toBe(true);
  });

  it('every older op past a row decided at run time names the most it may do', async () => {
    const runtimeR = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true, oldResourceMaySurvive: 'unconfirmed' });
    const middle = [
      op('D', 'UPDATE', 'd', { previousState: { ...record('d0', ['R'], 'old'), deletionPolicy: 'Retain', updateReplacePolicy: 'Retain' }, wasReplaced: true }),
    ];
    const oldest = [op('D', 'CREATE', 'd0'), op('T', 'CREATE', 't')];
    const state = { R: record('r'), D: { ...record('d', ['R']), deletionPolicy: 'Delete' as const }, T: record('t') };
    const shown = await plan([oldest, middle, [runtimeR]], state, [listedRow('Q', record('q-old', ['R']))]);
    expect(shown).not.toMatch(/^ +REFUSED:/m);
    expect(planDeletes(shown, 'D')).toBe(true);
    expect(planDeletes(shown, 'T')).toBe(true);
    expect(shown).toMatch(/decided at run time\) D\b[^\n]*re-create or re-adopt/);
  });

  it.each([
    ['a reverted row', 'y'],
    ['a row the plan would skip', 'x'],
  ])("%s past a row decided at run time plans its child's ops by their worst case too", async (_what, current) => {
    const runtimeR = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true, oldResourceMaySurvive: 'unconfirmed' });
    const row = {
      logicalId: 'Child', changeType: 'UPDATE', resourceType: 'AWS::CloudFormation::Stack', provisionedBy: 'sdk', physicalId: 'child-arn',
      properties: { TemplateURL: 'y' },
      previousState: { physicalId: 'child-arn', resourceType: 'AWS::CloudFormation::Stack', provisionedBy: 'sdk', properties: { TemplateURL: 'x' }, attributes: {}, dependencies: [] },
    } as unknown as CompletedOperation;
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: {
        journalVersion: 1,
        stackName: 'P',
        region: 'us-east-1',
        segments: [
          { timestamp: 1, runId: 'r1', operations: [row], reason: 'no-rollback-failure', initialDeploy: false },
          { timestamp: 2, runId: 'r2', operations: [runtimeR], reason: 'no-rollback-failure', initialDeploy: false },
        ],
      },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: {},
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { R: record('r'), Child: { ...row.previousState!, properties: { TemplateURL: current } } },
      listedCopies: [listedRow('Q', record('q-old', ['R']))],
      providerRegistry: {},
      region: 'us-east-1',
      setup: {
        stateBackend: {
          getState: vi.fn(async () => ({ state: { version: 10, stackName: 'P~Child', region: 'us-east-1', outputs: {}, lastModified: 0, resources: { X: record('x') } } })),
          loadRollbackJournal: vi.fn().mockResolvedValue({
            segments: [{ timestamp: 1, runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false, operations: [op('X', 'CREATE', 'x')] }],
          }),
        },
      },
      stackName: 'P',
      orphanLogicalIds: new Set(),
    } as never);
    const shown = info.join('\n');
    expect(shown).toMatch(/decided at run time\) X\b[^\n]*may delete/);
  });

  it("what follows a row decided at run time in its own segment names its worst case", async () => {
    const runtimeR = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true, oldResourceMaySurvive: 'unconfirmed' });
    const shown = await plan([op('C', 'CREATE', 'c'), runtimeR], { R: record('r'), C: record('c') }, [listedRow('Q', record('q-old', ['R']))]);
    expect(shown).toMatch(/decided at run time; if not kept\) reverse-replace R/);
    expect(shown).toMatch(/decided at run time\) C\b[^\n]*may delete/);
  });

  it("in a nested child too, what follows a row decided at run time in its segment names its worst case", async () => {
    const runtimeR = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true, oldResourceMaySurvive: 'unconfirmed' });
    const shown = (
      await previewNestedChildRevert(
        {
          getState: vi.fn(async () => ({
            state: { version: 10, stackName: 'P~C', region: 'us-east-1', outputs: {}, lastModified: 0, resources: { R: record('r'), C: record('c') }, supersededResources: [listedRow('Q', record('q-old', ['R']))] },
          })),
          loadRollbackJournal: vi.fn().mockResolvedValue({
            segments: [{ timestamp: 1, runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false, operations: [op('C', 'CREATE', 'c'), runtimeR] }],
          }),
        } as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      )
    ).join('\n');
    expect(shown).toMatch(/decided at run time\) C\b[^\n]*may delete/);
  });

  const failedCreate = (id: string) =>
    ({ logicalId: id, changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: id.toLowerCase(), attemptedProperties: { TopicName: id.toLowerCase() } }) as never;
  // No record: the plan skips it (skip-failed-noop), yet a run past a row decided at run time may not.
  const failedRow = (id: string) =>
    ({ logicalId: id, changeType: 'UPDATE', resourceType: 'AWS::CloudFormation::Stack', provisionedBy: 'sdk', physicalId: `${id}-arn`, attemptedProperties: {}, previousState: { physicalId: `${id}-arn`, resourceType: 'AWS::CloudFormation::Stack', properties: {}, attributes: {}, dependencies: [] } }) as never;

  it('failed ops past a row decided at run time name their worst case, and reach their children', async () => {
    const runtimeR = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true, oldResourceMaySurvive: 'unconfirmed' });
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: {
        journalVersion: 1,
        stackName: 'P',
        region: 'us-east-1',
        segments: [
          { timestamp: 1, runId: 'r1', operations: [], failedOperations: [failedCreate('F'), failedRow('Child')], reason: 'no-rollback-failure', initialDeploy: false },
          { timestamp: 2, runId: 'r2', operations: [runtimeR], reason: 'no-rollback-failure', initialDeploy: false },
        ],
      },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: { revertFailed: true },
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { R: record('r'), F: record('f') },
      listedCopies: [listedRow('Q', record('q-old', ['R']))],
      providerRegistry: {},
      region: 'us-east-1',
      setup: {
        stateBackend: byName({
          'P~Child': {
            resources: { X: record('x') },
            segments: [{ timestamp: 1, runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false, operations: [op('X', 'CREATE', 'x')] }],
          },
        }),
      },
      stackName: 'P',
      orphanLogicalIds: new Set(),
    } as never);
    const shown = info.join('\n');
    expect(shown).toMatch(/decided at run time\) F\b[^\n]*may delete/);
    expect(shown).toMatch(/decided at run time\) X\b[^\n]*may delete/);
  });

  it("a nested child's failed ops past a row decided at run time name their worst case, and reach their children", async () => {
    const shown = (
      await previewNestedChildRevert(
        byName({
          'P~C': {
            resources: { F: record('f') },
            segments: [{ timestamp: 1, runId: 'r1', reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [failedCreate('F'), failedRow('G')] }],
          },
          'P~C~G': {
            resources: { Y: record('y') },
            segments: [{ timestamp: 1, runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false, operations: [op('Y', 'CREATE', 'y')] }],
          },
        }) as never,
        'P~C',
        'us-east-1',
        'r1',
        false,
        new Map(),
        new Map(),
        true
      )
    ).join('\n');
    expect(shown).toMatch(/decided at run time\) F\b[^\n]*may delete/);
    expect(shown).toMatch(/decided at run time\) Y\b[^\n]*may delete/);
  });

  it("a nested child's reverted row shows its own child's plan", async () => {
    const gRow = {
      logicalId: 'G', changeType: 'UPDATE', resourceType: 'AWS::CloudFormation::Stack', provisionedBy: 'sdk', physicalId: 'g-arn',
      properties: { TemplateURL: 'y' },
      previousState: { physicalId: 'g-arn', resourceType: 'AWS::CloudFormation::Stack', provisionedBy: 'sdk', properties: { TemplateURL: 'x' }, attributes: {}, dependencies: [] },
    } as unknown as CompletedOperation;
    const shown = (
      await previewNestedChildRevert(
        byName({
          'P~C': {
            resources: { G: { ...gRow.previousState!, properties: { TemplateURL: 'y' } } },
            segments: [{ timestamp: 1, runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false, operations: [gRow] }],
          },
          'P~C~G': {
            resources: { X: record('x') },
            segments: [{ timestamp: 1, runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false, operations: [op('X', 'CREATE', 'x')] }],
          },
        }) as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      )
    ).join('\n');
    expect(shown).toMatch(/- delete +X\b/);
  });

  it("in a nested child, a row after one decided at run time reaches its own child, even one the plan would skip", async () => {
    const runtimeR = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true, oldResourceMaySurvive: 'unconfirmed' });
    // Equal templates: the plan alone would skip this row and never look at its child.
    const gRow = {
      logicalId: 'G', changeType: 'UPDATE', resourceType: 'AWS::CloudFormation::Stack', provisionedBy: 'sdk', physicalId: 'g-arn',
      properties: { TemplateURL: 'x' },
      previousState: { physicalId: 'g-arn', resourceType: 'AWS::CloudFormation::Stack', provisionedBy: 'sdk', properties: { TemplateURL: 'x' }, attributes: {}, dependencies: [] },
    } as unknown as CompletedOperation;
    const stacks = byName({
      'P~C': {
        resources: { R: record('r'), G: { ...gRow.previousState! } },
        segments: [{ timestamp: 1, runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false, operations: [gRow, runtimeR] }],
      },
      'P~C~G': {
        resources: { X: record('x') },
        segments: [{ timestamp: 1, runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false, operations: [op('X', 'CREATE', 'x')] }],
      },
    });
    const state = await stacks.getState('P~C');
    state!.state = { ...state!.state, supersededResources: [listedRow('Q', record('q-old', ['R']))] } as never;
    stacks.getState.mockImplementation(async (name: string) =>
      name === 'P~C'
        ? state
        : { state: { version: 10, stackName: name, region: 'us-east-1', outputs: {}, lastModified: 0, resources: { X: record('x') } } }
    );
    const shown = (await previewNestedChildRevert(stacks as never, 'P~C', 'us-east-1', 'r1', false)).join('\n');
    expect(shown).toMatch(/decided at run time; if not kept\) reverse-replace R/);
    expect(shown).toMatch(/decided at run time\) X\b[^\n]*may delete/);
  });

  it.each([
    ['a held row shows no child reverts', false],
    ['past a row decided at run time, a held row still shows its child', true],
  ])('in a nested child, %s', async (_what, withRuntime) => {
    const runtimeR = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true, oldResourceMaySurvive: 'unconfirmed' });
    // A listed copy reads H: its delete-first reversal is held, and G, whose old record reads H, with it.
    const heldH = op('H', 'UPDATE', 'h', { previousState: record('h0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true });
    const gRow = {
      logicalId: 'G', changeType: 'UPDATE', resourceType: 'AWS::CloudFormation::Stack', provisionedBy: 'sdk', physicalId: 'g-arn',
      properties: { TemplateURL: 'y' },
      previousState: { physicalId: 'g-arn', resourceType: 'AWS::CloudFormation::Stack', provisionedBy: 'sdk', properties: { TemplateURL: 'x' }, attributes: {}, dependencies: ['H'] },
    } as unknown as CompletedOperation;
    const ops = withRuntime ? [gRow, heldH, runtimeR] : [gRow, heldH];
    const childState = {
      version: 10, stackName: 'P~C', region: 'us-east-1', outputs: {}, lastModified: 0,
      resources: { R: record('r'), H: record('h'), G: { ...gRow.previousState!, properties: { TemplateURL: 'y' }, dependencies: ['H'] } },
      supersededResources: [listedRow('Q', record('q-old', ['H'])), listedRow('Q2', record('q2-old', ['R']))],
    };
    const stacks = {
      getState: vi.fn(async (name: string) =>
        name === 'P~C'
          ? { state: childState }
          : { state: { version: 10, stackName: name, region: 'us-east-1', outputs: {}, lastModified: 0, resources: { X: record('x') } } }
      ),
      loadRollbackJournal: vi.fn(async (name: string) => ({
        segments: [{ timestamp: 1, runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false, operations: name === 'P~C' ? ops : [op('X', 'CREATE', 'x')] }],
      })),
    };
    const shown = (await previewNestedChildRevert(stacks as never, 'P~C', 'us-east-1', 'r1', false)).join('\n');
    expect(/\bX\b/.test(shown)).toBe(withRuntime);
  });

  it("a custom resource's revert names the id it may move off and delete, completed or failed", async () => {
    const cr = { ...op('Z', 'UPDATE', 'z', { previousState: { ...record('z', [], 'old'), resourceType: 'Custom::Z' } }), resourceType: 'Custom::Z' } as CompletedOperation;
    const shown = await plan([cr], { Z: { ...record('z'), resourceType: 'Custom::Z' } }, []);
    expect(shown).toMatch(/- revert +Z\b[^\n]*the one it moves off is deleted/);
    const info: string[] = [];
    const failed = { logicalId: 'Z', changeType: 'UPDATE', resourceType: 'Custom::Z', provisionedBy: 'sdk', physicalId: 'z', attemptedProperties: {}, previousState: { ...record('z', [], 'old'), resourceType: 'Custom::Z' } };
    await printRollbackPlanSegments({
      journal: { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [{ timestamp: 1, operations: [], failedOperations: [failed], reason: 'no-rollback-failure', initialDeploy: false }] },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: { revertFailed: true },
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { Z: { ...record('z'), resourceType: 'Custom::Z' } },
      providerRegistry: {},
      region: 'us-east-1',
      setup: { stateBackend: {} },
      stackName: 'S',
      orphanLogicalIds: new Set(),
    } as never);
    expect(info.join('\n')).toMatch(/revert +Z\b[^\n]*FAILED update[^\n]*the one it moves off is deleted/);
  });

  it("a custom resource's update past a row decided at run time names the id its revert may delete", async () => {
    const runtimeR = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true, oldResourceMaySurvive: 'unconfirmed' });
    const cr = { ...op('Z', 'UPDATE', 'z', { previousState: { ...record('z', [], 'old'), resourceType: 'Custom::Z' } }), resourceType: 'Custom::Z' } as CompletedOperation;
    const shown = await plan([[cr], [runtimeR]], { R: record('r'), Z: { ...record('z'), resourceType: 'Custom::Z' } }, [listedRow('Q', record('q-old', ['R']))]);
    expect(shown).toMatch(/decided at run time\) Z\b[^\n]*delete a physical id it moves off/);
  });

  it('a listed copy a step save drops once a record holds it again reads nothing later', async () => {
    // Newest: Q's reversal puts its old copy back, so that step's save drops Q's listed row.
    const newest = [op('Q', 'UPDATE', 'q', { previousState: record('q-old', [], 'old'), wasReplaced: true })];
    // Middle: Q's CREATE of that copy deletes it; the row is not held by any record from here on.
    const middle = [op('Q', 'CREATE', 'q-old')];
    // Oldest: R's delete-first reversal meets no reader, since the row was dropped.
    const oldest = [op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true })];
    const state = { R: record('r'), Q: record('q') };
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const shown = await plan([oldest, middle, newest], state, listed);
    const deleted = await run([oldest, middle, newest], state, listed);
    expect(deleted).toContain('r');
    expect(planDeletes(shown, 'R')).toBe(true);
    expect(shown).not.toMatch(/keep +R\b/);
  });

  it("a step in the same segment that puts a listed copy's record back leaves that row reading nothing after", async () => {
    const ops = [
      op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true }),
      op('Q', 'UPDATE', 'q', { previousState: record('q-old', [], 'old'), wasReplaced: true }),
    ];
    const state = { R: record('r'), Q: record('q') };
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const shown = await plan(ops, state, listed);
    const deleted = await run(ops, state, listed);
    expect(deleted).toContain('r');
    expect(planDeletes(shown, 'R')).toBe(true);
  });

  it('a listed copy a record holds at the start is dropped, so it reads nothing once that record goes', async () => {
    // Newer: Q's CREATE deletes the copy; older: R's delete-first reversal.
    const ops = [
      [op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true })],
      [op('Q', 'CREATE', 'q-old')],
    ];
    const state = { R: record('r'), Q: record('q-old') };
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const shown = await plan(ops, state, listed);
    const deleted = await run(ops, state, listed);
    expect(deleted).toContain('r');
    expect(planDeletes(shown, 'R')).toBe(true);
  });

  it("a listed copy a record holds when the run starts reads nothing, even after a failed op's pass deletes that record", async () => {
    const failedQ = { logicalId: 'Q', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'q-old', attemptedProperties: { TopicName: 'q-old' } };
    const R = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true });
    const segment = { timestamp: 1, runId: 'r1', operations: [R], failedOperations: [failedQ], reason: 'no-rollback-failure', initialDeploy: false };
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [segment] },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: { revertFailed: true },
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { R: record('r'), Q: record('q-old') },
      listedCopies: [listedRow('Q', record('q-old', ['R']))],
      providerRegistry: {},
      region: 'us-east-1',
      setup: { stateBackend: {} },
      stackName: 'S',
      orphanLogicalIds: new Set(),
    } as never);
    expect(planDeletes(info.join('\n'), 'R')).toBe(true);
    // The nested child's plan reads its own record the same way.
    const child = (
      await previewNestedChildRevert(
        byName({
          'P~C': { resources: { R: record('r'), Q: record('q-old') }, segments: [segment], listed: [listedRow('Q', record('q-old', ['R']))] },
        }) as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      )
    ).join('\n');
    expect(child).not.toMatch(/keep +R\b/);
    expect(child).toMatch(/reverse-replace R\b[^\n]*delete new/);
  });

  it("a --revert-failed re-create of a deleted old custom resource (a type change) may land on a listed copy's id too", async () => {
    const failedX = { logicalId: 'X', changeType: 'UPDATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'x', attemptedProperties: {}, oldDeletedBeforeCreate: true, previousState: { ...record('x0', [], 'old'), resourceType: 'Custom::Q' } };
    const R = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true });
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [{ timestamp: 1, operations: [R], failedOperations: [failedX], reason: 'no-rollback-failure', initialDeploy: false }] },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: { revertFailed: true },
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { R: record('r'), X: record('x') },
      listedCopies: [listedRow('Q', { ...record('q-old', ['R']), resourceType: 'Custom::Q' })],
      providerRegistry: {},
      region: 'us-east-1',
      setup: { stateBackend: {} },
      stackName: 'S',
      orphanLogicalIds: new Set(),
    } as never);
    expect(planDeletes(info.join('\n'), 'R')).toBe(true);
  });

  it("a custom resource's --revert-failed revert may land on a listed copy's id too, of any type", async () => {
    const failedX = { logicalId: 'X', changeType: 'UPDATE', resourceType: 'Custom::Q', provisionedBy: 'sdk', physicalId: 'x', attemptedProperties: {}, previousState: { ...record('x', [], 'old'), resourceType: 'Custom::Q' } };
    const R = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true });
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [{ timestamp: 1, operations: [R], failedOperations: [failedX], reason: 'no-rollback-failure', initialDeploy: false }] },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: { revertFailed: true },
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { R: record('r'), X: { ...record('x'), resourceType: 'Custom::Q' } },
      listedCopies: [listedRow('Q', record('q-old', ['R']))],
      providerRegistry: {},
      region: 'us-east-1',
      setup: { stateBackend: {} },
      stackName: 'S',
      orphanLogicalIds: new Set(),
    } as never);
    expect(planDeletes(info.join('\n'), 'R')).toBe(true);
    const child = (
      await previewNestedChildRevert(
        byName({
          'P~C': {
            resources: { R: record('r'), X: { ...record('x'), resourceType: 'Custom::Q' } },
            segments: [{ timestamp: 1, runId: 'r1', operations: [R], failedOperations: [failedX], reason: 'no-rollback-failure', initialDeploy: false }],
            listed: [listedRow('Q', record('q-old', ['R']))],
          },
        }) as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      )
    ).join('\n');
    expect(child).not.toMatch(/keep +R\b/);
  });

  it("a custom resource's revert may land on a listed copy's id, which the run then drops: the plan keeps nothing for it", async () => {
    const X = { ...op('X', 'UPDATE', 'x', { previousState: { ...record('x', [], 'old'), resourceType: 'Custom::Q' } }), resourceType: 'Custom::Q' } as CompletedOperation;
    const R = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true });
    const shown = await plan([R, X], { R: record('r'), X: { ...record('x'), resourceType: 'Custom::Q' } }, [
      listedRow('Q', { ...record('q-old', ['R']), resourceType: 'Custom::Q' }),
    ]);
    expect(planDeletes(shown, 'R')).toBe(true);
  });

  it("a type change's reversal re-creates the old custom resource, which may land on a listed copy's id too", async () => {
    const X = op('X', 'UPDATE', 'x', { previousState: { ...record('x0', [], 'old'), resourceType: 'Custom::Q' }, wasReplaced: true });
    const R = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true });
    const shown = await plan([R, X], { R: record('r'), X: record('x') }, [listedRow('Q', { ...record('q-old', ['R']), resourceType: 'Custom::Q' })]);
    expect(planDeletes(shown, 'R')).toBe(true);
  });

  it("a split reversal's readers are asked again at its delete step, after a custom resource's revert may have dropped them", async () => {
    // X's old record reads R's old copy, so R's re-create runs before X's revert and its new copy's
    // delete after it; the run asks R's readers at that delete (replay-completed.ts).
    const R = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true });
    const X = { ...op('X', 'UPDATE', 'x', { previousState: { ...record('x', ['R'], 'old'), resourceType: 'Custom::Q' } }), resourceType: 'Custom::Q' } as CompletedOperation;
    const shown = await plan([R, X], { R: record('r'), X: { ...record('x'), resourceType: 'Custom::Q' } }, [listedRow('Q', record('q-old', ['R']))]);
    expect(shown).not.toMatch(/keep +R\b/);
    expect(planDeletes(shown, 'R')).toBe(true);
  });

  it("a reversal re-creating an old custom resource asks its readers again after the re-create, which may hold one", async () => {
    const R = op('R', 'UPDATE', 'r', { previousState: { ...record('r0', [], 'old'), resourceType: 'Custom::R' }, wasReplaced: true });
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const shown = await plan([R], { R: record('r'), Q: record('q') }, listed);
    expect(shown).not.toMatch(/keep +R\b/);
    expect(planDeletes(shown, 'R')).toBe(true);
    const child = (
      await previewNestedChildRevert(
        byName({ 'P~C': { resources: { R: record('r'), Q: record('q') }, segments: [{ timestamp: 1, runId: 'r1', operations: [R], failedOperations: [], reason: 'no-rollback-failure', initialDeploy: false }], listed } }) as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      )
    ).join('\n');
    expect(child).not.toMatch(/keep +R\b/);
  });

  // R's old copy is named q-old, the id of Q's listed copy: once re-created, R's record has that id,
  // and the run asks R's readers again. A copy of R's own type is held; another type's waits for it.
  it.each([
    ['of its own type holds that reader', TYPE, true],
    ['of another type leaves that reader waiting', 'Custom::Q', false],
  ])("a reversal's re-create landing on a listed reader's id %s, and the plan leaves it to the run", async (_what, resourceType, deletes) => {
    const R = op('R', 'UPDATE', 'r', { previousState: record('q-old', [], 'old'), wasReplaced: true });
    const state = { R: record('r'), Q: { ...record('q'), resourceType } };
    const listed = [listedRow('Q', { ...record('q-old', ['R']), resourceType })];
    const shown = await plan([R], state, listed);
    const deleted = await run([R], state, listed);
    expect(deleted.includes('r')).toBe(deletes);
    expect(shown).toMatch(/decided at run time; if not kept\) reverse-replace R\b/);
  });

  it('a name resolving a dynamic reference may land on any listed id, so the plan keeps nothing after it', async () => {
    const dynamic = (id: string, refs: string[] = []): ResourceState => ({ ...record(id, refs, 'old'), properties: { TopicName: '{{resolve:ssm:/group}}', Tag: 'old' } });
    const R = op('R', 'UPDATE', 'r', { previousState: dynamic('r0'), wasReplaced: true });
    const listed = [listedRow('Q', record('q-old', ['R']))];
    expect(planDeletes(await plan([R], { R: record('r'), Q: record('q') }, listed), 'R')).toBe(true);
    // So does an in-place revert to such a name, read from the record it puts back.
    const X = op('X', 'UPDATE', 'x', { previousState: dynamic('x') });
    const Rd = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true });
    expect(planDeletes(await plan([Rd, X], { R: record('r'), X: record('x'), Q: record('q') }, listed), 'R')).toBe(true);
    // A failed op's re-create by such a name drops the row before a later delete-first reversal.
    const failedX = { logicalId: 'X', changeType: 'UPDATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'x', attemptedProperties: {}, oldDeletedBeforeCreate: true, previousState: dynamic('x0') };
    const D = op('D', 'UPDATE', 'd', { previousState: record('d0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true });
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [{ timestamp: 1, operations: [D], failedOperations: [failedX], reason: 'no-rollback-failure', initialDeploy: false }] },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: { revertFailed: true },
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { D: record('d'), X: record('x'), Q: record('q') },
      listedCopies: [listedRow('Q', record('q-old', ['D']))],
      providerRegistry: {},
      region: 'us-east-1',
      setup: { stateBackend: {} },
      stackName: 'S',
      orphanLogicalIds: new Set(),
    } as never);
    expect(planDeletes(info.join('\n'), 'D')).toBe(true);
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

describe("the plan's inputs to the shared verdicts (#9446)", () => {
  const holds = (
    ops: CompletedOperation[],
    view: Record<string, ResourceState>,
    listed: SupersededResourceRecord[] = [],
    extra: { journalOps?: CompletedOperation[]; orphanLogicalIds?: Set<string> } = {}
  ): Record<string, string> => {
    const orphans = extra.orphanLogicalIds ?? new Set<string>();
    const plan = planRollback(ops, view, orphans);
    const out = predictHolds({
      plan,
      view,
      listed: [...listed],
      journalOps: extra.journalOps ?? ops,
      failedOps: [],
      orphanLogicalIds: orphans,
      nested: false,
    });
    return Object.fromEntries(plan.map((item) => [item.op.logicalId, out.get(item) ?? item.action]));
  };
  const reversal = (id: string, extra: Record<string, unknown> = {}) =>
    op(id, 'UPDATE', id.toLowerCase(), { previousState: record(`${id.toLowerCase()}0`, [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true, ...extra });

  it('a created resource an unreverted failed update reads is held; with --revert-failed, the run decides', () => {
    const created = op('T', 'CREATE', 't');
    const view = { T: record('t'), X: record('x', [], 'old') };
    const x = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: (record('x') as { resourceType: string }).resourceType,
      physicalId: 'x',
      previousState: record('x', [], 'old'),
      attemptedProperties: { Value: 't' },
      acceptedWrite: true,
      reads: ['T'],
    } as unknown as FailedOperation;
    const plan = planRollback([created], view, new Set());
    const base = { plan, view, listed: [], journalOps: [created], failedOps: [x], orphanLogicalIds: new Set<string>(), nested: false };
    expect(predictHolds(base).get(plan[0]!)).toBe('held');
    expect(predictHolds({ ...base, revertFailed: true }).get(plan[0]!)).toBe('runtime');
    expect(predictHolds({ ...base, failedOps: [{ ...x, acceptedWrite: undefined }] }).get(plan[0]!)).toBeUndefined();
  });

  it('an IAM user while a held key row is listed is decided at run time', () => {
    const user = { ...reversal('U'), resourceType: 'AWS::IAM::User' } as CompletedOperation;
    const view = { U: { ...record('u'), resourceType: 'AWS::IAM::User' } };
    const row = { ...listedRow('K', record('k', ['U'])), heldForCredentialReaders: { readers: [] } } as never;
    expect(holds([user], view, [row]).U).toBe('runtime');
  });

  it('a reversal re-creating a resource whose id AWS mints is decided at run time: its new id may hold a reader', () => {
    const td = (id: string, tag = 'new'): ResourceState => ({ ...record(id, [], tag), resourceType: 'AWS::ECS::TaskDefinition' });
    const R = { ...op('R', 'UPDATE', 'td:2', { previousState: td('td:1', 'old'), wasReplaced: true }), resourceType: 'AWS::ECS::TaskDefinition' } as CompletedOperation;
    const listed = [listedRow('Q', record('q-old', ['R']))];
    expect(holds([R], { R: td('td:2'), Q: record('q') }, listed).R).toBe('runtime');
  });

  it("from the run's first write, a listed reader is the run's to decide: its id may hold the reader", () => {
    const listed = [listedRow('Q', record('q-old', ['R']))];
    const view = { R: record('r'), Q: record('q'), X: record('x') };
    // No write before: the held reversal is planned as held.
    expect(holds([reversal('R')], view, listed).R).toBe('held');
    // An in-place revert or a reversal before it writes.
    const revertX = op('X', 'UPDATE', 'x', { previousState: record('x', [], 'old') });
    expect(holds([reversal('R'), revertX], view, listed).R).toBe('runtime');
    expect(holds([reversal('R'), reversal('X')], view, listed).R).toBe('runtime');
    // A reversal decided at run time may write too.
    expect(holds([reversal('R'), reversal('X', { oldResourceMaySurvive: 'unconfirmed' })], view, listed).R).toBe('runtime');
    // A re-adopt and a step already done re-point their readers too.
    expect(holds([reversal('R'), reversal('X', { oldDeletedBeforeCreate: false, oldResourceRetained: true })], view, listed).R).toBe('runtime');
    const done = op('X', 'UPDATE', 'x', { previousState: record('x', [], 'old') });
    const doneView = { ...view, X: record('x', [], 'old') };
    const doneHolds = holds([reversal('R'), done], doneView, listed);
    expect(planRollback([done], doneView, new Set())[0]!.action).toBe('skip-already-done');
    expect(doneHolds.R).toBe('runtime');
    // A policy restore may re-create an AppSync schema's lost resolvers (replay-lost-resolvers.ts).
    const policies = op('X', 'UPDATE', 'x', { previousState: { ...record('x', [], 'old'), deletionPolicy: 'Retain' } });
    const policiesView = { ...view, X: record('x', [], 'old') };
    expect(planRollback([policies], policiesView, new Set())[0]!.action).toBe('restore-policies');
    expect(holds([reversal('R'), policies], policiesView, listed).R).toBe('runtime');
    // A held reversal still re-points its readers (replay-completed.ts `repointReaders`).
    const xListed = [...listed, listedRow('P', record('p-old', ['X']))];
    expect(holds([reversal('R'), reversal('X')], { ...view, P: record('p') }, xListed)).toMatchObject({ X: 'held', R: 'runtime' });
    // A failed-op pass or an earlier segment that wrote, through the shared box.
    const plan = planRollback([reversal('R')], view, new Set());
    const out = predictHolds({ plan, view, listed: [...listed], journalOps: [], failedOps: [], orphanLogicalIds: new Set(), nested: false, wrote: { value: true } });
    expect(out.get(plan[0]!)).toBe('runtime');
    // A created resource's delete writes nothing that a listed copy's id could meet.
    const untouched = { value: false };
    predictHolds({ plan: planRollback([op('C', 'CREATE', 'c')], { C: record('c') }, new Set()), view: { C: record('c') }, listed: [], journalOps: [], failedOps: [], orphanLogicalIds: new Set(), nested: false, wrote: untouched });
    expect(untouched.value).toBe(false);
    const box = { value: false };
    predictHolds({ plan: planRollback([revertX], view, new Set()), view, listed: [], journalOps: [], failedOps: [], orphanLogicalIds: new Set(), nested: false, wrote: box });
    expect(box.value).toBe(true);
  });

  it("a nested child's plan leaves what an unreverted failed update reads to the run, which replays it", async () => {
    const x = {
      logicalId: 'X', changeType: 'UPDATE', resourceType: (record('x') as { resourceType: string }).resourceType,
      physicalId: 'x', previousState: record('x', [], 'old'), attemptedProperties: { Value: 't' }, acceptedWrite: true, reads: ['T'],
    };
    const backend = byName({
      'P~C': {
        resources: { T: record('t'), X: record('x', [], 'old') },
        segments: [{ timestamp: 1, runId: 'r1', operations: [op('T', 'CREATE', 't')], failedOperations: [x], reason: 'no-rollback-failure', initialDeploy: false }],
      },
    }) as never;
    const shown = (await previewNestedChildRevert(backend, 'P~C', 'us-east-1', 'r1', false)).join('\n');
    expect(shown).not.toMatch(/keep +T\b/);
  });

  it("a nested child's write in a newer parent run leaves its readers to the run in an older one", async () => {
    const X = op('X', 'UPDATE', 'x', { previousState: record('x', [], 'old') });
    const segment = (runId: string, timestamp: number, operations: CompletedOperation[]) => ({ timestamp, runId, operations, failedOperations: [], reason: 'no-rollback-failure', initialDeploy: false });
    const backend = byName({
      'P~C': {
        resources: { R: record('r'), Q: record('q'), X: record('x') },
        segments: [segment('r1', 1, [reversal('R')]), segment('r2', 2, [X])],
        listed: [listedRow('Q', record('q-old', ['R']))],
      },
    }) as never;
    const views = new Map();
    const moves = new Map();
    await previewNestedChildRevert(backend, 'P~C', 'us-east-1', 'r2', false, views, moves);
    const older = (await previewNestedChildRevert(backend, 'P~C', 'us-east-1', 'r1', false, views, moves)).join('\n');
    expect(older).not.toMatch(/keep +R\b/);
    // Without that newer write, the held reversal is planned as held.
    const alone = (await previewNestedChildRevert(backend, 'P~C', 'us-east-1', 'r1', false)).join('\n');
    expect(alone).toMatch(/keep +R\b/);
  });

  it("a failed-op pass writes unless it only deletes or orphans failed creates: a skip sweeps what it moved", () => {
    const item = (action: string) => ({ action }) as never;
    expect(writesUnknownIds([item('revert-failed-update')])).toBe(true);
    expect(writesUnknownIds([item('recreate-failed-replaced-deleted')])).toBe(true);
    expect(writesUnknownIds([item('skip-failed-noop')])).toBe(true);
    expect(writesUnknownIds([item('delete-failed-create'), item('delete-failed-create-with-final-snapshot')])).toBe(false);
    expect(writesUnknownIds([item('orphan-failed-create-retain')])).toBe(false);
  });

  it('an --orphan reader refuses the reversal of the copy it reads (a transient holder)', () => {
    const view = { R: record('r'), O: record('o', ['R']) };
    const ops = [reversal('R'), op('O', 'UPDATE', 'o', { previousState: record('o', ['R'], 'old') })];
    expect(holds(ops, view, [], { orphanLogicalIds: new Set(['O']) }).R).toBe('in-use');
  });

  it('a delete-first reversal naming an old copy that may still exist is decided at run time (#10046)', () => {
    const replacedP = (mark?: string) =>
      op('P', 'UPDATE', 'p', { previousState: record('p0', [], 'old'), wasReplaced: true, oldResourceRetained: false, ...(mark && { oldResourceMaySurvive: mark }) });
    const previousState = { ...record('r0', [], 'old'), properties: { TopicName: 'r0', Parent: 'p0' } };
    const view = { P: record('p'), R: record('r'), F: record('f', ['R']), O: record('o', ['F']) };
    // F's reversal is refused (an --orphan reader), and its record keeps reading R.
    const ops = (mark?: string) => [
      replacedP(mark),
      reversal('R', { previousState, oldDeletedBeforeCreate: true }),
      reversal('F'),
      op('O', 'UPDATE', 'o', { previousState: record('o', ['F'], 'old') }),
    ];
    const held = (mark?: string) => holds(ops(mark), view, [], { orphanLogicalIds: new Set(['O']) });
    expect(held('deferred')).toMatchObject({ F: 'in-use', R: 'runtime' });
    expect(held().R).not.toBe('runtime');
    expect(held('unconfirmed').R).toBe(held().R);
  });

  it('what depends on a row decided at run time is decided then too', () => {
    const view = { R: record('r'), D: record('d', ['R']) };
    const ops = [
      reversal('R', { oldResourceMaySurvive: 'unconfirmed' }),
      op('D', 'UPDATE', 'd', { previousState: record('d', ['R'], 'old') }),
    ];
    expect(holds(ops, view)).toMatchObject({ R: 'runtime', D: 'runtime' });
  });

  it('a skipped replacement holds the restores that depend on it; a refused one fails them', () => {
    const view = { R: record('r-other'), D: record('d', ['R']) };
    const dep = op('D', 'UPDATE', 'd', { previousState: record('d', ['R'], 'old') });
    // R's record names another copy: skip-mismatch, so R stays unrestored.
    expect(holds([reversal('R'), dep], view).D).toBe('held');
    // An --orphan reader refuses R's reversal: D behind it fails too.
    const orphanView = { R: record('r'), D: record('d', ['R']), O: record('o', ['R']) };
    const orphan = op('O', 'UPDATE', 'o', { previousState: record('o', ['R'], 'old') });
    expect(holds([reversal('R'), dep, orphan], orphanView, [], { orphanLogicalIds: new Set(['O']) })).toMatchObject({
      R: 'in-use',
      D: 'in-use',
    });
  });

  it('a revert whose listed reader is decided at run time is planned as a revert', () => {
    const qCleanup = {
      ...op('Q', 'UPDATE', 'q', { previousState: { ...record('q-old', ['D'], 'old'), resourceType: 'Custom::Q' }, wasReplaced: true, oldPhysicalIdLeftForCleanup: true }),
      resourceType: 'Custom::Q',
    } as CompletedOperation;
    const view = { D: record('d'), Q: { ...record('q'), resourceType: 'Custom::Q' } };
    const listed = [listedRow('Q', { ...record('q-old', ['D']), resourceType: 'Custom::Q' })];
    const inPlace = op('D', 'UPDATE', 'd', { previousState: record('d', [], 'old') });
    expect(holds([inPlace, qCleanup], view, listed).D).toBe('revert');
  });
});
