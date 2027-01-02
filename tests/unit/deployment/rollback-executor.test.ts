import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  addRecreatedCopies,
  replayMovesOf,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import {
  classifyRollbackOp,
  classifyFailedOp,
  planRollback,
  planFailedOps,
  replayRollback,
  replayFailedOperations,
  sortRollbackCreates,
  isReplacementOp,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { noteRunLink } from '../../../src/deployment/rollback-executor/recreated-copy-vouch.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { createPreDeleteFinalSnapshot } from '../../../src/provisioning/final-snapshot.js';
import { awsSdkError } from '../_aws-sdk-error.js';

// Single-attempt pass-through for withRetry so the reverse-replacement
// collision-retry tests do not sleep through the real 2-10s backoff schedule.
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return {
    ...actual,
    withRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
  };
});

// Only the AWS-touching pre-delete snapshot dispatcher is stubbed; the type
// sets / identifier builder / refusal factories stay REAL so the tests pin
// the actual routing matrix (issue #1358).
vi.mock('../../../src/provisioning/final-snapshot.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/final-snapshot.js')>();
  return {
    ...actual,
    createPreDeleteFinalSnapshot: vi.fn(async () => 'snap-1'),
  };
});
// go-to-k/cdkd#6047: the live read-replica read, stubbed so no case reaches a
// real RDS client (it answers a standalone instance).
vi.mock('../../../src/provisioning/providers/rds/read-replica.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/providers/rds/read-replica.js')>();
  return { ...actual, describeDBInstanceInRegion: vi.fn(async () => ({})) };
});

// The process-global the executor falls back to when the context pins no
// clients (`ctx.finalSnapshotClients ?? getAwsClients()`). Distinct object
// identity so the fallback and the pinned-clients cases cannot be confused
// for one another (issue #1363).
const processGlobalClients = { tag: 'process-global' };
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => processGlobalClients,
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: 'AWS::S3::Bucket',
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

/**
 * A record of the placeholder type `'T'`, for the ops below that use it. An
 * UPDATE op and its `previousState` carry the SAME type unless the resource's
 * `Type` changed (issue #2668), so a `'T'` op over an S3-bucket record would be
 * classified as a Type-change replacement rather than as the in-place op these
 * cases are about.
 */
function resT(overrides: Partial<ResourceState> = {}): ResourceState {
  return res({ resourceType: 'T', ...overrides });
}

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as RollbackExecutorContext['logger'];

function makeCtx(
  provider: {
    delete?: unknown;
    update?: unknown;
    create?: unknown;
    disableOuterRetry?: boolean;
  },
  // Defaulted rather than fixed (issue #2301): every other test in this file
  // wants the historical `us-east-1`, but a fence for a THREADED region cannot
  // use it -- `us-east-1` is also this repo's fallback region, so an assertion
  // against that literal passes just as well when the binding is replaced by
  // the constant. The two region-threading tests below pass a region no
  // default can produce.
  region = 'us-east-1'
): {
  ctx: RollbackExecutorContext;
  events: Array<{
    eventType: string;
    logicalId?: string;
    provisionedBy?: 'sdk' | 'cc-api';
    physicalId?: string;
    reason?: string;
  }>;
} {
  // `provisionedBy` is captured so the #1366 cases can assert the event
  // reports the route the delete actually took. `physicalId` / `reason` for
  // the issue #2598 survivor record — the orphan arms drop the state record,
  // so the event is the ONLY place their id survives.
  const events: Array<{
    eventType: string;
    logicalId?: string;
    provisionedBy?: 'sdk' | 'cc-api';
    physicalId?: string;
    reason?: string;
  }> = [];
  const ctx: RollbackExecutorContext = {
    region,
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: (e) =>
      events.push({
        eventType: e.eventType,
        logicalId: e.logicalId,
        provisionedBy: e.provisionedBy,
        physicalId: e.physicalId,
        reason: e.reason,
      }),
  };
  return { ctx, events };
}

describe('classifyRollbackOp', () => {
  it('CREATE present with matching physicalId + default policy → delete', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-B',
    };
    const state = { B: res({ physicalId: 'phys-B' }) };
    expect(classifyRollbackOp(op, state, new Set())).toBe('delete');
  });

  it('CREATE with Retain policy → orphan-retain', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-B',
    };
    const state = { B: res({ physicalId: 'phys-B', deletionPolicy: 'Retain' as const }) };
    expect(classifyRollbackOp(op, state, new Set())).toBe('orphan-retain');
  });

  it('CREATE with Snapshot policy → delete-with-final-snapshot (#1358, NOT orphan)', () => {
    const op: CompletedOperation = {
      logicalId: 'Db',
      changeType: 'CREATE',
      resourceType: 'AWS::RDS::DBInstance',
      physicalId: 'phys-db',
    };
    const state = {
      Db: res({
        physicalId: 'phys-db',
        resourceType: 'AWS::RDS::DBInstance',
        deletionPolicy: 'Snapshot' as const,
      }),
    };
    expect(classifyRollbackOp(op, state, new Set())).toBe('delete-with-final-snapshot');
  });

  it.each([
    ['a DBCluster', 'AWS::RDS::DBCluster', {}, 'delete-with-final-snapshot'],
    ['a standalone DBInstance', 'AWS::RDS::DBInstance', {}, 'delete-with-final-snapshot'],
    ['a cluster-member DBInstance', 'AWS::RDS::DBInstance', { DBClusterIdentifier: 'c1' }, 'delete'],
    ['an S3 bucket', 'AWS::S3::Bucket', {}, 'delete'],
  ])(
    'CREATE with NO policy on %s → the CloudFormation default (issue #4030)',
    (_label, resourceType, properties, expected) => {
      const op: CompletedOperation = {
        logicalId: 'Db',
        changeType: 'CREATE',
        resourceType,
        physicalId: 'phys-db',
      };
      const state = { Db: res({ physicalId: 'phys-db', resourceType, properties }) };
      expect(classifyRollbackOp(op, state, new Set())).toBe(expected);
    }
  );

  it('CREATE with RetainExceptOnCreate policy → delete (cleanup of failed create)', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-B',
    };
    const state = { B: res({ physicalId: 'phys-B', deletionPolicy: 'RetainExceptOnCreate' }) };
    expect(classifyRollbackOp(op, state, new Set())).toBe('delete');
  });

  it('CREATE absent from state → skip-already-done', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-B',
    };
    expect(classifyRollbackOp(op, {}, new Set())).toBe('skip-already-done');
  });

  it('CREATE with mismatched physicalId → skip-mismatch', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-old',
    };
    const state = { B: res({ physicalId: 'phys-new' }) };
    expect(classifyRollbackOp(op, state, new Set())).toBe('skip-mismatch');
  });

  it('UPDATE absent from state → skip-absent', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      previousState: res({ properties: { a: 1 } }),
    };
    expect(classifyRollbackOp(op, {}, new Set())).toBe('skip-absent');
  });

  it('UPDATE already reverted (props deep-equal) → skip-already-done', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-B',
      previousState: res({ physicalId: 'phys-B', properties: { a: 1 } }),
    };
    const state = { B: res({ physicalId: 'phys-B', properties: { a: 1 } }) };
    expect(classifyRollbackOp(op, state, new Set())).toBe('skip-already-done');
  });

  it('UPDATE with changed props → revert', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-B',
      previousState: res({ physicalId: 'phys-B', properties: { a: 1 } }),
    };
    const state = { B: res({ physicalId: 'phys-B', properties: { a: 2 } }) };
    expect(classifyRollbackOp(op, state, new Set())).toBe('revert');
  });

  it('DELETE → unrecoverable-delete', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'DELETE',
      resourceType: 'AWS::S3::Bucket',
    };
    expect(classifyRollbackOp(op, {}, new Set())).toBe('unrecoverable-delete');
  });

  it('--orphan wins over delete/revert → orphan-flag', () => {
    const create: CompletedOperation = {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-B',
    };
    const state = { B: res({ physicalId: 'phys-B' }) };
    expect(classifyRollbackOp(create, state, new Set(['B']))).toBe('orphan-flag');
  });

  it('replacement UPDATE → reverse-replacement (#1199), never deep-equal-skips', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-new',
      previousState: res({ physicalId: 'phys-old', properties: { a: 1 } }),
    };
    // Even if current props match previous, a replacement still attempts.
    const state = { B: res({ physicalId: 'phys-new', properties: { a: 1 } }) };
    expect(isReplacementOp(op)).toBe(true);
    expect(classifyRollbackOp(op, state, new Set())).toBe('reverse-replacement');
  });

  it('replacement with UpdateReplacePolicy: Retain on previousState → readopt (LEGACY journal, #1199)', () => {
    // Renamed after review of issue #2603: since that change this shape is
    // reachable ONLY from a journal an older binary wrote. A current binary
    // stamps `oldResourceRetained` on every completed UPDATE, so the
    // previous-state read below is the `??` fallback, never the primary path.
    // The current-binary equivalents live in
    // `rollback-executor-retain-verdict-source.test.ts`.
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-new',
      previousState: res({
        physicalId: 'phys-old',
        properties: { a: 1 },
        updateReplacePolicy: 'Retain',
      }),
    };
    const state = { B: res({ physicalId: 'phys-new', properties: { a: 2 } }) };
    expect(classifyRollbackOp(op, state, new Set())).toBe('reverse-replacement-readopt');
  });

  it('replacement with Snapshot policy re-creates (NOT readopt — old was deleted)', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-new',
      previousState: res({
        physicalId: 'phys-old',
        properties: { a: 1 },
        updateReplacePolicy: 'Snapshot',
      }),
    };
    const state = { B: res({ physicalId: 'phys-new' }) };
    expect(classifyRollbackOp(op, state, new Set())).toBe('reverse-replacement');
  });

  it('replacement already reverted (state points at old physical id) → skip-already-done', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-new',
      previousState: res({ physicalId: 'phys-old', properties: { a: 1 } }),
    };
    const state = { B: res({ physicalId: 'phys-old', properties: { a: 1 } }) };
    expect(classifyRollbackOp(op, state, new Set())).toBe('skip-already-done');
  });

  it('replacement whose state id is neither old nor new → skip-mismatch', () => {
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-new',
      previousState: res({ physicalId: 'phys-old', properties: { a: 1 } }),
    };
    const state = { B: res({ physicalId: 'phys-even-newer', properties: { a: 2 } }) };
    expect(classifyRollbackOp(op, state, new Set())).toBe('skip-mismatch');
  });

  it('replacement re-run after an AUTO-NAMED reverse-replacement (fresh id, prev props) → skip-already-done on its saved evidence', () => {
    // A prior reverse-replacement re-created the old resource under a FRESH id and saved that in the
    // journal; equal properties alone are no evidence (#9446).
    const op: CompletedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-new',
      previousState: res({ physicalId: 'phys-old', properties: { a: 1 } }),
    };
    const state = { B: res({ physicalId: 'phys-old-recreated', properties: { a: 1 } }) };
    expect(classifyRollbackOp(op, state, new Set())).toBe('skip-mismatch');
    const moves: RevisionMoves = new Map();
    // An earlier run's link with no identity, on a type with none: the re-run skips (#9741).
    addRecreatedCopies(moves, { B: { 'phys-old': 'phys-old-recreated' } });
    expect(classifyRollbackOp(op, state, new Set(), replayMovesOf(moves))).toBe('skip-mismatch');
    // This run's own re-create.
    noteRunLink(moves, 'B', { from: 'phys-old', to: 'phys-old-recreated' });
    expect(classifyRollbackOp(op, state, new Set(), replayMovesOf(moves))).toBe('skip-already-done');
  });
});

describe('classifyFailedOp (#1198)', () => {
  it('failed DELETE → skip-failed-noop (resource still in place)', () => {
    const op: FailedOperation = {
      logicalId: 'B',
      changeType: 'DELETE',
      resourceType: 'AWS::S3::Bucket',
      previousState: res(),
      physicalId: 'phys',
    };
    expect(classifyFailedOp(op, { B: res() })).toBe('skip-failed-noop');
  });

  it('failed CREATE with no physical id → skip-failed-unknown', () => {
    const op: FailedOperation = {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
    };
    expect(classifyFailedOp(op, {})).toBe('skip-failed-unknown');
  });

  it('failed CREATE with matching state record → delete-failed-create', () => {
    const op: FailedOperation = {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-B',
    };
    expect(classifyFailedOp(op, { B: res({ physicalId: 'phys-B' }) })).toBe('delete-failed-create');
  });

  it('failed CREATE with recorded id already gone from state → skip-failed-noop', () => {
    const op: FailedOperation = {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-B',
    };
    expect(classifyFailedOp(op, {})).toBe('skip-failed-noop');
  });

  it('failed CREATE whose state record has a DIFFERENT physical id → skip-failed-mismatch (go-to-k/cdkd#4552)', () => {
    const op: FailedOperation = {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-B',
    };
    expect(classifyFailedOp(op, { B: res({ physicalId: 'phys-other' }) })).toBe(
      'skip-failed-mismatch'
    );
  });

  it('failed UPDATE with previousState → revert-failed-update', () => {
    const op: FailedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      previousState: res({ properties: { a: 1 } }),
      physicalId: 'phys-B',
      attemptedProperties: { a: 2 },
    };
    expect(classifyFailedOp(op, { B: res({ physicalId: 'phys-B' }) })).toBe('revert-failed-update');
  });

  it('failed UPDATE without previousState / state entry → skip-failed-absent', () => {
    const op: FailedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-B',
    };
    expect(classifyFailedOp(op, { B: res() })).toBe('skip-failed-absent');
    expect(
      classifyFailedOp({ ...op, previousState: res({ properties: { a: 1 } }) }, {})
    ).toBe('skip-failed-absent');
  });

  it('planFailedOps maps each failed op to its action', () => {
    const ops: FailedOperation[] = [
      { logicalId: 'U', changeType: 'UPDATE', resourceType: 'T', previousState: resT(), physicalId: 'p' },
      { logicalId: 'C', changeType: 'CREATE', resourceType: 'T' },
    ];
    const plan = planFailedOps(ops, { U: resT({ physicalId: 'p' }) });
    expect(plan.map((i) => i.action)).toEqual(['revert-failed-update', 'skip-failed-unknown']);
  });
});

describe('sortRollbackCreates', () => {
  it('deletes dependents before dependencies', () => {
    const ops: CompletedOperation[] = [
      { logicalId: 'Role', changeType: 'CREATE', resourceType: 'AWS::IAM::Role' },
      { logicalId: 'Policy', changeType: 'CREATE', resourceType: 'AWS::IAM::Policy' },
    ];
    const state = {
      Role: res({ dependencies: [] }),
      Policy: res({ dependencies: ['Role'] }),
    };
    const sorted = sortRollbackCreates(ops, state).map((o) => o.logicalId);
    expect(sorted.indexOf('Policy')).toBeLessThan(sorted.indexOf('Role'));
  });

  // go-to-k/cdkd#8608: no Ref links a band alarm to its anomaly detector, and
  // CloudWatch re-creates a detector deleted while the alarm exists.
  it('deletes a created band alarm before a created anomaly detector', () => {
    const ops: CompletedOperation[] = [
      { logicalId: 'Detector', changeType: 'CREATE', resourceType: 'AWS::CloudWatch::AnomalyDetector' },
      { logicalId: 'BandAlarm', changeType: 'CREATE', resourceType: 'AWS::CloudWatch::Alarm' },
    ];
    const state = {
      Detector: res({ resourceType: 'AWS::CloudWatch::AnomalyDetector' }),
      BandAlarm: res({
        resourceType: 'AWS::CloudWatch::Alarm',
        properties: {
          ThresholdMetricId: 'ad1',
          Metrics: [{ Id: 'ad1', Expression: 'ANOMALY_DETECTION_BAND(m1, 2)' }],
        },
      }),
    };
    // Both completion orders: the alarm's delete goes first either way.
    for (const order of [ops, [...ops].reverse()]) {
      expect(sortRollbackCreates(order, state).map((o) => o.logicalId)).toEqual([
        'BandAlarm',
        'Detector',
      ]);
    }
    expect(planRollback(ops, state).map((i) => i.op.logicalId)).toEqual(['BandAlarm', 'Detector']);
  });

  it('keeps a static alarm and a detector in completion order', () => {
    const ops: CompletedOperation[] = [
      { logicalId: 'Detector', changeType: 'CREATE', resourceType: 'AWS::CloudWatch::AnomalyDetector' },
      { logicalId: 'Static', changeType: 'CREATE', resourceType: 'AWS::CloudWatch::Alarm' },
    ];
    const state = {
      Detector: res({ resourceType: 'AWS::CloudWatch::AnomalyDetector' }),
      Static: res({ resourceType: 'AWS::CloudWatch::Alarm', properties: { Threshold: 1 } }),
    };
    expect(sortRollbackCreates(ops, state).map((o) => o.logicalId)).toEqual(['Detector', 'Static']);
  });
});

describe('planRollback ordering', () => {
  it('UPDATE/DELETE (reverse completion order) precede CREATE deletions', () => {
    const ops: CompletedOperation[] = [
      { logicalId: 'U1', changeType: 'UPDATE', resourceType: 'T', previousState: resT() },
      { logicalId: 'C1', changeType: 'CREATE', resourceType: 'T', physicalId: 'p' },
      { logicalId: 'U2', changeType: 'UPDATE', resourceType: 'T', previousState: resT() },
    ];
    const state = { U1: resT(), U2: resT(), C1: resT({ physicalId: 'p' }) };
    const order = planRollback(ops, state).map((i) => i.op.logicalId);
    // reverse completion → U2 before U1, then creates last
    expect(order).toEqual(['U2', 'U1', 'C1']);
  });
});

describe('replayRollback', () => {
  // `withRetry` is module-mocked ONCE for the file, so its call history
  // accumulates across tests in this block — and two tests below index into it
  // positionally (`calls[0]` = the initial create wrap, `calls.at(-1)` = the
  // post-delete re-create wrap). Clear it per test so those indices mean what
  // they say; without this, ANY new withRetry call site reached by an earlier
  // test in the block silently shifts `calls[0]` (which is exactly what issue
  // #1461's rollback-path retry wrapping did).
  beforeEach(() => {
    vi.mocked(withRetry).mockClear();
  });

  it('deletes a CREATE and removes it from state, emits SUCCEEDED', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, events } = makeCtx({ delete: del });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', physicalId: 'phys-B' },
    ];
    const state = { B: res({ physicalId: 'phys-B' }) };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(del).toHaveBeenCalledOnce();
    // Issue #4029: a plain CREATE rollback delete is governed by `Delete`.
    expect((del.mock.calls[0][4] as Record<string, unknown>)['deletionPolicy']).toBe('Delete');
    expect(state.B).toBeUndefined();
    expect(result.failures).toBe(0);
    const ok = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED');
    expect(ok).toBeDefined();
    // The negative half of the issue #2598 survivor record, on the arm that
    // DELETES. The two orphan arms publish `physicalId` / `reason` because a
    // live resource is left behind; here the resource is gone, so naming it
    // would point a cleanup pass at something deleted -- and for a
    // name-reusable type, possibly at somebody else's resource by then.
    // Without this the family had no negative at all: a later "publish the id
    // consistently" edit would have gone green.
    expect(ok!.physicalId).toBeUndefined();
    expect(ok!.reason).toBeUndefined();
  });

  it("the 'revert' arm hands the addressed record's attributes as recordedAttributes (issue #4051)", async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update });
    // The PREVIOUS record carries different attributes: the context must name
    // the record whose physicalId the call addresses (`current`).
    const prev = res({ physicalId: 'phys-B', properties: { a: 1 }, attributes: { RepositoryId: 'prev-id' }, acceptedCreateOnlyDrops: ['PrevDrop'] });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::S3::Bucket', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ physicalId: 'phys-B', properties: { a: 2 }, attributes: { RepositoryId: 'cur-id' }, acceptedCreateOnlyDrops: ['CurDrop'] }),
    };
    await replayRollback(ops, state, 'S', ctx);
    expect((update.mock.calls[0]![5] as { recordedAttributes?: unknown }).recordedAttributes).toEqual({
      RepositoryId: 'cur-id',
    });
    // go-to-k/cdkd#6104: and that record's accepted drops.
    expect(update.mock.calls[0]![5]).toHaveProperty('recordedCreateOnlyDrops', ['CurDrop']);
  });

  // go-to-k/cdkd#4225 flipped this from go-to-k/cdkd#4156's "handed no
  // predicate": the rollback's own claims are pinned end to end in
  // `rollback-executor-inline-policy-claims.test.ts`.
  it('go-to-k/cdkd#4225: a revert of an AWS::IAM::Policy UPDATE or CREATE is handed an inline-policy claim predicate', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'x' });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ update, delete: del });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'A',
        changeType: 'UPDATE',
        resourceType: 'AWS::IAM::Policy',
        physicalId: 'x',
        previousState: res({ physicalId: 'x', resourceType: 'AWS::IAM::Policy', properties: { Roles: ['r'] } }),
      },
      { logicalId: 'N', changeType: 'CREATE', resourceType: 'AWS::IAM::Policy', physicalId: 'n' },
    ];
    const state: Record<string, ResourceState> = {
      A: res({ physicalId: 'x', resourceType: 'AWS::IAM::Policy', properties: { Roles: ['r', 's'] } }),
      N: res({ physicalId: 'n', resourceType: 'AWS::IAM::Policy', properties: { PolicyName: 'n' } }),
    };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(update).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(1);
    const claimedOf = (ctx: unknown) => (ctx as { inlinePolicyClaimed?: unknown }).inlinePolicyClaimed;
    expect(claimedOf(update.mock.calls[0]![5])).toBeTypeOf('function');
    expect(claimedOf(del.mock.calls[0]![4])).toBeTypeOf('function');
  });

  it('reverts an UPDATE by calling provider.update with previous props', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update });
    const prev = res({ physicalId: 'phys-B', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::S3::Bucket', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = { B: res({ physicalId: 'phys-B', properties: { a: 2 } }) };
    await replayRollback(ops, state, 'S', ctx);
    // 6th arg: the `UpdateContext` issue #1932 item 3 added, carrying the
    // masker so a provider warn cannot echo a re-resolved secret. Matched by
    // shape so this stays an assertion about the five that were here before.
    expect(update).toHaveBeenCalledWith(
      'B',
      'phys-B',
      'AWS::S3::Bucket',
      { a: 1 },
      { a: 2 },
      // `expectedRegion` is `ctx.region`, threaded for issue #2301 item 1 so a
      // Cloud-Control-routed revert cannot be applied from the wrong region.
      { maskSecrets: expect.any(Function), markAttempted: expect.any(Function), beforeReplace: expect.any(Function), beforeOldDelete: expect.any(Function), expectedRegion: 'us-east-1', replayingState: true, runningOperationWaits: { count: 0 }, recordSecretProperties: new Set(), recordedAttributes: {}, removedProperties: new Set() }
    );
    expect(state.B).toBe(prev);
  });

  it('reverse-replacement delete-new threads a final snapshot id under UpdateReplacePolicy: Snapshot (#1354)', async () => {
    // Pins the CALL SITE, not just the pure helper: deleting the
    // `rollbackFinalSnapshotId(...)` argument here must fail this test.
    const del = vi.fn().mockResolvedValue(undefined);
    const create = vi.fn().mockResolvedValue({ physicalId: 'old-db', attributes: {} });
    const { ctx } = makeCtx({ delete: del, create });
    const prev = res({
      physicalId: 'old-db',
      resourceType: 'AWS::RDS::DBInstance',
      properties: { a: 1 },
    });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Db',
        changeType: 'UPDATE',
        resourceType: 'AWS::RDS::DBInstance',
        physicalId: 'new-db',
        previousState: prev,
      },
    ];
    const state: Record<string, ResourceState> = {
      Db: res({
        physicalId: 'new-db',
        resourceType: 'AWS::RDS::DBInstance',
        properties: { a: 2 },
        updateReplacePolicy: 'Snapshot' as const,
      }),
    };
    await replayRollback(ops, state, 'S', ctx);
    expect(del).toHaveBeenCalledOnce();
    expect(del.mock.calls[0][4]).toEqual(
      expect.objectContaining({
        finalSnapshotIdentifier: expect.stringMatching(/^new-db-final-\d{8}-\d{6}$/),
        // Issue #4029: the NEW copy's UpdateReplacePolicy governs.
        deletionPolicy: 'Snapshot',
      })
    );
  });

  it('reverse-replacement delete-new passes NO snapshot id without the policy (default polarity)', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const create = vi.fn().mockResolvedValue({ physicalId: 'old-db', attributes: {} });
    const { ctx } = makeCtx({ delete: del, create });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Db',
        changeType: 'UPDATE',
        resourceType: 'AWS::RDS::DBInstance',
        physicalId: 'new-db',
        previousState: res({
          physicalId: 'old-db',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { a: 1 },
        }),
      },
    ];
    const state: Record<string, ResourceState> = {
      Db: res({
        physicalId: 'new-db',
        resourceType: 'AWS::RDS::DBInstance',
        properties: { a: 2 },
      }),
    };
    await replayRollback(ops, state, 'S', ctx);
    expect(del).toHaveBeenCalledOnce();
    expect(
      (del.mock.calls[0][4] as Record<string, unknown>)['finalSnapshotIdentifier']
    ).toBeUndefined();
    // Issue #4029: no UpdateReplacePolicy -> CloudFormation's default, Delete.
    expect((del.mock.calls[0][4] as Record<string, unknown>)['deletionPolicy']).toBe('Delete');
  });

  it('orphans a Retain CREATE without calling delete', async () => {
    const del = vi.fn();
    const { ctx } = makeCtx({ delete: del });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', physicalId: 'phys-B' },
    ];
    const state = { B: res({ physicalId: 'phys-B', deletionPolicy: 'Retain' as const }) };
    const info = vi.fn();
    ctx.logger = { ...ctx.logger, info };
    await replayRollback(ops, state, 'S', ctx);
    expect(del).not.toHaveBeenCalled();
    expect(state.B).toBeUndefined();
    // The line names what is left in AWS: nothing else lists it.
    expect(info.mock.calls.map((c) => String(c[0]))).toContain(
      '  Rollback: Leaving B (AWS::S3::Bucket) in AWS (DeletionPolicy: Retain) as phys-B — removed from state'
    );
  });

  it("masks a physical id's secret segment on the kept line (an AppSync API key)", async () => {
    const { ctx } = makeCtx({ delete: vi.fn() });
    const id = 'api123|da2-abcdefghijklmnop';
    const ops: CompletedOperation[] = [
      { logicalId: 'K', changeType: 'CREATE', resourceType: 'AWS::AppSync::ApiKey', physicalId: id },
    ];
    const state = {
      K: res({ physicalId: id, resourceType: 'AWS::AppSync::ApiKey', deletionPolicy: 'Retain' as const }),
    };
    const info = vi.fn();
    ctx.logger = { ...ctx.logger, info };
    await replayRollback(ops, state, 'S', ctx);
    const line = info.mock.calls.map((c) => String(c[0])).find((l) => l.includes('Rollback: Leaving K'));
    expect(line).toContain('as api123|****mnop');
    expect(line).not.toContain('da2-abcdefghijklmnop');
  });

  it('--orphan on a CREATE leaves the resource, drops it from state', async () => {
    const del = vi.fn();
    const { ctx, events } = makeCtx({ delete: del });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', physicalId: 'phys-B' },
    ];
    const state = { B: res({ physicalId: 'phys-B' }) };
    await replayRollback(ops, state, 'S', ctx, { orphanLogicalIds: new Set(['B']) });
    expect(del).not.toHaveBeenCalled();
    expect(state.B).toBeUndefined();
    // Parity with orphan-retain: the orphaned CREATE surfaces in events.
    expect(events.map((e) => e.eventType)).toContain('ROLLBACK_RESOURCE_SUCCEEDED');
  });

  it('--orphan on an ALREADY-ORPHANED CREATE publishes no id (the record is gone)', async () => {
    // `orphan-flag` short-circuits AHEAD of `skip-already-done`, and
    // `orphanLogicalIds` is raw CLI input never validated against state. Run 1
    // orphaned this resource and dropped the record; the user re-runs with the
    // same `--orphan`. Publishing `op.physicalId` here would assert "live,
    // still billing" about an id nothing is tracking any more.
    const { ctx, events } = makeCtx({ delete: vi.fn() });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'CREATE',
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'phys-B',
      },
    ];
    const state: Record<string, ResourceState> = {};

    await replayRollback(ops, state, 'S', ctx, { orphanLogicalIds: new Set(['B']) });

    const ok = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED');
    expect(ok).toBeDefined();
    expect(ok!.physicalId).toBeUndefined();
    expect(ok!.reason).toBeUndefined();
  });

  it('--orphan on a DRIFTED CREATE publishes the RECORD id, not the journal id', async () => {
    // `orphan-flag` also short-circuits ahead of `skip-mismatch`, so a later
    // attempt's id reaches this arm. The record is what state was tracking and
    // therefore what is actually being orphaned; the journal's id is stale.
    const { ctx, events } = makeCtx({ delete: vi.fn() });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'CREATE',
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'phys-B-stale',
      },
    ];
    const state = { B: res({ physicalId: 'phys-B-live' }) };

    await replayRollback(ops, state, 'S', ctx, { orphanLogicalIds: new Set(['B']) });

    const ok = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED');
    expect(ok!.physicalId).toBe('phys-B-live');
    expect(ok!.reason).toContain('phys-B-live');
    expect(ok!.reason).not.toContain('phys-B-stale');
  });

  it('orphan-retain publishes the RECORD id even when the op carries none', async () => {
    // The opposite hole, on the arm that IS reachable-only-past-the-checks:
    // `classifyRollbackOp` compares ids only when `op.physicalId` is DEFINED,
    // so an op carrying none still lands here -- and reading `op` dropped the
    // publish entirely, losing the id the record was holding.
    const { ctx, events } = makeCtx({ delete: vi.fn() });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket' },
    ];
    const state = { B: res({ physicalId: 'phys-B', deletionPolicy: 'Retain' as const }) };

    await replayRollback(ops, state, 'S', ctx);

    expect(state.B).toBeUndefined();
    const ok = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED');
    expect(ok!.physicalId).toBe('phys-B');
    expect(ok!.reason).toContain('phys-B');
  });

  it('orphan-retain publishes the survivor id — the state record is gone (issue #2598)', async () => {
    // STRICTLY worse than the replacement-rollback case that issue fixed:
    // there the OLD id at least stays in state. This arm deletes the record,
    // so without the event NOTHING anywhere names the resource left running.
    const { ctx, events } = makeCtx({ delete: vi.fn() });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'CREATE',
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'phys-B',
      },
    ];
    const state = { B: res({ physicalId: 'phys-B', deletionPolicy: 'Retain' as const }) };

    await replayRollback(ops, state, 'S', ctx);

    expect(state.B).toBeUndefined();
    const ok = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED');
    expect(ok).toBeDefined();
    expect(ok!.physicalId).toBe('phys-B');
    expect(ok!.reason).toContain('DeletionPolicy: Retain');
    expect(ok!.reason).toContain('phys-B');
  });

  it('--orphan on a CREATE publishes the survivor id too (issue #2598)', async () => {
    // The twin trigger. The arm's own comment promises the two orphan paths
    // emit the SAME event, so the survivor record has to be on both or that
    // promise is false.
    const { ctx, events } = makeCtx({ delete: vi.fn() });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'CREATE',
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'phys-B',
      },
    ];
    const state = { B: res({ physicalId: 'phys-B' }) };

    await replayRollback(ops, state, 'S', ctx, { orphanLogicalIds: new Set(['B']) });

    expect(state.B).toBeUndefined();
    const ok = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED');
    expect(ok!.physicalId).toBe('phys-B');
    expect(ok!.reason).toContain('--orphan');
    expect(ok!.reason).toContain('phys-B');
  });

  it('--orphan on an UPDATE leaves state as-is (no provider.update, no event)', async () => {
    const update = vi.fn();
    const { ctx, events } = makeCtx({ update });
    const cur = res({ physicalId: 'phys-B', properties: { a: 2 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::S3::Bucket', physicalId: 'phys-B', previousState: res({ properties: { a: 1 } }) },
    ];
    const state = { B: cur };
    await replayRollback(ops, state, 'S', ctx, { orphanLogicalIds: new Set(['B']) });
    expect(update).not.toHaveBeenCalled();
    expect(state.B).toBe(cur);
    // An orphaned UPDATE changes nothing in state/AWS → no event.
    expect(events.map((e) => e.eventType)).not.toContain('ROLLBACK_RESOURCE_SUCCEEDED');
  });

  it('per-op failure is caught, counted, and does not abort remaining ops', async () => {
    const del = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(undefined);
    const { ctx, events } = makeCtx({ delete: del });
    const ops: CompletedOperation[] = [
      { logicalId: 'A', changeType: 'CREATE', resourceType: 'T', physicalId: 'pA' },
      { logicalId: 'B', changeType: 'CREATE', resourceType: 'T', physicalId: 'pB' },
    ];
    const state = { A: resT({ physicalId: 'pA' }), B: resT({ physicalId: 'pB' }) };
    // One at a time: a step refused beside another would be sent again.
    const result = await replayRollback(ops, state, 'S', ctx, { concurrency: 1 });
    expect(del).toHaveBeenCalledTimes(2);
    expect(result.failures).toBe(1);
    expect(events.map((e) => e.eventType)).toContain('ROLLBACK_RESOURCE_FAILED');
  });

  it('DELETE op counts as a warning (unrecoverable), no provider call', async () => {
    const del = vi.fn();
    const { ctx } = makeCtx({ delete: del });
    const ops: CompletedOperation[] = [
      { logicalId: 'D', changeType: 'DELETE', resourceType: 'T' },
    ];
    const result = await replayRollback(ops, {}, 'S', ctx);
    expect(del).not.toHaveBeenCalled();
    expect(result.warnings).toBe(1);
  });

  it('invokes afterOp after each mutating op', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    const afterOp = vi.fn().mockResolvedValue(undefined);
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'CREATE', resourceType: 'T', physicalId: 'pB' },
    ];
    const state = { B: resT({ physicalId: 'pB' }) };
    await replayRollback(ops, state, 'S', ctx, { afterOp });
    expect(afterOp).toHaveBeenCalledWith('B');
  });

  it('a CREATE with no physicalId is a warning, not a provider call', async () => {
    const del = vi.fn();
    const { ctx } = makeCtx({ delete: del });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'CREATE', resourceType: 'T' }, // no physicalId
    ];
    const state = { B: resT({ physicalId: 'phys-B' }) };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(del).not.toHaveBeenCalled();
    expect(result.warnings).toBe(1);
    expect(result.failures).toBe(0);
  });

  it('deletes dependent CREATEs before their dependencies (reverse dep order)', async () => {
    const order: string[] = [];
    const del = vi.fn().mockImplementation((logicalId: string) => {
      order.push(logicalId);
      return Promise.resolve(undefined);
    });
    const { ctx } = makeCtx({ delete: del });
    const ops: CompletedOperation[] = [
      { logicalId: 'Role', changeType: 'CREATE', resourceType: 'AWS::IAM::Role', physicalId: 'r' },
      { logicalId: 'Policy', changeType: 'CREATE', resourceType: 'AWS::IAM::Policy', physicalId: 'p' },
    ];
    const state = {
      Role: res({ physicalId: 'r', dependencies: [] }),
      Policy: res({ physicalId: 'p', dependencies: ['Role'] }),
    };
    await replayRollback(ops, state, 'S', ctx);
    expect(order.indexOf('Policy')).toBeLessThan(order.indexOf('Role'));
  });

  it('reverse-replacement: re-creates the old resource, deletes the new (#1199)', async () => {
    const create = vi.fn().mockResolvedValue({ physicalId: 'phys-old-2', attributes: { Arn: 'arn:old' } });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, events } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { a: 2 } }),
    };
    const afterOp = vi.fn();
    const result = await replayRollback(ops, state, 'S', ctx, { afterOp });
    // `replayingState` must survive the spread that adds the per-op masker
    // (issue #1932 item 3) -- dropping it would stop a provider's pre-flight
    // refusal downgrading to a warning and leave the old resource unrestorable.
    expect(create).toHaveBeenCalledWith('B', 'AWS::SQS::Queue', { a: 1 }, {
      replayingState: true,
      maskSecrets: expect.any(Function),
    });
    expect(del).toHaveBeenCalledWith('B', 'phys-new', 'AWS::SQS::Queue', { a: 2 }, {
      expectedRegion: 'us-east-1',
      stackHoldersStillAttached: true, // go-to-k/cdkd#6770: the run's own copy
      deletionPolicy: 'Delete',
      supersededCopy: true,
      recordedAttributes: {},
      maskSecrets: expect.any(Function),
    });
    expect(state.B).toMatchObject({ physicalId: 'phys-old-2', properties: { a: 1 }, attributes: { Arn: 'arn:old' } });
    expect(result.failures).toBe(0);
    expect(afterOp).toHaveBeenCalledWith('B');
    expect(events.map((e) => e.eventType)).toContain('ROLLBACK_RESOURCE_SUCCEEDED');
  });

  describe('reverse-replacement rebuilds acceptedCreateOnlyDrops for the re-create (#5572)', () => {
    async function replayWith(
      resourceType: string,
      properties: Record<string, unknown>,
      evidence: string[],
      provisionedBy: 'sdk' | 'cc-api'
    ): Promise<ResourceState> {
      const create = vi.fn().mockResolvedValue({ physicalId: 'phys-old-2' });
      const del = vi.fn().mockResolvedValue(undefined);
      const { ctx } = makeCtx({ create, delete: del });
      ctx.providerRegistry = {
        getProviderFor: () => ({ provider: { create, delete: del }, provisionedBy }),
      } as unknown as RollbackExecutorContext['providerRegistry'];
      const prev = res({
        resourceType,
        physicalId: 'phys-old',
        properties,
        provisionedBy,
        acceptedCreateOnlyDrops: evidence,
      });
      const ops: CompletedOperation[] = [
        { logicalId: 'B', changeType: 'UPDATE', resourceType, physicalId: 'phys-new', previousState: prev },
      ];
      const state: Record<string, ResourceState> = {
        B: res({ resourceType, physicalId: 'phys-new', properties }),
      };
      const result = await replayRollback(ops, state, 'S', ctx);
      expect(result.failures).toBe(0);
      expect(create).toHaveBeenCalled();
      return state.B!;
    }

    it('drops a key the SDK provider now writes: the re-create sent it', async () => {
      const record = await replayWith(
        'AWS::S3Tables::Table',
        { TableName: 't', StorageClassConfiguration: { StorageClass: 'INTELLIGENT_TIERING' } },
        ['StorageClassConfiguration'],
        'sdk'
      );
      expect(record.physicalId).toBe('phys-old-2');
      expect(record.acceptedCreateOnlyDrops).toBeUndefined();
    });

    it('keeps a create-only key the SDK provider still drops', async () => {
      const record = await replayWith(
        'AWS::EC2::Subnet',
        { VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24', OutpostArn: 'arn:aws:outposts:us-east-1:123456789012:outpost/op-1' },
        ['OutpostArn'],
        'sdk'
      );
      expect(record.acceptedCreateOnlyDrops).toEqual(['OutpostArn']);
    });

    it("drops the deleted copy's NoEcho value MACs: the re-create sent what the replay resolved (#6146)", async () => {
      const create = vi.fn().mockResolvedValue({ physicalId: 'phys-old-2' });
      const del = vi.fn().mockResolvedValue(undefined);
      const { ctx } = makeCtx({ create, delete: del });
      ctx.providerRegistry = {
        getProviderFor: () => ({ provider: { create, delete: del }, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'];
      const properties = { TableName: 't' };
      const macs = { TableName: { P: 'kms-hmac-sha256:arn:aws:kms:us-east-1:123456789012:key/k:AAAA' } };
      const prev = res({
        resourceType: 'AWS::S3Tables::Table',
        physicalId: 'phys-old',
        properties,
        provisionedBy: 'sdk',
        noEchoValueMacs: macs,
      });
      const ops: CompletedOperation[] = [
        { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::S3Tables::Table', physicalId: 'phys-new', previousState: prev },
      ];
      const state: Record<string, ResourceState> = {
        B: res({ resourceType: 'AWS::S3Tables::Table', physicalId: 'phys-new', properties, noEchoValueMacs: macs }),
      };
      const result = await replayRollback(ops, state, 'S', ctx);
      expect(result.failures).toBe(0);
      expect(state.B!.physicalId).toBe('phys-old-2');
      expect(state.B!.noEchoValueMacs).toBeUndefined();
    });

    it('GAINS it when the old record had none but the SDK re-create still drops a create-only key', async () => {
      const create = vi.fn().mockResolvedValue({ physicalId: 'phys-old-2' });
      const del = vi.fn().mockResolvedValue(undefined);
      const { ctx } = makeCtx({ create, delete: del });
      ctx.providerRegistry = {
        getProviderFor: () => ({ provider: { create, delete: del }, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'];
      const properties = { VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24', OutpostArn: 'arn:aws:outposts:us-east-1:123456789012:outpost/op-1' };
      const prev = res({
        resourceType: 'AWS::EC2::Subnet',
        physicalId: 'phys-old',
        properties,
        provisionedBy: 'sdk',
      });
      const ops: CompletedOperation[] = [
        {
          logicalId: 'B',
          changeType: 'UPDATE',
          resourceType: 'AWS::EC2::Subnet',
          physicalId: 'phys-new',
          previousState: prev,
        },
      ];
      const state: Record<string, ResourceState> = {
        B: res({ resourceType: 'AWS::EC2::Subnet', physicalId: 'phys-new', properties }),
      };
      expect((await replayRollback(ops, state, 'S', ctx)).failures).toBe(0);
      expect(state.B!.acceptedCreateOnlyDrops).toEqual(['OutpostArn']);
    });

    it('clears it on a Cloud Control re-create, which sends the full bag', async () => {
      const record = await replayWith(
        'AWS::EC2::Subnet',
        { VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24', OutpostArn: 'arn:aws:outposts:us-east-1:123456789012:outpost/op-1' },
        ['OutpostArn'],
        'cc-api'
      );
      expect(record.acceptedCreateOnlyDrops).toBeUndefined();
    });
  });

  it('reverse-replacement warns on a stateful type but does NOT count a warning (exit stays 0)', async () => {
    const create = vi.fn().mockResolvedValue({ physicalId: 'tbl-old-2' });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({
      physicalId: 'tbl-old',
      resourceType: 'AWS::DynamoDB::Table',
      properties: { a: 1 },
    });
    const ops: CompletedOperation[] = [
      { logicalId: 'T', changeType: 'UPDATE', resourceType: 'AWS::DynamoDB::Table', physicalId: 'tbl-new', previousState: prev },
    ];
    const state = { T: res({ physicalId: 'tbl-new', resourceType: 'AWS::DynamoDB::Table' }) };
    const result = await replayRollback(ops, state, 'S', ctx);
    // Advisory data-loss warn is logged loudly but the op succeeded — no
    // warning count (warnings map to exit code 2).
    expect(silentLogger.warn).toHaveBeenCalledWith(expect.stringContaining('stateful type'));
    expect(result.warnings).toBe(0);
    expect(result.failures).toBe(0);
    expect(create).toHaveBeenCalled();
  });

  it('reverse-replacement name collision: deletes new first, persists the gap, retries create', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(awsSdkError('Queue already exists'))
      .mockResolvedValue({ physicalId: 'phys-old' });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const afterOp = vi.fn();
    const prev = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { QueueName: 'q', a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 } }),
    };
    const result = await replayRollback(ops, state, 'S', ctx, {
      afterOp,
      isInterrupted: () => false,
    });
    expect(create).toHaveBeenCalledTimes(2);
    // The new resource is deleted exactly once (before the create retry).
    expect(del).toHaveBeenCalledTimes(1);
    expect(state.B!.physicalId).toBe('phys-old');
    expect(result.failures).toBe(0);
    // Load-bearing re-run safety: the resource-absent intermediate state is
    // persisted after deleting the new resource, then again after re-create.
    expect(afterOp).toHaveBeenCalledTimes(2);
    expect(afterOp).toHaveBeenNthCalledWith(1, 'B');
    expect(afterOp).toHaveBeenNthCalledWith(2, 'B');
    // The name-release retry must honor SIGINT: the caller's isInterrupted is
    // threaded into withRetry (binding for the interrupt-wiring fix).
    const retryOpts = vi.mocked(withRetry).mock.calls.at(-1)?.[2] as
      | { isInterrupted?: () => boolean; onInterrupted?: () => Error }
      | undefined;
    expect(retryOpts?.isInterrupted).toBeTypeOf('function');
    expect(retryOpts?.onInterrupted).toBeTypeOf('function');
  });

  it('reverse-replacement: the re-create-after-delete-new failure CHAINS the AWS rejection (issue #2616)', async () => {
    // The third site issue #2616's sweep reached. Path: create-first collides,
    // the new resource is deleted to free the name, the RETRY create then
    // fails for real -- and the wrap around that failure is the LAST link in
    // the chain, so without a `cause` `extractDeploymentEventError` walks it
    // and finds no `$metadata`, persisting a ROLLBACK failure event that names
    // no AWS code. Unfenced until the review of that PR: deleting the whole
    // options object left 137 tests green.
    //
    // The DISCRIMINATOR is `awsErrorCode` on the recorded event, not the
    // message: the wrap interpolates the rejection's TEXT either way, so only
    // the walk to `$metadata` -- which requires the object to be chained --
    // tells a chained wrap from an unchained one. Hence an AWS-SHAPED
    // rejection; a plain Error would make this case pass both ways.
    const raw = Object.assign(new Error('AccessDenied: not authorized'), {
      name: 'AccessDeniedException',
      $metadata: { requestId: 'req-2616' },
      Code: 'AccessDeniedException',
    });
    const create = vi
      .fn()
      .mockRejectedValueOnce(awsSdkError('Queue already exists'))
      .mockRejectedValueOnce(raw);
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const failures: Array<{ awsErrorCode?: string; requestId?: string; message?: string }> = [];
    ctx.recordEvent = (e) => {
      if (e.error) failures.push(e.error);
    };
    const prev = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { QueueName: 'q', a: 1 } });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        physicalId: 'phys-new',
        previousState: prev,
      },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 } }),
    };

    const result = await replayRollback(ops, state, 'S', ctx, { isInterrupted: () => false });

    // The path really was taken: collide, delete-new, retry, fail.
    expect(create).toHaveBeenCalledTimes(2);
    expect(del).toHaveBeenCalledTimes(1);
    expect(result.failures).toBe(1);
    // The record was dropped when the new resource was deleted and never
    // re-pointed, which is what makes the wrap's "resource is now absent"
    // sentence true.
    expect(state.B).toBeUndefined();
    // The chain survived: the event names the AWS rejection behind the wrap.
    const text = failures.map((f) => f.message ?? '').join('\n');
    expect(text).toContain('was already deleted');
    expect(failures.some((f) => f.awsErrorCode === 'AccessDeniedException')).toBe(true);
    expect(failures.some((f) => f.requestId === 'req-2616')).toBe(true);
  });

  it('reverse-replacement passes CreateContext.replayingState at BOTH create arms (#1463)', async () => {
    // `prev.properties` is a cdkd STATE record, not the template, so a
    // provider pre-flight refusal has no template-side remedy and must
    // downgrade to a warning. The executor is what tells the provider — and
    // it has TWO create sites (create-first, and the delete-new-first retry
    // after a name collision), so both are pinned here. Missing the second
    // would leave the bug alive for exactly the collision case.
    const create = vi
      .fn()
      .mockRejectedValueOnce(awsSdkError('Queue already exists'))
      .mockResolvedValue({ physicalId: 'phys-old' });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { QueueName: 'q', a: 1 }, observedProperties: { a: 1, seen: true } });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        physicalId: 'phys-new',
        previousState: prev,
      },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 } }),
    };

    const result = await replayRollback(ops, state, 'S', ctx, { isInterrupted: () => false });

    expect(result.failures).toBe(0);
    expect(create).toHaveBeenCalledTimes(2);
    for (const call of create.mock.calls) {
      // Exact key set, so a future field added to the rollback create context
      // still trips this fence -- but `maskSecrets` is admitted, since issue
      // #1932 item 3 makes it universal across every create call site.
      expect(call[3]).toEqual({
        replayingState: true,
        maskSecrets: expect.any(Function),
        restoredObservedProperties: { a: 1, seen: true },
      });
    }
  });

  it("the 'revert' arm threads ctx.region into UpdateContext, not a constant (issue #2301)", async () => {
    // `ap-northeast-1` is deliberately NOT `us-east-1`: this repo's fallback
    // region IS `us-east-1`, so a fixture that uses it cannot tell a threaded
    // `ctx.region` from a hardcoded literal -- the assertion passes either way
    // and fences nothing. Substituting the literal for the binding at the call
    // site must turn this test RED.
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update }, 'ap-northeast-1');
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: resT({ physicalId: 'phys-B', properties: { a: 2 } }),
    };

    await replayRollback(ops, state, 'S', ctx);

    const context = update.mock.calls[0]![5] as { expectedRegion?: string };
    expect(context.expectedRegion).toBe('ap-northeast-1');
    expect(context.expectedRegion).not.toBe('us-east-1');
  });

  it("the 'revert' arm wraps provider.update in withRetry (issue #1461)", async () => {
    // Deploy (`deploy-engine.ts`) and `drift --revert` (`drift.ts`) have always
    // wrapped their provider.update() calls; this arm did not. That became a
    // REGRESSION once a provider's update() started issuing a read of its own
    // (Glue's pre-update GetTable): a throttle would fail the op, and the
    // best-effort catch in this executor counts that as a failure and moves on,
    // leaving the resource unreverted. A transient failure on a recovery path
    // is the worst place to give up on the first attempt.
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update });
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: resT({ physicalId: 'phys-B', properties: { a: 2 } }),
    };

    const result = await replayRollback(ops, state, 'S', ctx);

    expect(result.failures).toBe(0);
    expect(update).toHaveBeenCalledWith('B', 'phys-B', 'T', { a: 1 }, { a: 2 }, { maskSecrets: expect.any(Function), markAttempted: expect.any(Function), beforeReplace: expect.any(Function), beforeOldDelete: expect.any(Function), expectedRegion: 'us-east-1', replayingState: true, runningOperationWaits: { count: 0 }, recordSecretProperties: new Set(), recordedAttributes: {}, removedProperties: new Set() });
    // The update went THROUGH withRetry, not around it.
    // Two loops since go-to-k/cdkd#6843: the outer unsettled-revert wait and
    // the inner default transient schedule, both labelled with the id.
    expect(vi.mocked(withRetry)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(withRetry).mock.calls.map((c) => c[1])).toEqual(['B', 'B']);
  });

  it("the 'revert' arm records the provider's effectiveProperties (issue #1644)", async () => {
    // `effectiveProperties` is how a provider says "this is what I actually
    // SENT" — the narrowing loop breaker (#1591 / #1633). The engine honours it
    // via `propertiesToRecord`; this arm wrote `previousState` back verbatim,
    // so the record described a value AWS does not hold and the next deploy
    // read it as the previous side.
    const update = vi
      .fn()
      .mockResolvedValue({ physicalId: 'phys-B', effectiveProperties: { a: 1, b: 'tcp' } });
    const { ctx } = makeCtx({ update });
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1, b: 6 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: resT({ physicalId: 'phys-B', properties: { a: 2, b: 6 } }),
    };

    const result = await replayRollback(ops, state, 'S', ctx);

    expect(result.failures).toBe(0);
    expect(state['B']!.properties).toEqual({ a: 1, b: 'tcp' });
    // Everything else on the restored record survives.
    expect(state['B']!.physicalId).toBe('phys-B');
    // The caller's `previousState` object is not mutated in place.
    expect(prev.properties).toEqual({ a: 1, b: 6 });
  });

  it("the 'revert' arm REPLACES properties rather than merging, so a dropped key is gone (issue #1644)", async () => {
    // The only real producer narrows by DROPPING a key (an `AWS::EC2::Route`
    // losing destination). A merge (`{...restored.properties, ...effective}`)
    // is indistinguishable from a replace when every key is echoed back, so
    // this is the case that pins the contract.
    const update = vi.fn().mockResolvedValue({
      physicalId: 'phys-B',
      effectiveProperties: { DestinationCidrBlock: '10.0.0.0/16' },
    });
    const { ctx } = makeCtx({ update });
    const prev = res({ resourceType: 'AWS::EC2::Route',
      physicalId: 'phys-B',
      properties: { DestinationCidrBlock: '10.0.0.0/16', DestinationIpv6CidrBlock: '::/0' },
    });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::EC2::Route', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::EC2::Route', physicalId: 'phys-B', properties: { DestinationCidrBlock: '10.9.0.0/16' } }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect('DestinationIpv6CidrBlock' in state['B']!.properties).toBe(false);
    expect(state['B']!.properties).toEqual({ DestinationCidrBlock: '10.0.0.0/16' });
  });

  it("the 'revert' arm copies the provider's bag instead of aliasing it (issue #1644)", async () => {
    // The record outlives the call; a provider is free to keep mutating the
    // object it handed back.
    const effective: Record<string, unknown> = { a: 1 };
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B', effectiveProperties: effective });
    const { ctx } = makeCtx({ update });
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1, b: 2 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: resT({ physicalId: 'phys-B', properties: { a: 9 } }),
    };

    await replayRollback(ops, state, 'S', ctx);
    effective['a'] = 'MUTATED AFTER THE CALL';

    expect(state['B']!.properties).toEqual({ a: 1 });
  });

  it("the 'revert' arm keeps previousState verbatim when the provider reports no narrowing (issue #1644)", async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update });
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: resT({ physicalId: 'phys-B', properties: { a: 2 } }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(state['B']).toBe(prev);
  });

  it("the 'revert' arm honors provider.disableOuterRetry (issue #1461)", async () => {
    // CustomResourceProvider and NestedStackProvider both set the flag AND
    // implement update(). Re-invoking a Custom Resource derives a FRESH
    // RequestId + pre-signed response URL, so the first attempt's response
    // lands at an S3 key nobody polls — the hang the flag exists to prevent.
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update, disableOuterRetry: true });
    const prev = res({ resourceType: 'Custom::X', physicalId: 'phys-B', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'Custom::X', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'Custom::X', physicalId: 'phys-B', properties: { a: 2 } }),
    };

    const result = await replayRollback(ops, state, 'S', ctx);

    expect(result.failures).toBe(0);
    // The update still ran — exactly once, and NOT through withRetry.
    expect(update).toHaveBeenCalledTimes(1);
    expect(vi.mocked(withRetry)).not.toHaveBeenCalled();
  });

  it("the 'revert' arm threads isInterrupted into the retry (issue #1461)", async () => {
    // replayRollback polls interrupts only BETWEEN ops, so an un-threaded
    // isInterrupted leaves Ctrl-C dead for the whole backoff schedule.
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update });
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: resT({ physicalId: 'phys-B', properties: { a: 2 } }),
    };
    // Must return false: replayRollback polls interrupts BETWEEN ops, so a
    // permanently-true probe stops the replay before the op runs and withRetry
    // is never reached. What is under test is that the reference is THREADED.
    const isInterrupted = () => false;

    await replayRollback(ops, state, 'S', ctx, { isInterrupted });

    const opts = vi.mocked(withRetry).mock.calls[0]?.[2] as
      | { isInterrupted?: () => boolean; onInterrupted?: () => Error }
      | undefined;
    expect(opts?.isInterrupted).toBe(isInterrupted);
    expect(opts?.onInterrupted?.()).toBeInstanceOf(Error);
  });

  it('reverse-replacement initial re-create retries ONLY the SQS name cooldown (issue #1206)', async () => {
    // The initial create-first attempt is wrapped in withRetry with a
    // cooldown-only filter: QueueDeletedRecently is waited out (the forward
    // replacement deleted the old name moments ago), but a genuine collision
    // must NOT be retried there — it falls through to delete-new-first.
    const create = vi.fn().mockResolvedValue({ physicalId: 'phys-old' });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { a: 2 } }),
    };
    const result = await replayRollback(ops, state, 'S', ctx, { isInterrupted: () => false });
    expect(result.failures).toBe(0);

    // The FIRST withRetry call is the initial create wrap.
    const initialOpts = vi.mocked(withRetry).mock.calls[0]?.[2] as
      | { maxRetries?: number; isRetryable?: (m: string) => boolean }
      | undefined;
    expect(initialOpts?.maxRetries).toBe(8);
    expect(
      initialOpts?.isRetryable?.(
        'You must wait 60 seconds after deleting a queue before you can create another with the same name.'
      )
    ).toBe(true);
    expect(initialOpts?.isRetryable?.('QueueDeletedRecently')).toBe(true);
    // Collisions are deliberately NOT retried at the initial attempt.
    expect(initialOpts?.isRetryable?.('Queue already exists')).toBe(false);
  });

  it('reverse-replacement delete-new-first retry accepts BOTH collision and cooldown (issue #1206)', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(awsSdkError('Queue already exists'))
      .mockResolvedValue({ physicalId: 'phys-old' });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { QueueName: 'q', a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 } }),
    };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(result.failures).toBe(0);

    // The last OUTER withRetry call is the post-delete re-create retry: it must
    // wait out the late name release AND the SQS same-name cooldown (the
    // delete-new-first path deterministically starts the 60s window).
    //
    // Selected by "carries a custom classifier" rather than by `.at(-1)`
    // (issue #2032): each outer call now NESTS an inner default-schedule
    // `withRetry` that passes neither a schedule nor an `isRetryable` — that is
    // exactly what re-arms the dense IAM-propagation path — so the literally
    // last call is the inner one and reading it would assert nothing.
    // go-to-k/cdkd#7532: the delete of the new resource has its own classifier
    // loop (the deploy delete's 5 s schedule), excluded here.
    const outerCalls = vi.mocked(withRetry).mock.calls.filter((c) => {
      const o = c[2] as { isRetryable?: unknown; initialDelayMs?: number } | undefined;
      return o?.isRetryable !== undefined && o.initialDelayMs !== 5_000;
    });
    expect(outerCalls).toHaveLength(2);
    const retryOpts = outerCalls.at(-1)?.[2] as
      | { maxRetries?: number; isRetryable?: (m: string) => boolean }
      | undefined;
    expect(retryOpts?.maxRetries).toBe(8);
    expect(retryOpts?.isRetryable?.('Queue already exists')).toBe(true);
    expect(
      retryOpts?.isRetryable?.(
        'You must wait 60 seconds after deleting a queue before you can create another with the same name.'
      )
    ).toBe(true);
    expect(retryOpts?.isRetryable?.('AccessDenied')).toBe(false);
  });

  it('reverse-replacement collision-retry exhaustion: resource absent, actionable failure', async () => {
    // The delete-new-first fallback already deleted the new resource; the
    // re-create keeps colliding (withRetry is a single-attempt pass-through
    // in this file) — worst case: resource gone from AWS AND state.
    const create = vi.fn().mockRejectedValue(awsSdkError('Queue already exists'));
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { QueueName: 'q', a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 } }),
    };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(result.failures).toBe(1);
    expect(state.B).toBeUndefined(); // truthfully absent
    // The user's only guidance for this worst case:
    expect(silentLogger.warn).toHaveBeenCalledWith(
      // In words, not as a command: the line displays the provider's text
      // (go-to-k/cdkd#4214).
      expect.stringContaining('fix forward by re-deploying the stack')
    );
  });

  it('reverse-replacement non-collision create failure leaves the new resource untouched', async () => {
    const create = vi.fn().mockRejectedValue(new Error('AccessDenied'));
    const del = vi.fn();
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const cur = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { a: 2 } });
    const state: Record<string, ResourceState> = { B: cur };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(del).not.toHaveBeenCalled();
    expect(state.B).toBe(cur); // state untouched — new resource still live
    expect(result.failures).toBe(1);
  });

  it('reverse-replacement drops stale attributes/observedProperties from the re-created record', async () => {
    const create = vi.fn().mockResolvedValue({ physicalId: 'phys-old-2' }); // no attributes
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::SQS::Queue',
      physicalId: 'phys-old',
      properties: { a: 1 },
      attributes: { Arn: 'arn:stale-old' },
      observedProperties: { a: 1 },
    });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { a: 2 } }),
    };
    await replayRollback(ops, state, 'S', ctx);
    // Old resource's cached ARN etc. must NOT survive onto the fresh record.
    expect(state.B!.attributes).toEqual({});
    expect(state.B!.observedProperties).toBeUndefined();
    expect(state.B!.physicalId).toBe('phys-old-2');
  });

  it("reverse-replacement records the provider's effectiveProperties (issue #1682)", async () => {
    // The replay-CREATE arm is the one caller that needs this most: the bag it
    // hands `create()` is a STATE record, so it can carry a malformed block
    // that the provider warns about and SUBSTITUTES (the #1544 replayWarn
    // downgrade). Pre-fix the record was rebuilt from prev.properties
    // unconditionally, so the substitution was announced into a void and the
    // phantom drift it exists to close survived the rollback.
    const effective = { a: 1, StreamSpecification: { StreamEnabled: true } };
    const create = vi.fn().mockResolvedValue({
      physicalId: 'phys-old-2',
      attributes: { Arn: 'arn:old' },
      effectiveProperties: effective,
    });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::SQS::Queue',
      physicalId: 'phys-old',
      properties: { a: 1, StreamSpecification: 'not-an-object' },
    });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { a: 2 } }),
    };
    await replayRollback(ops, state, 'S', ctx);
    // The bag the provider SENT, not the malformed one state carried.
    expect(state.B!.properties).toEqual(effective);
    // Copied, not aliased — the record outlives the call.
    expect(state.B!.properties).not.toBe(effective);
    // Everything else on the fresh record is unchanged by the wiring.
    expect(state.B).toMatchObject({ physicalId: 'phys-old-2', attributes: { Arn: 'arn:old' } });
  });

  it('reverse-replacement keeps prev.properties when the provider reports NO effectiveProperties (issue #1682 default polarity)', async () => {
    const create = vi.fn().mockResolvedValue({ physicalId: 'phys-old-2' });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { a: 1, b: 'keep' } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { a: 2 } }),
    };
    await replayRollback(ops, state, 'S', ctx);
    // The overwhelmingly common case: no report means "record the intended
    // post-rollback bag", NOT a blanked record.
    expect(state.B!.properties).toEqual({ a: 1, b: 'keep' });
    // Pass-through BY REFERENCE, which the helper's comment calls load-bearing:
    // it is what makes the fallback byte-identical to the pre-#1682 spread of
    // `prevRecord`. A copy here would be a behavior change smuggled in under a
    // no-op, and `toEqual` alone cannot tell the two apart.
    expect(state.B!.properties).toBe(prev.properties);
  });

  it('reverse-replacement honours an EMPTY effectiveProperties as a complete answer (issue #1682)', async () => {
    // `{}` is a legitimate "I sent nothing" answer and must not be confused
    // with "reported nothing" — the gate is presence, not emptiness.
    const create = vi
      .fn()
      .mockResolvedValue({ physicalId: 'phys-old-2', effectiveProperties: {} });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { a: 2 } }),
    };
    await replayRollback(ops, state, 'S', ctx);
    expect(state.B!.properties).toEqual({});
  });

  it('reverse-replacement delete-new-first retry records the retried create\'s effectiveProperties (issue #1682)', async () => {
    // The collision fallback is the SECOND create attempt; it must honour the
    // report too, or the arm that runs on a name collision keeps the void.
    const create = vi
      .fn()
      .mockRejectedValueOnce(awsSdkError('Queue already exists'))
      .mockResolvedValue({
        physicalId: 'phys-old',
        effectiveProperties: { QueueName: 'q', a: 1, fixed: true },
      });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'phys-old',
      properties: { QueueName: 'q', a: 1, fixed: 'malformed' },
    });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 } }),
    };
    await replayRollback(ops, state, 'S', ctx);
    expect(create).toHaveBeenCalledTimes(2);
    expect(state.B!.properties).toEqual({ QueueName: 'q', a: 1, fixed: true });
  });

  it('reverse-replacement same-id ADOPT path keeps the live record, not the create\'s effectiveProperties (go-to-k/cdkd#6731)', async () => {
    // The re-create returned the live new resource, so its effectiveProperties
    // describe a create that applied nothing: state keeps what AWS holds.
    const create = vi
      .fn()
      .mockResolvedValue({ physicalId: 'phys-new', effectiveProperties: { a: 1, fixed: true } });
    const del = vi.fn();
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::Some::NamedType', physicalId: 'phys-old', properties: { a: 1, fixed: 'malformed' } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::Some::NamedType', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::Some::NamedType', physicalId: 'phys-new', properties: { a: 2 } }),
    };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(del).not.toHaveBeenCalled();
    expect(result.warnings).toBe(1);
    expect(state.B).toMatchObject({ physicalId: 'phys-new', properties: { a: 2 } });
  });

  it('reverse-replacement same-id (issue #1247): name-idempotent create returns the LIVE new resource — no delete, warn-and-adopt', async () => {
    // The re-create silently returns the NEW resource's physicalId (the
    // Create API is name-idempotent and the new resource still holds the
    // same user-supplied name). Pre-fix, the delete-new step then deleted
    // the very resource just recorded in state.
    const create = vi.fn().mockResolvedValue({ physicalId: 'phys-new', attributes: {} });
    const del = vi.fn();
    const { ctx, events } = makeCtx({ create, delete: del });
    const afterOp = vi.fn();
    const prev = res({ resourceType: 'AWS::Some::NamedType', physicalId: 'phys-old', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::Some::NamedType', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::Some::NamedType', physicalId: 'phys-new', properties: { a: 2 } }),
    };
    const liveRecord = state.B;
    const result = await replayRollback(ops, state, 'S', ctx, { afterOp });
    // The delete-new step must NOT run — it would delete the live resource.
    expect(del).not.toHaveBeenCalled();
    // Warn-and-adopt: op is replayed with an exit-2 warning, not failed —
    // rollback is a recovery flow and a hard fail would strand the user in a
    // replay loop that can never succeed.
    expect(result.failures).toBe(0);
    expect(result.warnings).toBe(1);
    expect(silentLogger.warn).toHaveBeenCalledWith(expect.stringContaining('name-idempotent'));
    expect(silentLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('were NOT re-applied')
    );
    // go-to-k/cdkd#6731: state keeps the live resource's record (the failed
    // deploy's properties, which AWS holds), so the next deploy diffs the
    // template against them and re-applies it. The previous properties would
    // have diffed as no change.
    expect(state.B).toMatchObject({ ...liveRecord });
    expect(state.B).toMatchObject({ physicalId: 'phys-new', properties: { a: 2 } });
    expect(afterOp).toHaveBeenCalledWith('B');
    expect(events.map((e) => e.eventType)).toContain('ROLLBACK_RESOURCE_SUCCEEDED');
  });

  it('reverse-replacement same-id ADOPT keeps the pre-deploy DeletionPolicy, metadata and dependencies (go-to-k/cdkd#6731)', async () => {
    const create = vi.fn().mockResolvedValue({ physicalId: 'phys-new', attributes: {} });
    const { ctx } = makeCtx({ create, delete: vi.fn() });
    const prev = res({
      resourceType: 'AWS::Some::NamedType',
      physicalId: 'phys-old',
      properties: { a: 1 },
      deletionPolicy: 'Retain',
      dependencies: ['Old'],
      constructPath: 'S/B-old',
    });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::Some::NamedType', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({
        resourceType: 'AWS::Some::NamedType',
        physicalId: 'phys-new',
        properties: { a: 2 },
        deletionPolicy: 'Delete',
        dependencies: ['New'],
        constructPath: 'S/B-new',
      }),
    };
    await replayRollback(ops, state, 'S', ctx);
    expect(state.B).toMatchObject({
      physicalId: 'phys-new',
      properties: { a: 2 },
      deletionPolicy: 'Retain',
      dependencies: ['Old'],
      constructPath: 'S/B-old',
    });
  });

  it('reverse-replacement same-id after delete-new-first is the EXPECTED outcome — no warning (issue #1247 exemption)', async () => {
    // Collision → delete-new-first fallback → the re-create legitimately
    // re-acquires the same physical id under the same name (the new resource
    // is already gone). The #1247 guard must NOT fire on this path.
    const create = vi
      .fn()
      .mockRejectedValueOnce(awsSdkError('Resource already exists'))
      .mockResolvedValue({ physicalId: 'phys-new' });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { QueueName: 'q', a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 } }),
    };
    // silentLogger.warn accumulates across tests in this file (no global
    // mock clearing) — snapshot the call count so the negative assertion
    // below only inspects THIS test's calls.
    const warnCallsBefore = vi.mocked(silentLogger.warn).mock.calls.length;
    const result = await replayRollback(ops, state, 'S', ctx);
    // The new resource WAS deleted (delete-first), then re-created.
    expect(del).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(2);
    expect(result.failures).toBe(0);
    expect(result.warnings).toBe(0);
    const newWarns = vi
      .mocked(silentLogger.warn)
      .mock.calls.slice(warnCallsBefore)
      .map((c) => String(c[0]));
    expect(newWarns.some((m) => m.includes('name-idempotent'))).toBe(false);
    expect(state.B!.physicalId).toBe('phys-new');
  });

  it('reverse-replacement-readopt: deletes new, restores state to the retained old (LEGACY journal)', async () => {
    // Also legacy-shaped, and in a way that matters more than the classifier
    // case above: it asserts the readopt arm DELETES the new resource, which
    // since issue #2598 no current binary does. Reaching readopt implies the
    // template declared `UpdateReplacePolicy: Retain`, and the same template
    // read stamps that onto the new record, so `rollbackRetainsNewResource`
    // is always true there. This op carries no `oldResourceRetained` and the
    // current record no policy, so it exercises the pre-#2603 fallback into
    // the pre-#2598 delete -- kept deliberately, because both fallbacks are
    // live for an older journal and nothing else covers the pair.
    const create = vi.fn();
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, events } = makeCtx({ create, delete: del });
    const prev = res({
      physicalId: 'phys-old',
      properties: { a: 1 },
      updateReplacePolicy: 'Retain' as const,
    });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::S3::Bucket', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ physicalId: 'phys-new', properties: { a: 2 } }),
    };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(create).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalledWith('B', 'phys-new', 'AWS::S3::Bucket', { a: 2 }, {
      expectedRegion: 'us-east-1',
      stackHoldersStillAttached: true, // go-to-k/cdkd#6770: the run's own copy
      deletionPolicy: 'Delete',
      recordedAttributes: {},
      maskSecrets: expect.any(Function),
    });
    expect(state.B).toBe(prev);
    expect(result.failures).toBe(0);
    expect(events.map((e) => e.eventType)).toContain('ROLLBACK_RESOURCE_SUCCEEDED');
  });

  it('reverse-replacement: delete-new failure after re-create is a warning, old is restored', async () => {
    const create = vi.fn().mockResolvedValue({ physicalId: 'phys-old-2' });
    const del = vi.fn().mockRejectedValue(new Error('delete boom'));
    const { ctx } = makeCtx({ create, delete: del });
    const prev = res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { a: 2 } }),
    };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(state.B!.physicalId).toBe('phys-old-2');
    expect(result.failures).toBe(0);
    expect(result.warnings).toBeGreaterThan(0);
  });

  it('stops early when isInterrupted flips true', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    const ops: CompletedOperation[] = [
      { logicalId: 'A', changeType: 'UPDATE', resourceType: 'T', previousState: resT(), physicalId: 'pA' },
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', previousState: resT(), physicalId: 'pB' },
    ];
    const state = { A: resT({ physicalId: 'pA', properties: { x: 1 } }), B: resT({ physicalId: 'pB', properties: { x: 1 } }) };
    const result = await replayRollback(ops, state, 'S', ctx, { isInterrupted: () => true });
    expect(result.interrupted).toBe(true);
  });
});

describe('replayFailedOperations (#1198)', () => {
  // Same latent cross-test leak the `replayRollback` block has: `withRetry` is
  // module-mocked ONCE for the file, so its call history accumulates and any
  // positional assertion silently reads an earlier test's calls.
  beforeEach(() => {
    vi.mocked(withRetry).mockClear();
  });

  it("the 'revert-failed-update' arm hands the addressed record's attributes as recordedAttributes (issue #4051)", async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update });
    const prev = res({ physicalId: 'phys-B', properties: { a: 1 }, attributes: { RepositoryId: 'prev-id' }, acceptedCreateOnlyDrops: ['PrevDrop'] });
    const failedOps: FailedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'phys-B',
        previousState: prev,
        attemptedProperties: { a: 2 },
      },
    ];
    const state: Record<string, ResourceState> = {
      B: res({ physicalId: 'phys-B', properties: { a: 1 }, attributes: { RepositoryId: 'cur-id' }, acceptedCreateOnlyDrops: ['CurDrop'] }),
    };
    await replayFailedOperations(failedOps, state, 'S', ctx);
    expect((update.mock.calls[0]![5] as { recordedAttributes?: unknown }).recordedAttributes).toEqual({
      RepositoryId: 'cur-id',
    });
    // go-to-k/cdkd#6104: and that record's accepted drops.
    expect(update.mock.calls[0]![5]).toHaveProperty('recordedCreateOnlyDrops', ['CurDrop']);
  });

  it('force-reverts a failed UPDATE with previous-vs-attempted diff sides', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx, events } = makeCtx({ update });
    const prev = res({ physicalId: 'phys-B', properties: { a: 1 } });
    const failedOps: FailedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'phys-B',
        previousState: prev,
        attemptedProperties: { a: 2 },
      },
    ];
    // A failed UPDATE leaves state at the pre-op values (props equal prev) —
    // the revert must STILL run (remote state unknown), unlike the completed
    // path's deep-equal skip.
    const state: Record<string, ResourceState> = {
      B: res({ physicalId: 'phys-B', properties: { a: 1 } }),
    };
    const afterOp = vi.fn();
    const result = await replayFailedOperations(failedOps, state, 'S', ctx, { afterOp });
    // Diff sides: desired = previous props, previous = ATTEMPTED props, so a
    // patch-based provider generates ops undoing the half-applied update.
    expect(update).toHaveBeenCalledWith(
      'B',
      'phys-B',
      'AWS::S3::Bucket',
      { a: 1 },
      { a: 2 },
      // `expectedRegion` is `ctx.region`, threaded for issue #2301 item 1 so a
      // Cloud-Control-routed revert cannot be applied from the wrong region.
      { maskSecrets: expect.any(Function), markAttempted: expect.any(Function), beforeReplace: expect.any(Function), beforeOldDelete: expect.any(Function), expectedRegion: 'us-east-1', replayingState: true, runningOperationWaits: { count: 0 }, previousIsAttempted: true, recordSecretProperties: new Set(), recordedAttributes: {}, removedProperties: new Set() }
    );
    expect(state.B).toBe(prev);
    expect(result.failures).toBe(0);
    expect(afterOp).toHaveBeenCalledWith('B');
    expect(events.map((e) => e.eventType)).toContain('ROLLBACK_RESOURCE_SUCCEEDED');
  });

  it("the 'revert-failed-update' arm wraps provider.update in withRetry (issue #1461)", async () => {
    // Twin of the `revert`-arm guard in the replayRollback block: same
    // best-effort catch, same newly-read-issuing provider update.
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update });
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1 } });
    const failedOps: FailedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev, attemptedProperties: { a: 2 } },
    ];
    const state = { B: resT({ physicalId: 'phys-B', properties: { a: 1 } }) };

    const result = await replayFailedOperations(failedOps, state, 'S', ctx);

    expect(result.failures).toBe(0);
    expect(update).toHaveBeenCalledWith('B', 'phys-B', 'T', { a: 1 }, { a: 2 }, { maskSecrets: expect.any(Function), markAttempted: expect.any(Function), beforeReplace: expect.any(Function), beforeOldDelete: expect.any(Function), expectedRegion: 'us-east-1', replayingState: true, runningOperationWaits: { count: 0 }, previousIsAttempted: true, recordSecretProperties: new Set(), recordedAttributes: {}, removedProperties: new Set() });
    // Two loops since go-to-k/cdkd#6843: the outer unsettled-revert wait and
    // the inner default transient schedule, both labelled with the id.
    expect(vi.mocked(withRetry)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(withRetry).mock.calls.map((c) => c[1])).toEqual(['B', 'B']);
  });

  it("the 'revert-failed-update' arm records the provider's effectiveProperties (issue #1644)", async () => {
    // Twin of the `revert`-arm pin: this arm wrote `op.previousState` back
    // verbatim too, so a narrowing announced on the force-revert path was
    // dropped exactly the same way.
    const update = vi
      .fn()
      .mockResolvedValue({ physicalId: 'phys-B', effectiveProperties: { a: 1, b: 'tcp' } });
    const { ctx } = makeCtx({ update });
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1, b: 6 } });
    const failedOps: FailedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev, attemptedProperties: { a: 2, b: 6 } },
    ];
    const state = { B: resT({ physicalId: 'phys-B', properties: { a: 2, b: 6 } }) };

    const result = await replayFailedOperations(failedOps, state, 'S', ctx);

    expect(result.failures).toBe(0);
    expect(state['B']!.properties).toEqual({ a: 1, b: 'tcp' });
    expect(state['B']!.physicalId).toBe('phys-B');
    expect(prev.properties).toEqual({ a: 1, b: 6 });
  });

  it("the 'revert-failed-update' arm keeps previousState verbatim without a narrowing (issue #1644)", async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update });
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1 } });
    const failedOps: FailedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev, attemptedProperties: { a: 2 } },
    ];
    const state = { B: resT({ physicalId: 'phys-B', properties: { a: 2 } }) };

    await replayFailedOperations(failedOps, state, 'S', ctx);

    expect(state['B']).toBe(prev);
  });

  it("the 'revert-failed-update' arm honors disableOuterRetry and threads isInterrupted (issue #1461)", async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update, disableOuterRetry: true });
    const prev = res({ resourceType: 'Custom::X', physicalId: 'phys-B', properties: { a: 1 } });
    const failedOps: FailedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'Custom::X', physicalId: 'phys-B', previousState: prev, attemptedProperties: { a: 2 } },
    ];
    const state = { B: res({ resourceType: 'Custom::X', physicalId: 'phys-B', properties: { a: 1 } }) };

    await replayFailedOperations(failedOps, state, 'S', ctx);
    expect(update).toHaveBeenCalledTimes(1);
    expect(vi.mocked(withRetry)).not.toHaveBeenCalled();

    // And the retrying (non-opt-out) path carries the interrupt hook.
    vi.mocked(withRetry).mockClear();
    const { ctx: retryCtx } = makeCtx({ update: vi.fn().mockResolvedValue({}) });
    const isInterrupted = () => false;
    await replayFailedOperations(
      failedOps,
      { B: res({ resourceType: 'Custom::X', physicalId: 'phys-B', properties: { a: 1 } }) },
      'S',
      retryCtx,
      { isInterrupted }
    );
    const opts = vi.mocked(withRetry).mock.calls[0]?.[2] as
      | { isInterrupted?: () => boolean; onInterrupted?: () => Error }
      | undefined;
    expect(opts?.isInterrupted).toBe(isInterrupted);
    expect(opts?.onInterrupted?.()).toBeInstanceOf(Error);
  });

  it("the 'revert-failed' arm threads ctx.region too, on its own call site (issue #2301)", async () => {
    // The twin of the `revert`-arm fence: this is a SECOND `provider.update`
    // call site in this file, so one threaded and one not is exactly the shape
    // that ships half a fix.
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update }, 'ap-northeast-1');
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1 } });
    const failedOps: FailedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev, attemptedProperties: { a: 2 } },
    ];
    const state = { B: resT({ physicalId: 'phys-B', properties: { a: 1 } }) };

    await replayFailedOperations(failedOps, state, 'S', ctx);

    const context = update.mock.calls[0]![5] as { expectedRegion?: string };
    expect(context.expectedRegion).toBe('ap-northeast-1');
    expect(context.expectedRegion).not.toBe('us-east-1');
  });

  it('falls back to current props as the previous side when attemptedProperties absent', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx({ update });
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1 } });
    const failedOps: FailedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev },
    ];
    const state = { B: resT({ physicalId: 'phys-B', properties: { a: 1 } }) };
    await replayFailedOperations(failedOps, state, 'S', ctx);
    expect(update).toHaveBeenCalledWith('B', 'phys-B', 'T', { a: 1 }, { a: 1 }, { maskSecrets: expect.any(Function), markAttempted: expect.any(Function), beforeReplace: expect.any(Function), beforeOldDelete: expect.any(Function), expectedRegion: 'us-east-1', replayingState: true, runningOperationWaits: { count: 0 }, recordSecretProperties: new Set(), recordedAttributes: {}, removedProperties: new Set() });
  });

  it('deletes a partially-recorded failed CREATE and drops it from state', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    const failedOps: FailedOperation[] = [
      { logicalId: 'C', changeType: 'CREATE', resourceType: 'T', physicalId: 'pC' },
    ];
    const state: Record<string, ResourceState> = { C: resT({ physicalId: 'pC' }) };
    const result = await replayFailedOperations(failedOps, state, 'S', ctx);
    expect(del).toHaveBeenCalledWith('C', 'pC', 'T', undefined, {
      expectedRegion: 'us-east-1',
      stackHoldersStillAttached: true, // go-to-k/cdkd#6770: the failed run made it
      deletionPolicy: 'Delete',
      recordedAttributes: {},
      maskSecrets: expect.any(Function),
    });
    expect(state.C).toBeUndefined();
    expect(result.failures).toBe(0);
  });

  it('failed CREATE with nothing recorded warns; failed DELETE is a silent noop', async () => {
    const { ctx } = makeCtx({});
    const failedOps: FailedOperation[] = [
      { logicalId: 'C', changeType: 'CREATE', resourceType: 'T' },
      { logicalId: 'D', changeType: 'DELETE', resourceType: 'T', previousState: resT(), physicalId: 'pD' },
    ];
    const result = await replayFailedOperations(failedOps, { D: resT({ physicalId: 'pD' }) }, 'S', ctx);
    expect(result.warnings).toBe(1); // only the CREATE-unknown warns
    expect(result.failures).toBe(0);
    // Skips are HANDLED (warning shown once) — nothing remains pending.
    expect(result.remainingFailedOps).toEqual([]);
  });

  it('partial success: only the failed / unprocessed ops remain pending (per-op strip)', async () => {
    // Two failed UPDATEs; the revert of A succeeds, the revert of B throws.
    const update = vi
      .fn()
      .mockImplementation((logicalId: string) =>
        logicalId === 'B'
          ? Promise.reject(new Error('boom'))
          : Promise.resolve({ physicalId: 'pA' })
      );
    const { ctx } = makeCtx({ update });
    const opA: FailedOperation = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'T',
      physicalId: 'pA',
      previousState: resT({ physicalId: 'pA', properties: { a: 1 } }),
      attemptedProperties: { a: 2 },
    };
    const opB: FailedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'T',
      physicalId: 'pB',
      previousState: resT({ physicalId: 'pB', properties: { b: 1 } }),
      attemptedProperties: { b: 2 },
    };
    const state = {
      A: resT({ physicalId: 'pA', properties: { a: 1 } }),
      B: resT({ physicalId: 'pB', properties: { b: 1 } }),
    };
    const result = await replayFailedOperations([opA, opB], state, 'S', ctx);
    expect(result.failures).toBe(1);
    // A was reverted — it must NOT be re-issued on a re-run; B stays.
    expect(result.remainingFailedOps).toEqual([opB]);
  });

  it('interrupt mid-replay keeps the unprocessed ops pending', async () => {
    // Reverse iteration: B (last) replays first, then the interrupt fires
    // before A is reached — A must remain pending.
    let calls = 0;
    const update = vi.fn().mockImplementation(() => {
      calls++;
      return Promise.resolve({ physicalId: 'p' });
    });
    const { ctx } = makeCtx({ update });
    const opA: FailedOperation = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'T',
      physicalId: 'pA',
      previousState: resT({ physicalId: 'pA', properties: { a: 1 } }),
    };
    const opB: FailedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'T',
      physicalId: 'pB',
      previousState: resT({ physicalId: 'pB', properties: { b: 1 } }),
    };
    const state = {
      A: resT({ physicalId: 'pA' }),
      B: resT({ physicalId: 'pB' }),
    };
    const result = await replayFailedOperations([opA, opB], state, 'S', ctx, {
      isInterrupted: () => calls >= 1,
    });
    expect(result.interrupted).toBe(true);
    expect(result.remainingFailedOps).toEqual([opA]);
  });

  it('a revert failure is caught, counted, and emits ROLLBACK_RESOURCE_FAILED', async () => {
    const update = vi.fn().mockRejectedValue(new Error('boom'));
    const { ctx, events } = makeCtx({ update });
    const failedOps: FailedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: 'T',
        physicalId: 'phys-B',
        previousState: resT({ physicalId: 'phys-B', properties: { a: 1 } }),
        attemptedProperties: { a: 2 },
      },
    ];
    const state = { B: resT({ physicalId: 'phys-B', properties: { a: 1 } }) };
    const result = await replayFailedOperations(failedOps, state, 'S', ctx);
    expect(result.failures).toBe(1);
    expect(events.map((e) => e.eventType)).toContain('ROLLBACK_RESOURCE_FAILED');
  });

  it('stops early when isInterrupted flips true', async () => {
    const update = vi.fn().mockResolvedValue({});
    const { ctx } = makeCtx({ update });
    const failedOps: FailedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'p', previousState: resT() },
    ];
    const result = await replayFailedOperations(failedOps, { B: resT() }, 'S', ctx, {
      isInterrupted: () => true,
    });
    expect(update).not.toHaveBeenCalled();
    expect(result.interrupted).toBe(true);
  });

  it('emitEnvelope wraps a failed-only replay in ROLLBACK_STARTED/FINISHED', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'p' });
    const { ctx, events } = makeCtx({ update });
    const failedOps: FailedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: 'T',
        physicalId: 'p',
        previousState: resT({ physicalId: 'p', properties: { a: 1 } }),
        attemptedProperties: { a: 2 },
      },
    ];
    await replayFailedOperations(failedOps, { B: resT({ physicalId: 'p' }) }, 'S', ctx, {
      emitEnvelope: true,
    });
    const types = events.map((e) => e.eventType);
    expect(types[0]).toBe('ROLLBACK_STARTED');
    expect(types[types.length - 1]).toBe('ROLLBACK_FINISHED');
    // Default (no emitEnvelope): no envelope events.
    const { ctx: ctx2, events: events2 } = makeCtx({ update });
    await replayFailedOperations(failedOps, { B: resT({ physicalId: 'p' }) }, 'S', ctx2);
    expect(events2.map((e) => e.eventType)).not.toContain('ROLLBACK_STARTED');
  });
});

/**
 * `DeletionPolicy: Snapshot` on a rolled-back CREATE (issue #1358). Before
 * the fix this whole matrix ORPHANED the resource — untracked and billing.
 * Each case pins the CALL SITE, not just the classifier.
 */
describe('replayRollback — DeletionPolicy: Snapshot on a rolled-back CREATE (#1358)', () => {
  const fakeClients = {
    ec2: {},
    redshift: {},
    elastiCache: {},
  } as unknown as NonNullable<RollbackExecutorContext['finalSnapshotClients']>;

  beforeEach(() => {
    // Explicit reset, redundant with `mockReset: true` in vite.config.ts, which
    // resets every mock before each test. The default answer below is re-set
    // after it.
    vi.mocked(createPreDeleteFinalSnapshot).mockReset();
    vi.mocked(createPreDeleteFinalSnapshot).mockResolvedValue('snap-1');
  });

  function snapshotOp(
    resourceType: string,
    provisionedBy?: 'sdk' | 'cc-api'
  ): CompletedOperation {
    return {
      logicalId: 'Res',
      changeType: 'CREATE',
      resourceType,
      physicalId: 'phys-res',
      ...(provisionedBy && { provisionedBy }),
    };
  }

  function snapshotState(
    resourceType: string,
    provisionedBy?: 'sdk' | 'cc-api'
  ): Record<string, ResourceState> {
    return {
      Res: resT({
        physicalId: 'phys-res',
        resourceType,
        deletionPolicy: 'Snapshot' as const,
        ...(provisionedBy && { provisionedBy }),
      }),
    };
  }

  it('atomic type on the SDK route: threads finalSnapshotIdentifier into the delete', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, events } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = snapshotState('AWS::RDS::DBInstance');
    const result = await replayRollback(
      [snapshotOp('AWS::RDS::DBInstance')],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(del).toHaveBeenCalledOnce();
    expect(del.mock.calls[0][4]).toEqual(
      expect.objectContaining({
        finalSnapshotIdentifier: expect.stringMatching(/^phys-res-final-\d{8}-\d{6}$/),
      })
    );
    // No pre-delete snapshot for an atomic type — the delete API takes it.
    expect(vi.mocked(createPreDeleteFinalSnapshot)).not.toHaveBeenCalled();
    expect(state['Res']).toBeUndefined();
    expect(events.map((e) => e.eventType)).toContain('ROLLBACK_RESOURCE_SUCCEEDED');
  });

  it('atomic record routed via cc-api with no hand-off: REFUSES (no delete, counted as a failure, stays in state)', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, events } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = snapshotState('AWS::Neptune::DBCluster', 'cc-api');
    const result = await replayRollback(
      [{ ...snapshotOp('AWS::Neptune::DBCluster'), properties: { GlobalClusterIdentifier: 'g1' } }],
      state,
      'S',
      ctx
    );
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    // NOT orphaned — the record survives so a re-run (or --skip-final-snapshot)
    // can finish the job.
    expect(state['Res']).toBeDefined();
    expect(events.map((e) => e.eventType)).toContain('ROLLBACK_RESOURCE_FAILED');
  });

  it('go-to-k/cdkd#8543: a DocDB cluster routed via cc-api is deleted with the identifier', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = snapshotState('AWS::DocDB::DBCluster', 'cc-api');
    const result = await replayRollback([snapshotOp('AWS::DocDB::DBCluster')], state, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0]![4]).toMatchObject({
      finalSnapshotIdentifier: expect.stringMatching(/^phys-res-final-\d{8}-\d{6}$/),
    });
    expect(state['Res']).toBeUndefined();
  });

  it('go-to-k/cdkd#7906: an RDS instance routed via cc-api is deleted with the identifier', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = snapshotState('AWS::RDS::DBInstance', 'cc-api');
    const result = await replayRollback(
      [snapshotOp('AWS::RDS::DBInstance')],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0]![4]).toMatchObject({
      finalSnapshotIdentifier: expect.stringMatching(/^phys-res-final-\d{8}-\d{6}$/),
    });
    expect(state['Res']).toBeUndefined();
  });

  it('go-to-k/cdkd#7906: a cc-api Neptune cluster whose op bag names a global cluster: REFUSED before the delete', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = snapshotState('AWS::Neptune::DBCluster', 'cc-api');
    const result = await replayRollback(
      [{ ...snapshotOp('AWS::Neptune::DBCluster'), properties: { GlobalClusterIdentifier: 'g1' } }],
      state,
      'S',
      ctx
    );
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(state['Res']).toBeDefined();
  });

  it("atomic type falls back to the op's routing when the state record has none", async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const result = await replayRollback(
      [
        {
          ...snapshotOp('AWS::Neptune::DBCluster', 'cc-api'),
          properties: { GlobalClusterIdentifier: 'g1' },
        },
      ],
      snapshotState('AWS::Neptune::DBCluster'),
      'S',
      ctx
    );
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
  });

  it('judges the snapshot gate against the SAME routing the delete uses', async () => {
    // The cc-api refusal is only meaningful if it judges the route the delete
    // will actually take. Both now resolve through `effectiveProvisionedBy`
    // (state record first, journaled op as the legacy fallback), so a record
    // that says cc-api cannot be refused-by-the-gate while the delete quietly
    // routes to the SDK provider (or vice versa).
    const del = vi.fn().mockResolvedValue(undefined);
    const getProviderFor = vi.fn().mockReturnValue({ provider: { delete: del } });
    const { ctx } = makeCtx({ delete: del });
    ctx.providerRegistry = {
      getProviderFor,
    } as unknown as RollbackExecutorContext['providerRegistry'];
    // Plain (non-Snapshot) delete so the run reaches the provider lookup.
    const state = {
      Res: res({ physicalId: 'phys-res', resourceType: 'AWS::S3::Bucket', provisionedBy: 'cc-api' }),
    };
    const result = await replayRollback(
      // The journaled op carries NO routing (legacy journal shape).
      [
        {
          logicalId: 'Res',
          changeType: 'CREATE' as const,
          resourceType: 'AWS::S3::Bucket',
          physicalId: 'phys-res',
        },
      ],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(getProviderFor).toHaveBeenCalledWith(
      expect.objectContaining({ provisionedBy: 'cc-api' })
    );
  });

  it('pre-delete type: snapshots FIRST with the context clients, then plain-deletes', async () => {
    const testStart = Date.now();
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = snapshotState('AWS::ElastiCache::ReplicationGroup', 'cc-api');
    state['Res']!.attributes = { FromTheRecord: 'x' };
    const result = await replayRollback(
      [snapshotOp('AWS::ElastiCache::ReplicationGroup')],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(vi.mocked(createPreDeleteFinalSnapshot)).toHaveBeenCalledWith(
      'AWS::ElastiCache::ReplicationGroup',
      'phys-res',
      'Res',
      fakeClients,
      expect.anything(),
      { attemptStartedAt: expect.any(Number), recorded: { recordedAttributes: { FromTheRecord: 'x' } } }
    );
    // go-to-k/cdkd#6473: the attempt start this delete began at.
    const attempt = (vi.mocked(createPreDeleteFinalSnapshot).mock.calls[0]![5] as { attemptStartedAt: number })
      .attemptStartedAt;
    expect(attempt).toBeGreaterThanOrEqual(testStart);
    expect(attempt).toBeLessThanOrEqual(Date.now());
    expect(del).toHaveBeenCalledOnce();
    // Pre-delete types have no atomic delete parameter.
    expect(
      (del.mock.calls[0][4] as Record<string, unknown>)['finalSnapshotIdentifier']
    ).toBeUndefined();
    // Snapshot before delete, never after.
    expect(
      vi.mocked(createPreDeleteFinalSnapshot).mock.invocationCallOrder[0]!
    ).toBeLessThan(del.mock.invocationCallOrder[0]!);
    expect(state['Res']).toBeUndefined();
  });

  it('pre-delete type with NO context clients: falls back to the process-global set (#1363)', async () => {
    // The `ctx.finalSnapshotClients ?? getAwsClients()` fallback arm — taken
    // by any caller that does not pin a region-scoped set (a legacy embedder,
    // or the engine before #1358 threaded its own). Untested until #1363, so
    // a fallback that silently resolved to `undefined` would have gone
    // unnoticed until it reached AWS.
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    expect(ctx.finalSnapshotClients).toBeUndefined();
    const state = snapshotState('AWS::EC2::Volume', 'cc-api');
    const result = await replayRollback([snapshotOp('AWS::EC2::Volume')], state, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(vi.mocked(createPreDeleteFinalSnapshot).mock.calls[0]![3]).toBe(processGlobalClients);
    expect(del).toHaveBeenCalledOnce();
    expect(state['Res']).toBeUndefined();
  });

  it('state record wins over the journaled op in BOTH directions (record sdk, op cc-api) (#1363)', async () => {
    // The sibling case above pins record-absent -> op-wins. This is the
    // inverse: the record says the resource is SDK-routed while a stale
    // journal entry says cc-api. The record is what state says AWS holds
    // right now, so the snapshot gate must NOT refuse and the delete must
    // take the SDK route — one routing source for both.
    const del = vi.fn().mockResolvedValue(undefined);
    const getProviderFor = vi.fn().mockReturnValue({ provider: { delete: del } });
    const { ctx } = makeCtx({ delete: del });
    ctx.providerRegistry = {
      getProviderFor,
    } as unknown as RollbackExecutorContext['providerRegistry'];
    ctx.finalSnapshotClients = fakeClients;
    const state = snapshotState('AWS::RDS::DBInstance', 'sdk');
    const result = await replayRollback(
      [snapshotOp('AWS::RDS::DBInstance', 'cc-api')],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(getProviderFor).toHaveBeenCalledWith(expect.objectContaining({ provisionedBy: 'sdk' }));
    expect(
      (del.mock.calls[0]![4] as Record<string, unknown>)['finalSnapshotIdentifier']
    ).toMatch(/^phys-res-final-\d{8}-\d{6}$/);
    expect(state['Res']).toBeUndefined();
  });

  it('pre-delete snapshot failure aborts the delete (resource kept, failure counted)', async () => {
    vi.mocked(createPreDeleteFinalSnapshot).mockRejectedValueOnce(new Error('snapshot boom'));
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = snapshotState('AWS::EC2::Volume', 'cc-api');
    const result = await replayRollback([snapshotOp('AWS::EC2::Volume')], state, 'S', ctx);
    // Assert the SNAPSHOT branch is what failed. Without this the test also
    // passes via the unsupported-refusal branch (same `failures: 1`, same
    // un-called delete) if EC2 Volume ever left PRE_DELETE_SNAPSHOT_TYPES.
    expect(vi.mocked(createPreDeleteFinalSnapshot)).toHaveBeenCalledOnce();
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(state['Res']).toBeDefined();
  });

  it('Snapshot-tagged type cdkd cannot snapshot: REFUSES instead of orphaning', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = snapshotState('AWS::S3::Bucket');
    const result = await replayRollback([snapshotOp('AWS::S3::Bucket')], state, 'S', ctx);
    expect(del).not.toHaveBeenCalled();
    expect(vi.mocked(createPreDeleteFinalSnapshot)).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(state['Res']).toBeDefined();
  });

  it('--skip-final-snapshot: plain delete, no snapshot, no identifier', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    ctx.skipFinalSnapshot = true;
    const state = snapshotState('AWS::RDS::DBInstance');
    const result = await replayRollback(
      [snapshotOp('AWS::RDS::DBInstance')],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(vi.mocked(createPreDeleteFinalSnapshot)).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalledOnce();
    expect(
      (del.mock.calls[0][4] as Record<string, unknown>)['finalSnapshotIdentifier']
    ).toBeUndefined();
    expect(state['Res']).toBeUndefined();
  });

  it('--skip-final-snapshot ALSO covers the otherwise-refused shapes', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    ctx.skipFinalSnapshot = true;
    const state = snapshotState('AWS::RDS::DBInstance', 'cc-api');
    const result = await replayRollback(
      [snapshotOp('AWS::RDS::DBInstance')],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(del).toHaveBeenCalledOnce();
    expect(state['Res']).toBeUndefined();
  });

  it('Retain still ORPHANS (unchanged) — the policy says keep the resource', async () => {
    const del = vi.fn();
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state: Record<string, ResourceState> = {
      Res: res({
        physicalId: 'phys-res',
        resourceType: 'AWS::RDS::DBInstance',
        deletionPolicy: 'Retain' as const,
      }),
    };
    const result = await replayRollback(
      [snapshotOp('AWS::RDS::DBInstance')],
      state,
      'S',
      ctx
    );
    expect(del).not.toHaveBeenCalled();
    expect(vi.mocked(createPreDeleteFinalSnapshot)).not.toHaveBeenCalled();
    expect(result.failures).toBe(0);
    expect(state['Res']).toBeUndefined();
  });

  it('RetainExceptOnCreate still DELETES plainly (unchanged)', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state: Record<string, ResourceState> = {
      Res: res({
        physicalId: 'phys-res',
        resourceType: 'AWS::RDS::DBInstance',
        deletionPolicy: 'RetainExceptOnCreate' as const,
      }),
    };
    const result = await replayRollback(
      [snapshotOp('AWS::RDS::DBInstance')],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(vi.mocked(createPreDeleteFinalSnapshot)).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalledOnce();
    expect(
      (del.mock.calls[0][4] as Record<string, unknown>)['finalSnapshotIdentifier']
    ).toBeUndefined();
    expect(state['Res']).toBeUndefined();
  });
});

/**
 * `DeletionPolicy` on a FAILED in-flight CREATE — `cdkd rollback
 * --revert-failed`'s `delete-failed-create` (issue #1362, the sibling path
 * #1358 deliberately left out of scope).
 *
 * Before the fix this branch read NO policy at all: a `Snapshot` resource
 * whose CREATE failed after AWS had already provisioned it (physical id
 * recorded — the precondition `classifyFailedOp` requires) was deleted with
 * no final snapshot and no refusal, and a `Retain` one was deleted outright.
 * Each case pins the CALL SITE, not just the classifier.
 */
describe('replayFailedOperations — DeletionPolicy on a FAILED CREATE (#1362)', () => {
  const fakeClients = {
    ec2: {},
    redshift: {},
    elastiCache: {},
  } as unknown as NonNullable<RollbackExecutorContext['finalSnapshotClients']>;

  beforeEach(() => {
    vi.mocked(createPreDeleteFinalSnapshot).mockReset();
    vi.mocked(createPreDeleteFinalSnapshot).mockResolvedValue('snap-1');
    // The logger is shared across the file; the refusal cases below assert on
    // its text, so drain it per-test.
    (silentLogger.warn as ReturnType<typeof vi.fn>).mockClear();
    (silentLogger.info as ReturnType<typeof vi.fn>).mockClear();
  });

  /** Every `logger.<level>` line emitted by the replay under test. */
  function loggedLines(level: 'info' | 'warn' = 'warn'): string[] {
    return (silentLogger[level] as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
  }

  function failedCreate(resourceType: string, provisionedBy?: 'sdk' | 'cc-api'): FailedOperation {
    return {
      logicalId: 'Res',
      changeType: 'CREATE',
      resourceType,
      physicalId: 'phys-res',
      attemptedProperties: { Size: 1 },
      ...(provisionedBy && { provisionedBy }),
    };
  }

  function stateWithPolicy(
    resourceType: string,
    deletionPolicy: ResourceState['deletionPolicy'],
    provisionedBy?: 'sdk' | 'cc-api'
  ): Record<string, ResourceState> {
    return {
      Res: res({
        physicalId: 'phys-res',
        resourceType,
        ...(deletionPolicy && { deletionPolicy }),
        ...(provisionedBy && { provisionedBy }),
      }),
    };
  }

  describe('classifyFailedOp', () => {
    it('Retain → orphan-failed-create-retain', () => {
      expect(
        classifyFailedOp(
          failedCreate('AWS::EC2::Volume'),
          stateWithPolicy('AWS::EC2::Volume', 'Retain')
        )
      ).toBe('orphan-failed-create-retain');
    });

    it('Snapshot → delete-failed-create-with-final-snapshot', () => {
      expect(
        classifyFailedOp(
          failedCreate('AWS::EC2::Volume'),
          stateWithPolicy('AWS::EC2::Volume', 'Snapshot')
        )
      ).toBe('delete-failed-create-with-final-snapshot');
    });

    it.each([
      ['AWS::RDS::DBCluster', 'delete-failed-create-with-final-snapshot'],
      ['AWS::RDS::DBInstance', 'delete-failed-create-with-final-snapshot'],
      ['AWS::EC2::Volume', 'delete-failed-create'],
    ])('NO policy on %s → the CloudFormation default (issue #4030)', (type, expected) => {
      expect(classifyFailedOp(failedCreate(type), stateWithPolicy(type, undefined))).toBe(
        expected
      );
    });

    it('RetainExceptOnCreate → delete-failed-create (this IS the on-create case it opts out of)', () => {
      expect(
        classifyFailedOp(
          failedCreate('AWS::EC2::Volume'),
          stateWithPolicy('AWS::EC2::Volume', 'RetainExceptOnCreate')
        )
      ).toBe('delete-failed-create');
    });

    it('Delete → delete-failed-create (default polarity unchanged)', () => {
      expect(
        classifyFailedOp(
          failedCreate('AWS::EC2::Volume'),
          stateWithPolicy('AWS::EC2::Volume', 'Delete')
        )
      ).toBe('delete-failed-create');
    });

    it('no recorded physical id wins over the policy (nothing was provisioned)', () => {
      // The reachability precondition for the whole matrix: no physical id
      // means AWS may never have created anything, so a Retain record must
      // NOT turn into an "orphan" of a resource that might not exist.
      const op: FailedOperation = {
        logicalId: 'Res',
        changeType: 'CREATE',
        resourceType: 'AWS::EC2::Volume',
      };
      expect(classifyFailedOp(op, stateWithPolicy('AWS::EC2::Volume', 'Retain'))).toBe(
        'skip-failed-unknown'
      );
    });

    it('an EMPTY physical id is treated as none, not as a delete target', () => {
      // `''` is falsy but not `undefined`; an `=== undefined` guard would let
      // it through to `buildFinalSnapshotIdentifier('')` and a delete against
      // an empty id. Unreachable from today's deploy engine, guarded anyway.
      const op: FailedOperation = {
        logicalId: 'Res',
        changeType: 'CREATE',
        resourceType: 'AWS::EC2::Volume',
        physicalId: '',
      };
      expect(classifyFailedOp(op, stateWithPolicy('AWS::EC2::Volume', 'Snapshot'))).toBe(
        'skip-failed-unknown'
      );
    });

    it('a policy on a record whose physical id does NOT match is never consulted', () => {
      // The mismatch guard runs FIRST: a Retain record for a DIFFERENT
      // physical resource must not turn into an orphan of that resource.
      const state = stateWithPolicy('AWS::EC2::Volume', 'Retain');
      state['Res']!.physicalId = 'other-phys';
      expect(classifyFailedOp(failedCreate('AWS::EC2::Volume'), state)).toBe(
        'skip-failed-mismatch'
      );
    });
  });

  it('Retain: leaves the resource in AWS and drops the record (no delete)', async () => {
    const del = vi.fn();
    const { ctx, events } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = stateWithPolicy('AWS::EC2::Volume', 'Retain');
    const result = await replayFailedOperations(
      [failedCreate('AWS::EC2::Volume')],
      state,
      'S',
      ctx
    );
    expect(del).not.toHaveBeenCalled();
    expect(vi.mocked(createPreDeleteFinalSnapshot)).not.toHaveBeenCalled();
    expect(result.failures).toBe(0);
    expect(result.remainingFailedOps).toEqual([]);
    expect(state['Res']).toBeUndefined();
    expect(events.map((e) => e.eventType)).toContain('ROLLBACK_RESOURCE_SUCCEEDED');
  });

  it('Snapshot on an atomic SDK-routed type: threads the identifier into the delete', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = stateWithPolicy('AWS::RDS::DBInstance', 'Snapshot');
    const result = await replayFailedOperations(
      [failedCreate('AWS::RDS::DBInstance')],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(del).toHaveBeenCalledOnce();
    expect(del.mock.calls[0]![4]).toEqual(
      expect.objectContaining({
        finalSnapshotIdentifier: expect.stringMatching(/^phys-res-final-\d{8}-\d{6}$/),
      })
    );
    // The attempted properties keep flowing (issue #1340 data-guard opt-ins).
    expect(del.mock.calls[0]![3]).toEqual({ Size: 1 });
    expect(vi.mocked(createPreDeleteFinalSnapshot)).not.toHaveBeenCalled();
    expect(state['Res']).toBeUndefined();
  });

  it('Snapshot on a pre-delete type: snapshots FIRST with the context clients, then deletes', async () => {
    const testStart = Date.now();
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = stateWithPolicy('AWS::EC2::Volume', 'Snapshot', 'cc-api');
    state['Res']!.attributes = { FromTheRecord: 'x' };
    const result = await replayFailedOperations(
      [failedCreate('AWS::EC2::Volume')],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(vi.mocked(createPreDeleteFinalSnapshot)).toHaveBeenCalledWith(
      'AWS::EC2::Volume',
      'phys-res',
      'Res',
      fakeClients,
      expect.anything(),
      { attemptStartedAt: expect.any(Number), recorded: { recordedAttributes: { FromTheRecord: 'x' } } }
    );
    // go-to-k/cdkd#6473: the attempt start this delete began at.
    const attempt = (vi.mocked(createPreDeleteFinalSnapshot).mock.calls[0]![5] as { attemptStartedAt: number })
      .attemptStartedAt;
    expect(attempt).toBeGreaterThanOrEqual(testStart);
    expect(attempt).toBeLessThanOrEqual(Date.now());
    expect(
      vi.mocked(createPreDeleteFinalSnapshot).mock.invocationCallOrder[0]!
    ).toBeLessThan(del.mock.invocationCallOrder[0]!);
    expect(
      (del.mock.calls[0]![4] as Record<string, unknown>)['finalSnapshotIdentifier']
    ).toBeUndefined();
    expect(state['Res']).toBeUndefined();
  });

  it('Snapshot: a snapshot failure ABORTS the delete and keeps the op for a re-run', async () => {
    // The load-bearing property of the strict option: a half-created
    // resource that is not snapshot-capable YET becomes snapshot-able once
    // it settles, so refusing preserves the data a plain delete would lose.
    vi.mocked(createPreDeleteFinalSnapshot).mockRejectedValueOnce(new Error('still creating'));
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, events } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = stateWithPolicy('AWS::EC2::Volume', 'Snapshot', 'cc-api');
    const op = failedCreate('AWS::EC2::Volume');
    const result = await replayFailedOperations([op], state, 'S', ctx);
    expect(vi.mocked(createPreDeleteFinalSnapshot)).toHaveBeenCalledOnce();
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(state['Res']).toBeDefined();
    // Kept in the journal so `cdkd rollback --revert-failed` can retry once
    // the resource settles (or with --skip-final-snapshot).
    expect(result.remainingFailedOps).toEqual([op]);
    expect(events.map((e) => e.eventType)).toContain('ROLLBACK_RESOURCE_FAILED');
  });

  it('Snapshot on a cc-api-routed atomic record with no hand-off: REFUSES (Cloud Control cannot snapshot)', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = stateWithPolicy('AWS::Neptune::DBCluster', 'Snapshot', 'cc-api');
    const op = {
      ...failedCreate('AWS::Neptune::DBCluster'),
      attemptedProperties: { GlobalClusterIdentifier: 'g1' },
    };
    const result = await replayFailedOperations([op], state, 'S', ctx);
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(state['Res']).toBeDefined();
    expect(result.remainingFailedOps).toEqual([op]);
    // Pin WHICH refusal fired: without this the case also passes via the
    // unsupported-shape arm below (same failures/kept-record/no-delete
    // outcome), so a matrix that collapsed to always-refuse would look green.
    expect(loggedLines().some((l) => /cc-api/.test(l))).toBe(true);
  });

  it('go-to-k/cdkd#7906: a cc-api Neptune cluster whose attempted bag names a global cluster: REFUSED before the delete', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = stateWithPolicy('AWS::Neptune::DBCluster', 'Snapshot', 'cc-api');
    const op = {
      ...failedCreate('AWS::Neptune::DBCluster'),
      attemptedProperties: { GlobalClusterIdentifier: 'g1' },
    };
    const result = await replayFailedOperations([op], state, 'S', ctx);
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(state['Res']).toBeDefined();
    expect(loggedLines().some((l) => /no final-snapshot delete parameter/.test(l))).toBe(true);
  });

  it('Snapshot on a shape cdkd cannot snapshot: REFUSES instead of plain-deleting', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    const state = stateWithPolicy('AWS::S3::Bucket', 'Snapshot');
    const result = await replayFailedOperations([failedCreate('AWS::S3::Bucket')], state, 'S', ctx);
    expect(del).not.toHaveBeenCalled();
    expect(vi.mocked(createPreDeleteFinalSnapshot)).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(state['Res']).toBeDefined();
    // The OTHER refusal (see the cc-api case above): this shape has no
    // snapshot mechanism at all, so the message names the type, not a route.
    expect(loggedLines().some((l) => /does not implement final snapshots/.test(l))).toBe(true);
    expect(loggedLines().some((l) => /cc-api/.test(l))).toBe(false);
  });

  it('--skip-final-snapshot: plain delete, including the otherwise-refused shapes', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    ctx.finalSnapshotClients = fakeClients;
    ctx.skipFinalSnapshot = true;
    const state = stateWithPolicy('AWS::S3::Bucket', 'Snapshot');
    const result = await replayFailedOperations([failedCreate('AWS::S3::Bucket')], state, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(vi.mocked(createPreDeleteFinalSnapshot)).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalledOnce();
    expect(
      (del.mock.calls[0]![4] as Record<string, unknown>)['finalSnapshotIdentifier']
    ).toBeUndefined();
    // Issue #4029: the opt-out reaches the provider, so a Cloud Control-routed
    // RDS delete stays off the registry handler that snapshots on its own.
    expect((del.mock.calls[0]![4] as Record<string, unknown>)['skipFinalSnapshot']).toBe(true);
    expect((del.mock.calls[0]![4] as Record<string, unknown>)['deletionPolicy']).toBe('Snapshot');
    expect(state['Res']).toBeUndefined();
    // The outcome above is byte-identical to the PRE-#1362 policy-blind
    // delete, so it cannot bind on its own. The audit line is what says a
    // Snapshot-policy resource was destroyed WITHOUT its snapshot on purpose.
    expect(
      loggedLines('info').some((l) =>
        /DeletionPolicy: Snapshot NOT taken \(--skip-final-snapshot\)/.test(l)
      )
    ).toBe(true);
  });

  it('--skip-final-snapshot does NOT override Retain (that policy is not about snapshots)', async () => {
    const del = vi.fn();
    const { ctx } = makeCtx({ delete: del });
    ctx.skipFinalSnapshot = true;
    const state = stateWithPolicy('AWS::EC2::Volume', 'Retain');
    const result = await replayFailedOperations(
      [failedCreate('AWS::EC2::Volume')],
      state,
      'S',
      ctx
    );
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(0);
    expect(state['Res']).toBeUndefined();
  });

  it('judges the snapshot gate against the SAME routing the delete uses', async () => {
    // The state record wins over the journaled op, for both the gate and the
    // provider lookup — a record that says SDK cannot be refused by a gate
    // reading a stale cc-api journal entry (and vice versa).
    const del = vi.fn().mockResolvedValue(undefined);
    const getProviderFor = vi.fn().mockReturnValue({ provider: { delete: del } });
    const { ctx } = makeCtx({ delete: del });
    ctx.providerRegistry = {
      getProviderFor,
    } as unknown as RollbackExecutorContext['providerRegistry'];
    ctx.finalSnapshotClients = fakeClients;
    const state = stateWithPolicy('AWS::RDS::DBInstance', 'Snapshot', 'sdk');
    const result = await replayFailedOperations(
      [failedCreate('AWS::RDS::DBInstance', 'cc-api')],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(getProviderFor).toHaveBeenCalledWith(expect.objectContaining({ provisionedBy: 'sdk' }));
    expect(
      (del.mock.calls[0]![4] as Record<string, unknown>)['finalSnapshotIdentifier']
    ).toMatch(/^phys-res-final-\d{8}-\d{6}$/);
  });

  it('no policy: unchanged plain delete with the attempted properties', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ delete: del });
    const state = stateWithPolicy('AWS::EC2::Volume', undefined);
    const result = await replayFailedOperations(
      [failedCreate('AWS::EC2::Volume')],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(del).toHaveBeenCalledWith('Res', 'phys-res', 'AWS::EC2::Volume', { Size: 1 }, {
      expectedRegion: 'us-east-1',
      stackHoldersStillAttached: true, // go-to-k/cdkd#6770: the failed run made it
      deletionPolicy: 'Delete',
      recordedAttributes: {},
      maskSecrets: expect.any(Function),
    });
    expect(state['Res']).toBeUndefined();
  });
});

/**
 * Issue #1366: the rollback event must report the route the delete ACTUALLY
 * took, and the plan must carry that route so the CLI's preview can consult
 * the same mechanism matrix the replay runs.
 *
 * Both are only observable when the journaled op and the state record
 * DISAGREE — which is exactly the legacy-journal shape `effectiveProvisionedBy`
 * exists for, and why every case below sets the two to different values.
 */
describe('rollback route reporting + plan route stamping (#1366)', () => {
  function createOp(provisionedBy?: 'sdk' | 'cc-api'): CompletedOperation {
    return {
      logicalId: 'Res',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-res',
      ...(provisionedBy && { provisionedBy }),
    };
  }

  function recordWith(
    provisionedBy: 'sdk' | 'cc-api',
    deletionPolicy?: ResourceState['deletionPolicy']
  ): Record<string, ResourceState> {
    return {
      Res: res({
        physicalId: 'phys-res',
        resourceType: 'AWS::S3::Bucket',
        provisionedBy,
        ...(deletionPolicy && { deletionPolicy }),
      }),
    };
  }

  it('a completed-CREATE delete event reports the state record route, not the journaled one', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, events } = makeCtx({ delete: del });
    // Journal says sdk; the record (authoritative) says cc-api.
    await replayRollback([createOp('sdk')], recordWith('cc-api'), 'S', ctx);
    expect(events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED')?.provisionedBy).toBe(
      'cc-api'
    );
  });

  it('an orphan-retain event reports the record route, resolved BEFORE the record is dropped', async () => {
    // The orphan arm deletes the state record first, so a naive read after
    // the mutation would silently fall back to the journaled value.
    const { ctx, events } = makeCtx({ delete: vi.fn() });
    const state = recordWith('cc-api', 'Retain');
    await replayRollback([createOp('sdk')], state, 'S', ctx);
    expect(state['Res']).toBeUndefined();
    expect(events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED')?.provisionedBy).toBe(
      'cc-api'
    );
  });

  it('a failed-CREATE delete event reports the record route (--revert-failed)', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, events } = makeCtx({ delete: del });
    const failed: FailedOperation = {
      logicalId: 'Res',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-res',
      provisionedBy: 'sdk',
    };
    await replayFailedOperations([failed], recordWith('cc-api'), 'S', ctx);
    expect(events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED')?.provisionedBy).toBe(
      'cc-api'
    );
  });

  it('a failed-CREATE orphan event reports the record route, resolved before the drop', async () => {
    const { ctx, events } = makeCtx({ delete: vi.fn() });
    const state = recordWith('cc-api', 'Retain');
    const failed: FailedOperation = {
      logicalId: 'Res',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-res',
      provisionedBy: 'sdk',
    };
    await replayFailedOperations([failed], state, 'S', ctx);
    expect(state['Res']).toBeUndefined();
    expect(events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED')?.provisionedBy).toBe(
      'cc-api'
    );
  });

  it('planRollback stamps the record-first effective route onto each item', () => {
    const [item] = planRollback([createOp('sdk')], recordWith('cc-api'));
    expect(item!.effectiveProvisionedBy).toBe('cc-api');
  });

  it('planFailedOps stamps the record-first effective route onto each item', () => {
    const failed: FailedOperation = {
      logicalId: 'Res',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-res',
      provisionedBy: 'sdk',
    };
    const [item] = planFailedOps([failed], recordWith('cc-api'));
    expect(item!.effectiveProvisionedBy).toBe('cc-api');
  });

  it('falls back to the journaled route when the record carries none (legacy state)', () => {
    const state = { Res: res({ physicalId: 'phys-res', resourceType: 'AWS::S3::Bucket' }) };
    expect(planRollback([createOp('cc-api')], state)[0]!.effectiveProvisionedBy).toBe('cc-api');
  });
});

/**
 * The FAILED half of the same field (#1366). A Snapshot refusal is the most
 * likely rollback failure for this feature, and its event carried the
 * journaled route too.
 */
describe('ROLLBACK_RESOURCE_FAILED route reporting (#1366)', () => {
  // The orphan arms (#4426): each writes the route onto the replay scope before
  // its state save, so a failing save reports the RECORD's route. Also the only
  // cases a rejection from these arms must reach `replaySingle`'s catch through.
  for (const arm of ['orphan-retain', 'orphan-flag'] as const) {
    it(`${arm}: a failing state save reports the record route, not the journal one`, async () => {
      const { ctx, events } = makeCtx({ delete: vi.fn() });
      const state: Record<string, ResourceState> = {
        Res: res({
          physicalId: 'phys-res',
          provisionedBy: 'cc-api',
          ...(arm === 'orphan-retain' && { deletionPolicy: 'Retain' as const }),
        }),
      };
      const result = await replayRollback(
        [
          {
            logicalId: 'Res',
            changeType: 'CREATE',
            resourceType: 'AWS::S3::Bucket',
            physicalId: 'phys-res',
            provisionedBy: 'sdk',
          },
        ],
        state,
        'S',
        ctx,
        {
          ...(arm === 'orphan-flag' && { orphanLogicalIds: new Set(['Res']) }),
          afterOp: vi.fn().mockRejectedValue(new Error('PutObject denied')),
        }
      );
      expect(result.failures).toBe(1);
      expect(events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_FAILED')?.provisionedBy).toBe(
        'cc-api'
      );
    });
  }

  it('a refused Snapshot delete reports the route the delete WOULD have taken', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, events } = makeCtx({ delete: del });
    // Journal says sdk (which would NOT be refused); the record says cc-api,
    // which is both why it is refused and what the event must name.
    const state: Record<string, ResourceState> = {
      Res: res({
        physicalId: 'phys-res',
        resourceType: 'AWS::Neptune::DBCluster',
        deletionPolicy: 'Snapshot',
        provisionedBy: 'cc-api',
      }),
    };
    const result = await replayRollback(
      [
        {
          logicalId: 'Res',
          changeType: 'CREATE',
          resourceType: 'AWS::Neptune::DBCluster',
          physicalId: 'phys-res',
          provisionedBy: 'sdk',
          properties: { GlobalClusterIdentifier: 'g1' },
        },
      ],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(1);
    expect(del).not.toHaveBeenCalled();
    expect(events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_FAILED')?.provisionedBy).toBe(
      'cc-api'
    );
  });

  it('a refused --revert-failed Snapshot delete reports it too', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, events } = makeCtx({ delete: del });
    const state: Record<string, ResourceState> = {
      Res: res({
        physicalId: 'phys-res',
        resourceType: 'AWS::Neptune::DBCluster',
        deletionPolicy: 'Snapshot',
        provisionedBy: 'cc-api',
      }),
    };
    const result = await replayFailedOperations(
      [
        {
          logicalId: 'Res',
          changeType: 'CREATE',
          resourceType: 'AWS::Neptune::DBCluster',
          physicalId: 'phys-res',
          provisionedBy: 'sdk',
          attemptedProperties: { GlobalClusterIdentifier: 'g1' },
        },
      ],
      state,
      'S',
      ctx
    );
    expect(result.failures).toBe(1);
    expect(events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_FAILED')?.provisionedBy).toBe(
      'cc-api'
    );
  });

  it('the --orphan CREATE arm reports the record route too (parity with orphan-retain)', async () => {
    // Its own comment promises the two orphan triggers emit the SAME event,
    // so they must resolve `provisionedBy` the same way.
    const { ctx, events } = makeCtx({ delete: vi.fn() });
    const state: Record<string, ResourceState> = {
      Res: res({ physicalId: 'phys-res', resourceType: 'AWS::S3::Bucket', provisionedBy: 'cc-api' }),
    };
    await replayRollback(
      [
        {
          logicalId: 'Res',
          changeType: 'CREATE',
          resourceType: 'AWS::S3::Bucket',
          physicalId: 'phys-res',
          provisionedBy: 'sdk',
        },
      ],
      state,
      'S',
      ctx,
      { orphanLogicalIds: new Set(['Res']) }
    );
    expect(state['Res']).toBeUndefined();
    expect(events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED')?.provisionedBy).toBe(
      'cc-api'
    );
  });

  it('an UPDATE-arm failure keeps the journaled route (that arm resolves its own routing)', async () => {
    const update = vi.fn().mockRejectedValue(new Error('boom'));
    const { ctx, events } = makeCtx({ update });
    const prev = res({ physicalId: 'phys-res', properties: { a: 1 } });
    // The record must DISAGREE with the journal, else the assertion below
    // holds under record-first resolution too and pins nothing.
    const state = {
      Res: res({ physicalId: 'phys-res', properties: { a: 2 }, provisionedBy: 'cc-api' }),
    };
    await replayRollback(
      [
        {
          logicalId: 'Res',
          changeType: 'UPDATE',
          resourceType: 'AWS::S3::Bucket',
          physicalId: 'phys-res',
          provisionedBy: 'sdk',
          previousState: prev,
        },
      ],
      state,
      'S',
      ctx
    );
    expect(events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_FAILED')?.provisionedBy).toBe(
      'sdk'
    );
  });
});

// Issue #3892: a Glue table's id `<databaseName>|<tableName>` is placed by the
// recorded DatabaseName, so table `db|orders` in database `my` and table
// `orders` in database `my|db` share `my|db|orders`. A replacement between them
// keeps the id, and every id-equality reading in the rollback must compare the
// two records' DatabaseName instead. Each case has a same-database CONTROL.
describe('rollback of a Glue replacement that kept the id (issue #3892)', () => {
  const TYPE = 'AWS::Glue::Table';
  const ID = 'my|db|orders';
  const OLD = { DatabaseName: 'my', TableInput: { Name: 'db|orders' } };
  const NEW = { DatabaseName: 'my|db', TableInput: { Name: 'orders' } };

  function op(oldProps: Record<string, unknown>, newProps: Record<string, unknown>): CompletedOperation {
    return {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: ID,
      properties: newProps,
      previousState: res({ resourceType: TYPE, physicalId: ID, properties: oldProps }),
    };
  }

  it('classifies it as a replacement, not an in-place revert', () => {
    const state = { B: res({ resourceType: TYPE, physicalId: ID, properties: NEW }) };
    expect(classifyRollbackOp(op(OLD, NEW), state, new Set())).toBe('reverse-replacement');
  });

  it('CONTROL: the same database is still an in-place revert', () => {
    const same = { DatabaseName: 'mydb', TableInput: { Name: 't', Description: 'x' } };
    const sameNew = { DatabaseName: 'mydb', TableInput: { Name: 't', Description: 'y' } };
    const state = { B: res({ resourceType: TYPE, physicalId: 'mydb|t', properties: sameNew }) };
    const o = { ...op(same, sameNew), physicalId: 'mydb|t' };
    o.previousState = res({ resourceType: TYPE, physicalId: 'mydb|t', properties: same });
    expect(classifyRollbackOp(o, state, new Set())).toBe('revert');
  });

  // The record already at the old id is "done" only when it IS the old table.
  it('skips as already done only when the record names the OLD table', () => {
    const reverted = { B: res({ resourceType: TYPE, physicalId: ID, properties: OLD }) };
    const notYet = { B: res({ resourceType: TYPE, physicalId: ID, properties: NEW }) };
    expect(classifyRollbackOp(op(OLD, NEW), reverted, new Set())).toBe('skip-already-done');
    expect(classifyRollbackOp(op(OLD, NEW), notYet, new Set())).toBe('reverse-replacement');
  });

  // The re-create of the old table returns the shared id. That is NOT the live
  // new table handed back by a name-idempotent create: the delete-new step
  // must run, addressed through the NEW record's bag.
  // The re-create of the old table COLLIDES: something holds its name. The
  // delete-new-first fallback assumes the new resource is the holder, but a
  // shared-id Glue table in another database is not, so deleting it would free
  // nothing and destroy it. The op fails instead, the journal kept.
  it('refuses to delete the new table to free a name it does not hold', async () => {
    const create = vi.fn().mockRejectedValue(awsSdkError('Resource already exists'));
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: TYPE, physicalId: ID, properties: NEW }),
    };

    const result = await replayRollback([op(OLD, NEW)], state, 'S', ctx);

    expect(result.failures).toBe(1);
    expect(del).not.toHaveBeenCalled();
    const logged = [
      ...vi.mocked(silentLogger.error).mock.calls,
      ...vi.mocked(silentLogger.warn).mock.calls,
    ]
      .map((c) => String(c[0]))
      .join('\n');
    // The shared id proves no name (#3932): the new table's recorded name does.
    expect(logged).toContain('holds "orders"');
    expect(logged).toContain('Nothing was deleted');
    expect(state.B).toMatchObject({ physicalId: ID, properties: NEW });
  });

  it('deletes the new table after re-creating the old one under the shared id', async () => {
    const create = vi.fn().mockResolvedValue({ physicalId: ID, attributes: {} });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: TYPE, physicalId: ID, properties: NEW }),
    };

    const result = await replayRollback([op(OLD, NEW)], state, 'S', ctx);

    expect(result.failures).toBe(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0]![1]).toBe(ID);
    expect(del.mock.calls[0]![3]).toEqual(NEW);
    expect(silentLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('name-idempotent'));
    expect(state.B).toMatchObject({ physicalId: ID, properties: OLD });
  });
});

// go-to-k/cdkd#7071: a standalone ingress rule's id holds no source, so a
// source change keeps the id. Rolled back, the new rule must be revoked by its
// own record (its sgr- id), never adopted as "the live new resource" — that
// left it authorized and recorded nowhere. The CONTROL keeps the in-place revert.
describe('rollback of a SecurityGroupIngress source change that kept the id (go-to-k/cdkd#7071)', () => {
  const TYPE = 'AWS::EC2::SecurityGroupIngress';
  const ID = 'sg-0dst|tcp|443|443';
  const base = { GroupId: 'sg-0dst', IpProtocol: 'tcp', FromPort: 443, ToPort: 443 };
  const OLD = { ...base, CidrIp: '198.51.100.0/24' };
  const NEW = { ...base, CidrIp: '192.0.2.0/24' };

  function op(oldProps: Record<string, unknown>, newProps: Record<string, unknown>): CompletedOperation {
    return {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: ID,
      properties: newProps,
      previousState: res({
        resourceType: TYPE,
        physicalId: ID,
        properties: oldProps,
        attributes: { Id: 'sgr-0old' },
      }),
    };
  }

  it('classifies it as a replacement, not an in-place revert', () => {
    const state = { B: res({ resourceType: TYPE, physicalId: ID, properties: NEW }) };
    expect(classifyRollbackOp(op(OLD, NEW), state, new Set())).toBe('reverse-replacement');
  });

  it('CONTROL: a description-only change is still an in-place revert', () => {
    const described = { ...OLD, Description: 'v2' };
    const state = { B: res({ resourceType: TYPE, physicalId: ID, properties: described }) };
    expect(classifyRollbackOp(op(OLD, described), state, new Set())).toBe('revert');
  });

  it('revokes the new rule by its own record after re-creating the old one', async () => {
    const create = vi.fn().mockResolvedValue({ physicalId: ID, attributes: { Id: 'sgr-0again' } });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: TYPE, physicalId: ID, properties: NEW, attributes: { Id: 'sgr-0new' } }),
    };

    const result = await replayRollback([op(OLD, NEW)], state, 'S', ctx);

    expect(result.failures).toBe(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0]![1]).toBe(ID);
    expect(del.mock.calls[0]![3]).toEqual(NEW);
    expect(del.mock.calls[0]![4]).toMatchObject({ recordedAttributes: { Id: 'sgr-0new' } });
    expect(state.B).toMatchObject({ physicalId: ID, properties: OLD, attributes: { Id: 'sgr-0again' } });
  });
});

// go-to-k/cdkd#7072: a stage's id is its bare name, so a stage moved to a
// replaced API keeps the id. Rolled back, the new stage is deleted from the
// NEW API and the old one re-created, never adopted as the live new stage.
describe.each([
  ['AWS::ApiGatewayV2::Stage', 'ApiId', '$default'],
  ['AWS::ApiGateway::Stage', 'RestApiId', 'prod'],
])('rollback of a %s moved to a replaced API (go-to-k/cdkd#7072)', (TYPE, KEY, ID) => {
  const OLD = { StageName: ID, [KEY]: 'apiold0001' };
  const NEW = { StageName: ID, [KEY]: 'apinew0002' };
  const op: CompletedOperation = {
    logicalId: 'B',
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: ID,
    properties: NEW,
    previousState: res({ resourceType: TYPE, physicalId: ID, properties: OLD }),
  };

  it('classifies it as a replacement and deletes the new stage after re-creating the old one', async () => {
    const state: Record<string, ResourceState> = {
      B: res({ resourceType: TYPE, physicalId: ID, properties: NEW }),
    };
    expect(classifyRollbackOp(op, state, new Set())).toBe('reverse-replacement');
    const create = vi.fn().mockResolvedValue({ physicalId: ID, attributes: {} });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx } = makeCtx({ create, delete: del });

    const result = await replayRollback([op], state, 'S', ctx);

    expect(result.failures).toBe(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0]![3]).toEqual(NEW);
    expect(state.B).toMatchObject({ physicalId: ID, properties: OLD });
  });
});

describe('rollback revert arms apply removalDefaults (issue #1160)', () => {
  // Both arms hand two STATE records to `update()`, so a key the record being
  // reverted FROM carries and the record being restored omits is a removal.
  function removalProvider(update: ReturnType<typeof vi.fn>) {
    return {
      update,
      removalDefaults: new Map([['T', new Map<string, unknown>([['Timeout', 3]])]]),
      removalHandledInUpdate: new Map([['T', new Set<string>()]]),
    };
  }
  const removalWarnings = (): string[] =>
    (silentLogger.warn as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('absent from the state being restored'));

  beforeEach(() => {
    (silentLogger.warn as ReturnType<typeof vi.fn>).mockClear();
  });

  it("the 'revert' arm injects the declared value, warns for the rest, and records the record as-is", async () => {
    const update = vi.fn().mockImplementation(
      (_l: string, _p: string, _t: string, props: Record<string, unknown>) =>
        Promise.resolve({ physicalId: 'phys-B', effectiveProperties: { ...props } })
    );
    const { ctx } = makeCtx(removalProvider(update));
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: resT({ physicalId: 'phys-B', properties: { a: 1, Timeout: 30, Extra: 'x' } }),
    };

    const result = await replayRollback(ops, state, 'S', ctx);

    expect(result.failures).toBe(0);
    expect(update.mock.calls[0]![3]).toEqual({ a: 1, Timeout: 3 });
    expect([...(update.mock.calls[0]![5] as { removedProperties: Set<string> }).removedProperties]).toEqual([
      'Timeout',
      'Extra',
    ]);
    expect(removalWarnings()).toHaveLength(1);
    expect(removalWarnings()[0]).toBe(
      'B (T): property Extra is absent from the state being restored; the rollback leaves the value the failed deploy applied in place (CloudFormation would reset it to its default).'
    );
    expect(state['B']!.properties).toEqual({ a: 1 });
  });

  it('a revert that fails prints no removal warning', async () => {
    const update = vi.fn().mockRejectedValue(new Error('AccessDenied'));
    const { ctx } = makeCtx(removalProvider(update));
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: resT({ physicalId: 'phys-B', properties: { a: 1, Extra: 'x' } }),
    };

    const result = await replayRollback(ops, state, 'S', ctx);

    expect(result.failures).toBe(1);
    expect(removalWarnings()).toEqual([]);
  });

  it("the single-shot (disableOuterRetry) revert also injects and strips the echo", async () => {
    const update = vi.fn().mockImplementation(
      (_l: string, _p: string, _t: string, props: Record<string, unknown>) =>
        Promise.resolve({ physicalId: 'phys-B', effectiveProperties: { ...props } })
    );
    const { ctx } = makeCtx({ ...removalProvider(update), disableOuterRetry: true });
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1 } });
    const ops: CompletedOperation[] = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T', physicalId: 'phys-B', previousState: prev },
    ];
    const state: Record<string, ResourceState> = {
      B: resT({ physicalId: 'phys-B', properties: { a: 1, Timeout: 30 } }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(update.mock.calls[0]![3]).toEqual({ a: 1, Timeout: 3 });
    expect(state['B']!.properties).toEqual({ a: 1 });
  });

  it("the 'revert-failed-update' arm judges the removal against the attempted bag", async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys-B' });
    const { ctx } = makeCtx(removalProvider(update));
    const prev = resT({ physicalId: 'phys-B', properties: { a: 1 } });
    const failedOps: FailedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: 'T',
        physicalId: 'phys-B',
        previousState: prev,
        attemptedProperties: { a: 1, Timeout: 30 },
      },
    ];
    const state: Record<string, ResourceState> = {
      B: resT({ physicalId: 'phys-B', properties: { a: 1 } }),
    };

    await replayFailedOperations(failedOps, state, 'S', ctx);

    expect(update.mock.calls[0]![3]).toEqual({ a: 1, Timeout: 3 });
    expect(removalWarnings()).toEqual([]);
  });
});
