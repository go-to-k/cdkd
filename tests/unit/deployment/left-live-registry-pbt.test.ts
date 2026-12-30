/**
 * Property twin of CdkdMovedIdCleanup.tla's NoDeleteUnderReader (#9651): over the routes that
 * leave a copy live with no record (a failed unlistable delete, an unlisted moved-off id kept for
 * a reader) and whether the replaced copy can be listed, a replacement's new copy is deleted
 * exactly when no such copy reads it.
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

type Route = 'failed-new-bucket' | 'queued-moved-off';

interface Case {
  route: Route;
  /** An X that no entry can list (NoEcho) takes the deferred delete with no keep. */
  unlistable: boolean;
  /** Whether a no-reader control replaces the reader: X's new copy must then go. */
  reader: boolean;
}

/** X is replaced; a copy the rollback leaves live and records nowhere reads X's new copy. */
function build(c: Case): {
  ops: CompletedOperation[];
  state: Record<string, ResourceState>;
  watched: string;
  reached: string;
  failing: Set<string>;
  reverted: Map<string, string>;
} {
  const failing = new Set<string>();
  const reverted = new Map<string, string>();
  const crProps = (up: string) => ({ ServiceToken: TOKEN, Up: up });
  const xExtra = c.unlistable ? { noEchoLeaves: [['Secret']] } : {};
  const xType = c.unlistable ? CR : SSM;
  const x = update(
    'X',
    xType,
    rec('x-old', { V: 'a' }, { resourceType: xType, ...xExtra }),
    rec('x-new', { V: 'b' }, { resourceType: xType, ...xExtra })
  );
  const state: Record<string, ResourceState> = {
    X: rec('x-new', { V: 'b' }, { resourceType: xType, ...xExtra }),
  };
  const reads = c.reader ? 'x-new' : 'other';
  const deps = c.reader ? ['X'] : [];
  if (c.route === 'failed-new-bucket') {
    failing.add('B b-new');
    state['B'] = rec('b-new', { Logging: reads }, { resourceType: S3, dependencies: deps });
    const b = update(
      'B',
      S3,
      rec('b-old', { Logging: 'x-old' }, { resourceType: S3, dependencies: deps }),
      state['B']
    );
    return { ops: [x, b], state, watched: 'X x-new', reached: 'delete B b-new', failing, reverted };
  }
  // R, unlisted (NoEcho), moves off r-fwd, which reads X's new copy; R2's Retain-kept copy reads
  // r-fwd, so the cleanup keeps r-fwd live.
  reverted.set('R', 'r-1');
  reverted.set('R2', 'r2-1');
  state['R'] = rec('r-fwd', crProps(reads), { dependencies: deps, noEchoLeaves: [['Secret']] });
  state['R2'] = rec('r2-2', crProps('r-fwd'), { dependencies: ['R'], updateReplacePolicy: 'Retain' });
  const r = update('R', CR, rec('r-1', crProps('x-old'), { dependencies: deps }), state['R'], {
    oldPhysicalIdLeftForCleanup: true,
  });
  const r2 = update('R2', CR, rec('r2-1', crProps('r-1'), { dependencies: ['R'] }), state['R2'], {
    oldPhysicalIdLeftForCleanup: true,
  });
  return { ops: [x, r, r2], state, watched: 'X x-new', reached: 'restored R r-1', failing, reverted };
}

async function run(c: Case): Promise<{ calls: string[]; watched: string; reached: string }> {
  const { ops, state, watched, reached, failing, reverted } = build(c);
  const calls: string[] = [];
  const provider = {
    create: vi.fn(async (logicalId: string) => {
      calls.push(`create ${logicalId}`);
      return { physicalId: `${logicalId.toLowerCase()}-old`, attributes: {} };
    }),
    update: vi.fn(async (logicalId: string, physicalId: string): Promise<ResourceUpdateResult> => {
      calls.push(`update ${logicalId} ${physicalId}`);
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
  if (state['R']?.physicalId === 'r-1') calls.push('restored R r-1');
  return { calls, watched, reached };
}

describe('a copy the rollback leaves live keeps what it reads (property, #9651)', () => {
  it('deletes a new copy exactly when no unrecorded left-live copy reads it', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          route: fc.constantFrom<Route>('failed-new-bucket', 'queued-moved-off'),
          unlistable: fc.boolean(),
          reader: fc.boolean(),
        }),
        async (c) => {
          const { calls, watched, reached } = await run(c);
          expect(calls).toContain(reached);
          expect(calls.includes(`delete ${watched}`)).toBe(!c.reader);
        }
      ),
      { numRuns: 24 }
    );
  });
});
