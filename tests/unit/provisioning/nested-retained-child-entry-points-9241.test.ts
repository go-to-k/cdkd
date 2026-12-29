/**
 * go-to-k/cdkd#9241: every arm that lets a Retain-kept (or `--orphan`ed) nested row go moves its
 * child records to a stack of their own BEFORE the row leaves the parent's resources, and leaves
 * every other type's records alone. Driven per entry point over the row shapes.
 */
import { newMovedIdCleanupQueue } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { describe, it, expect, vi } from 'vite-plus/test';
import { provisionDelete } from '../../../src/deployment/deploy-engine/delete.js';
import { deleteStackResource } from '../../../src/cli/commands/destroy-runner/delete-resource.js';
import {
  replayOrphanFlag,
  replayOrphanRetain,
} from '../../../src/deployment/rollback-executor/replay-orphan-delete.js';
import { noteRetainedResource } from '../../../src/provisioning/providers/create-token-ledger.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
import { retainedChildStackName } from '../../../src/deployment/retained-nested-child.js';
import type { ResourceState } from '../../../src/types/state.js';
import {
  FakeDetachBackend,
  REGION,
  TABLE,
  NESTED_ROW,
  childRecord,
  NO_EXPORTS,
} from './_nested-detach-backend.js';

const NESTED = 'AWS::CloudFormation::Stack';
const ID = '0b9a1f4e-2c3d-4e5f-8a9b-0c1d2e3f4a5b';
const logger = (): Record<string, ReturnType<typeof vi.fn>> => ({
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
});

type Arm = (
  b: FakeDetachBackend,
  resources: Record<string, ResourceState>,
  logicalId: string
) => Promise<void>;

const arms: Record<string, Arm> = {
  'deploy removal (Retain)': async (b, resources, logicalId) => {
    await provisionDelete(
      {
        owner: {},
        options: {},
        stateBackend: b,
        stackRegion: REGION,
        logger: logger(),
      } as never,
      logicalId,
      { logicalId, changeType: 'DELETE', resourceType: resources[logicalId]!.resourceType } as never,
      resources,
      'P'
    );
  },
  'destroy (Retain)': async (b, resources, logicalId) => {
    const persisted = vi.fn();
    const nested = resources[logicalId]!.resourceType === NESTED;
    await deleteStackResource(
      {
        lock: { interrupted: false },
        state: { resources },
        ctx: { stateBackend: b },
        stackName: 'P',
        logger: logger(),
        result: { errorCount: 0, retainedCount: 0 },
        blockedBy: new Map(),
        blockedIds: [],
        blockDependenciesOf: vi.fn(),
        retainedForReadoption: [],
        startRetainedEarlierRead: vi.fn(),
        failedStateTargets: new Set(),
        stateTargetFor: (id: string) => id,
        remainingResources: resources,
        persistStateAfterDelete: persisted,
      } as never,
      logicalId,
      REGION
    );
    // A kept nested row leaves the surviving state at once.
    expect(persisted.mock.calls).toEqual(nested ? [[logicalId]] : []);
    // A row of another type is retained in place: only its record's persisted drop is elsewhere.
    if (resources[logicalId]?.resourceType !== NESTED) delete resources[logicalId];
  },
  'rollback of a CREATE (Retain)': async (b, resources, logicalId) => {
    await replayOrphanRetain(scopeOf(resources, logicalId) as never);
  },
  'rollback --orphan of a CREATE': async (b, resources, logicalId) => {
    await replayOrphanFlag(scopeOf(resources, logicalId) as never);
  },
  'noteRetainedResource (every other Retain arm)': async (b, resources, logicalId) => {
    const r = resources[logicalId]!;
    await noteRetainedResource(r.resourceType, logicalId, r.physicalId);
    delete resources[logicalId];
  },
};

function scopeOf(resources: Record<string, ResourceState>, logicalId: string) {
  return {
    op: {
      logicalId,
      changeType: 'CREATE',
      resourceType: resources[logicalId]!.resourceType,
      physicalId: resources[logicalId]!.physicalId,
    },
    stateResources: resources,
    stackName: 'P',
    ctx: { recordEvent: vi.fn() },
    result: { orphaned: [], rolledBackCreates: [] },
    logger: logger(),
    mask: (t: string) => t,
    movedIdCleanups: newMovedIdCleanupQueue({}),
  };
}

const shapes = [
  { name: 'nested row with a child', type: NESTED, child: true, grandchild: false },
  { name: 'nested row with a child and a grandchild', type: NESTED, child: true, grandchild: true },
  { name: 'nested row without a child record', type: NESTED, child: false, grandchild: false },
  { name: 'another type sharing the id', type: 'AWS::SQS::Queue', child: true, grandchild: false },
];

describe('Retain arms detach a nested row child (go-to-k/cdkd#9241)', () => {
  for (const [armName, arm] of Object.entries(arms)) {
    for (const shape of shapes) {
      it(`${armName}: ${shape.name}`, async () => {
        const b = new FakeDetachBackend();
        if (shape.child) {
          b.put(
            childRecord('P~A', shape.grandchild ? { ...TABLE, G: NESTED_ROW } : { ...TABLE }, {
              stackInstanceId: ID,
            })
          );
        }
        if (shape.grandchild) b.put(childRecord('P~A~G', { ...TABLE }));
        const resources: Record<string, ResourceState> = {
          A: {
            physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/P/A',
            resourceType: shape.type,
            properties: {},
            deletionPolicy: 'Retain',
          },
        };
        // The row must still be in the parent's resources while its child moves.
        const rowPresentAtMove: boolean[] = [];
        const del = b.deleteState.bind(b);
        b.deleteState = async (name, region) => {
          rowPresentAtMove.push(Object.hasOwn(resources, 'A'));
          await del(name, region);
        };
        const ctx = {
          stateBackend: b,
          parentStackName: 'P',
          parentRegion: REGION,
          exportIndexStore: NO_EXPORTS,
        } as unknown as NestedStackProviderContext;
        await withNestedStackContext(ctx, () => arm(b, resources, 'A'));

        expect(Object.hasOwn(resources, 'A')).toBe(false);
        const target = retainedChildStackName('P', 'A', REGION, ID);
        if (shape.type === NESTED && shape.child) {
          expect(b.read('P~A', REGION)).toBeUndefined();
          expect(b.read(target, REGION)!.resources['T']!.physicalId).toBe('kept-table');
          expect(b.read(target, REGION)!.parentStack).toBeUndefined();
          if (shape.grandchild) {
            expect(b.read('P~A~G', REGION)).toBeUndefined();
            expect(b.read(`${target}~G`, REGION)!.parentStack).toBe(target);
          }
          expect(rowPresentAtMove.length).toBeGreaterThan(0);
          expect(rowPresentAtMove.every(Boolean)).toBe(true);
        } else {
          expect(b.read(target, REGION)).toBeUndefined();
          expect(rowPresentAtMove).toEqual([]);
          if (shape.child) expect(b.read('P~A', REGION)).toBeDefined();
        }
      });
    }
  }
});

describe('destroy: a failed keep keeps the row (go-to-k/cdkd#9241)', () => {
  it('counts an error, blocks dependents and leaves the row and the child record', async () => {
    const b = new FakeDetachBackend();
    b.put(childRecord('P~A', { ...TABLE }, { stackInstanceId: ID }));
    b.failOn = (op) => op === 'saveState';
    const resources: Record<string, ResourceState> = {
      A: { physicalId: 'arn', resourceType: NESTED, properties: {}, deletionPolicy: 'Retain' },
    };
    const result = { errorCount: 0, retainedCount: 0 };
    const blockDependenciesOf = vi.fn();
    const persist = vi.fn();
    const failed = new Set<string>();
    const ctx = {
      stateBackend: b,
      parentStackName: 'P',
      parentRegion: REGION,
      exportIndexStore: NO_EXPORTS,
    } as unknown as NestedStackProviderContext;
    await withNestedStackContext(ctx, () =>
      deleteStackResource(
        {
          lock: { interrupted: false },
          state: { resources },
          ctx: { stateBackend: b },
          stackName: 'P',
          logger: logger(),
          result,
          blockedBy: new Map(),
          blockedIds: [],
          blockDependenciesOf,
          retainedForReadoption: [],
          startRetainedEarlierRead: vi.fn(),
          failedStateTargets: failed,
          stateTargetFor: (id: string) => id,
          remainingResources: resources,
          persistStateAfterDelete: persist,
        } as never,
        'A',
        REGION
      )
    );
    expect(result).toEqual({ errorCount: 1, retainedCount: 0 });
    expect(Object.hasOwn(resources, 'A')).toBe(true);
    expect(failed.has('A')).toBe(true);
    expect(blockDependenciesOf).toHaveBeenCalledWith('A', expect.stringContaining('keep failed'));
    expect(persist).not.toHaveBeenCalled();
    expect(b.read('P~A', REGION)).toBeDefined();
  });
});
