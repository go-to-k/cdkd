/**
 * Property twin of CdkdMovedIdCleanup.tla's NoReaderOnDeletedId and NoDeleteUnderReader for K
 * (#9651): over every leave-live route a reader takes, and the replacement's order, the rollback
 * never deletes the moved-off id or the new copy a copy it left live still reads.
 */

import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { ResourceUpdateResult } from '../../../src/types/resource.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const CR = 'Custom::Thing';
const SSM = 'AWS::SSM::Parameter';
const S3 = 'AWS::S3::Bucket';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

const rec = (
  physicalId: string,
  properties: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): ResourceState => ({
  physicalId,
  resourceType: CR,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  ...extra,
});

function update(
  logicalId: string,
  type: string,
  old: ResourceState,
  current: ResourceState,
  extra: Partial<CompletedOperation> = {}
): CompletedOperation {
  return {
    logicalId,
    changeType: 'UPDATE',
    resourceType: type,
    provisionedBy: 'sdk',
    physicalId: current.physicalId,
    properties: current.properties,
    previousState: old,
    previousResourceType: type,
    oldResourceRetained: false,
    oldDeletedBeforeCreate: false,
    wasReplaced: true,
    ...extra,
  };
}

type Route = 'retain-create' | 'retained-moved-off' | 'failed-new-bucket' | 'failed-moved-off';

interface Case {
  route: Route;
  deleteFirst: boolean;
  noEcho: boolean;
}

/** Builds the segment, the state, and the id that must survive with its reader. */
function build(c: Case): {
  ops: CompletedOperation[];
  state: Record<string, ResourceState>;
  watched: string;
  failing: Set<string>;
  reverted: Map<string, string>;
} {
  const failing = new Set<string>();
  const reverted = new Map<string, string>();
  const crProps = (up: string) => ({ ServiceToken: TOKEN, Up: up });
  const noEcho = c.noEcho ? { noEchoLeaves: [['Secret']] } : {};
  if (c.route === 'retain-create' || c.route === 'retained-moved-off') {
    const x = update(
      'X',
      SSM,
      rec('x-old', { Value: 'a' }, { resourceType: SSM }),
      rec('x-new', { Value: 'b' }, { resourceType: SSM }),
      { oldDeletedBeforeCreate: c.deleteFirst && c.route === 'retain-create' }
    );
    const state: Record<string, ResourceState> = {
      X: rec('x-new', { Value: 'b' }, { resourceType: SSM }),
    };
    if (c.route === 'retain-create') {
      state['L'] = rec('/app/l', { Value: 'x-new' }, {
        resourceType: SSM,
        dependencies: ['X'],
        deletionPolicy: 'Retain',
      });
      const created: CompletedOperation = {
        logicalId: 'L',
        changeType: 'CREATE',
        resourceType: SSM,
        provisionedBy: 'sdk',
        physicalId: '/app/l',
        properties: { Value: 'x-new' },
      };
      return { ops: [x, created], state, watched: 'X x-new', failing, reverted };
    }
    reverted.set('L', 'l-1');
    state['L'] = rec('l-2', crProps('x-new'), {
      dependencies: ['X'],
      updateReplacePolicy: 'Retain',
      ...noEcho,
    });
    const moved = update(
      'L',
      CR,
      rec('l-1', crProps('x-old'), { dependencies: ['X'] }),
      state['L'],
      { oldPhysicalIdLeftForCleanup: true }
    );
    return { ops: [x, moved], state, watched: 'X x-new', failing, reverted };
  }
  reverted.set('Res', 'name-1');
  const res = update('Res', CR, rec('name-1', crProps('-')), rec('name-2', crProps('-')), {
    oldPhysicalIdLeftForCleanup: true,
  });
  const state: Record<string, ResourceState> = { Res: rec('name-2', crProps('-')) };
  if (c.route === 'failed-new-bucket') {
    failing.add('B b-new');
    state['B'] = rec('b-new', { Logging: 'name-2' }, { resourceType: S3, dependencies: ['Res'] });
    const b = update(
      'B',
      S3,
      rec('b-old', { Logging: 'name-1' }, { resourceType: S3, dependencies: ['Res'] }),
      state['B']
    );
    return { ops: [res, b], state, watched: 'Res name-2', failing, reverted };
  }
  reverted.set('L', 'l-1');
  failing.add('L l-2');
  state['L'] = rec('l-2', crProps('name-2'), { dependencies: ['Res'], ...noEcho });
  const moved = update('L', CR, rec('l-1', crProps('name-1'), { dependencies: ['Res'] }), state['L'], {
    oldPhysicalIdLeftForCleanup: true,
  });
  return { ops: [res, moved], state, watched: 'Res name-2', failing, reverted };
}

async function run(c: Case): Promise<{ calls: string[]; watched: string }> {
  const { ops, state, watched, failing, reverted } = build(c);
  const calls: string[] = [];
  const provider = {
    create: vi.fn(async (logicalId: string) => {
      calls.push(`create ${logicalId}`);
      return { physicalId: `${logicalId.toLowerCase()}-old`, attributes: {} };
    }),
    update: vi.fn(async (logicalId: string, physicalId: string): Promise<ResourceUpdateResult> => {
      const back = reverted.get(logicalId);
      if (back === undefined) return { physicalId, wasReplaced: false };
      return { physicalId: back, wasReplaced: true, oldPhysicalIdLeftForCleanup: true };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      calls.push(`delete ${logicalId} ${physicalId}`);
      if (failing.has(`${logicalId} ${physicalId}`)) throw new Error('BucketNotEmpty');
      return undefined;
    }),
  };
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  await replayRollback(ops, state, 'S', ctx, segmentCleanupOptions(true, {}));
  return { calls, watched };
}

describe('a copy the rollback leaves live keeps what it reads (property, #9651)', () => {
  it('never deletes the id or copy a left-live copy reads', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          route: fc.constantFrom<Route>(
            'retain-create',
            'retained-moved-off',
            'failed-new-bucket',
            'failed-moved-off'
          ),
          deleteFirst: fc.boolean(),
          noEcho: fc.boolean(),
        }),
        async (c) => {
          const { calls, watched } = await run(c);
          expect(calls).not.toContain(`delete ${watched}`);
        }
      ),
      { numRuns: 40 }
    );
  });
});
