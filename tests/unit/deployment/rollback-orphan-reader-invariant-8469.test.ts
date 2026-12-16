/**
 * go-to-k/cdkd#8469, the class check: over every arm of the completed-op
 * replay that removes a copy (a created resource's delete, a reversal's
 * delete of its new copy run inline or deferred, a re-adopt's delete of the
 * new copy), with each kind of reader (an UPDATE, a CREATE) and every subset
 * of those readers passed to `--orphan`:
 *
 * - no copy an orphaned reader's record names is deleted;
 * - with no reader orphaned, the copy IS deleted (the shape reaches the
 *   delete, so the first assertion is not vacuous).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { orphanReaders } from '../../../src/deployment/rollback-executor/plan.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const ROLE = 'AWS::IAM::Role';
const MANAGED = 'AWS::IAM::ManagedPolicy';
const OLD = 'App-Target-7b29ef5fc296';
const NEW = 'App-Target-gen2-0a1b2c3d4e5f';
const DOC = { Version: '2012-10-17', Statement: [] };

const rec = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = []
): ResourceState => ({ physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' });

type TargetKind = 'created' | 'reversal' | 'readopt' | 'unrecordable' | 'delete-first';
type ReaderKind = 'update' | 'create';

/** Readers: `R0..` each naming `Target`; the copy removed is `NEW`. */
function shape(target: TargetKind, readers: readonly ReaderKind[]) {
  const ops: CompletedOperation[] = [];
  const state: Record<string, ResourceState> = {};
  if (target === 'created') {
    ops.push({ logicalId: 'Target', changeType: 'CREATE', resourceType: ROLE, physicalId: NEW, provisionedBy: 'sdk' } as CompletedOperation);
  } else {
    ops.push({
      logicalId: 'Target',
      changeType: 'UPDATE',
      resourceType: ROLE,
      provisionedBy: 'sdk',
      physicalId: NEW,
      previousState: rec(OLD, ROLE, { AssumeRolePolicyDocument: DOC }),
      oldResourceRetained: target === 'readopt',
      ...(target === 'delete-first' && { oldDeletedBeforeCreate: true }),
    } as CompletedOperation);
  }
  state['Target'] = rec(NEW, ROLE, { AssumeRolePolicyDocument: DOC });
  // A NoEcho mask: no superseded record can hold the new copy.
  if (target === 'unrecordable') state['Target'] = { ...state['Target'], noEchoLeaves: [['Secret']] } as ResourceState;
  readers.forEach((kind, i) => {
    const id = `R${i}`;
    const arn = `arn:aws:iam::111122223333:policy/R${i}`;
    ops.push(
      kind === 'create'
        ? ({ logicalId: id, changeType: 'CREATE', resourceType: MANAGED, physicalId: arn, provisionedBy: 'sdk' } as CompletedOperation)
        : ({
            logicalId: id,
            changeType: 'UPDATE',
            resourceType: MANAGED,
            provisionedBy: 'sdk',
            physicalId: arn,
            previousState: rec(arn, MANAGED, { PolicyDocument: DOC, Roles: [OLD] }, ['Target']),
          } as CompletedOperation)
    );
    state[id] = rec(arn, MANAGED, { PolicyDocument: DOC, Roles: [NEW] }, ['Target']);
  });
  return { ops, state };
}

function harness() {
  const deleted: string[] = [];
  const provider = {
    create: vi.fn(async () => ({ physicalId: OLD, attributes: {} })),
    update: vi.fn(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false })),
    delete: vi.fn(async (_l: string, physicalId: string) => {
      deleted.push(physicalId);
    }),
  };
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
  } as unknown as RollbackExecutorContext;
  return { deleted, ctx, recording: { onSuperseded: vi.fn(), onSupersededSettled: vi.fn() } };
}

const READER_SETS: Record<TargetKind, ReaderKind[][]> = {
  // A CREATE reader of a replacement's new copy is not a shape a deploy
  // makes (a created resource reads what the same deploy left), but it costs
  // nothing to cover.
  created: [['update'], ['create'], ['update', 'update'], ['update', 'create']],
  reversal: [['update'], ['update', 'update'], ['update', 'create']],
  readopt: [['update'], ['update', 'update']],
  unrecordable: [['update'], ['update', 'update']],
  'delete-first': [['update'], ['update', 'update']],
};

const cases: Array<{
  name: string;
  target: TargetKind;
  readers: ReaderKind[];
  orphaned: string[];
  segments: boolean;
}> = [];
for (const target of Object.keys(READER_SETS) as TargetKind[]) {
  for (const readers of READER_SETS[target]) {
    for (let mask = 0; mask < 1 << readers.length; mask++) {
      const orphaned = readers.map((_k, i) => `R${i}`).filter((_id, i) => (mask & (1 << i)) !== 0);
      // The readers in a newer journal segment than the copy, too (one
      // `cdkd rollback` replays both, newest first).
      for (const segments of target === 'created' ? [false, true] : [false]) {
        cases.push({
          name: `${target} read by [${readers.join(', ')}]${segments ? ' in a newer segment' : ''}, --orphan [${orphaned.join(', ')}]`,
          target,
          readers,
          orphaned,
          segments,
        });
      }
    }
  }
}

describe('no copy an --orphan-ed reader names is deleted (#8469 class check)', () => {
  it('enumerates every arm with and without an orphaned reader', () => {
    expect(cases.filter((c) => c.orphaned.length > 0).length).toBeGreaterThanOrEqual(35);
    for (const target of Object.keys(READER_SETS)) {
      expect(cases.some((c) => c.target === target && c.orphaned.length === 0)).toBe(true);
      expect(cases.some((c) => c.target === target && c.orphaned.length > 0)).toBe(true);
    }
  });

  for (const c of cases) {
    it(c.name, async () => {
      const h = harness();
      const { ops, state } = shape(c.target, c.readers);
      // A CREATE reader the rollback deletes (not orphaned) moves off the copy
      // by going away; an UPDATE reader not orphaned reverts onto `OLD`.
      const orphanLogicalIds = new Set(c.orphaned);
      if (c.segments) {
        const [targetOp, ...readerOps] = ops;
        const segments = [{ operations: [targetOp!] }, { operations: readerOps }];
        const orphanedReaders = orphanReaders(segments, state, orphanLogicalIds);
        for (const seg of [...segments].reverse()) {
          await replayRollback(seg.operations, state, 'S', h.ctx, {
            orphanLogicalIds,
            orphanedReaders,
            ...h.recording,
          });
        }
      } else {
        await replayRollback(ops, state, 'S', h.ctx, { orphanLogicalIds, ...h.recording });
      }
      if (c.orphaned.length > 0) {
        expect(h.deleted).not.toContain(NEW);
      } else {
        expect(h.deleted).toContain(NEW);
      }
    });
  }
});
