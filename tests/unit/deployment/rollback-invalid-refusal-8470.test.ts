/**
 * go-to-k/cdkd#8470: a revert AWS refuses as an invalid request (Amazon
 * Keyspaces' "Drop column is not supported", a Cloud Control `InvalidRequest`)
 * fails the same way on every re-run. The rollback still fails and keeps the
 * journal, but its messages name the ways out (`cdkd deploy`, `--orphan`)
 * instead of only "re-run the rollback".
 */
import { beforeEach, describe, it, expect, vi } from 'vite-plus/test';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { refusedAsInvalidRequest } from '../../../src/deployment/rollback-executor/replay-completed-settle.js';
import {
  forgetRevertRefusals,
  keptForRefusedReaders,
  nestedRowsRefusedForGood,
  noteKeptForRefusedReaders,
  noteRevertFailure,
  refusedHolders,
  refusedReadersWayOut,
  revertsRefusedAsInvalid,
  trackNestedRevert,
} from '../../../src/deployment/rollback-executor/invalid-refusals.js';
import { failedRollbackTail } from '../../../src/cli/commands/rollback/render.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import type { ResourceState } from '../../../src/types/state.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const T = 'AWS::Cassandra::Table';
const K = 'AWS::KMS::Key';
const TBL = 'ks|tbl';
const KEY = 'k-created-0000000001';

const keyspacesRefusal = (): Error =>
  new CloudControlOperationFailedError(
    'Cloud Control UPDATE failed: Invalid request provided: Drop column is not supported in Amazon Keyspaces yet',
    T,
    'Tbl',
    TBL,
    'InvalidRequest',
    'UPDATE'
  );

/** A nested child's revert as `revertNestedChildFromJournal` records it (#8488). */
function childRevert(child: string, failures: number, ...refusedIds: string[]): void {
  const done = trackNestedRevert(child, 'us-east-1');
  for (const id of refusedIds) noteRevertFailure(child, 'us-east-1', id, true);
  done(failures);
}

describe('refusedAsInvalidRequest (#8470)', () => {
  it('a Cloud Control InvalidRequest is refused as invalid', () => {
    expect(refusedAsInvalidRequest(keyspacesRefusal())).toBe(true);
  });

  it('an SDK ValidationException wrapped in a ProvisioningError is refused as invalid', () => {
    const aws = Object.assign(new Error('1 validation error detected'), { name: 'ValidationException' });
    expect(refusedAsInvalidRequest(new ProvisioningError('Failed to update R', T, 'R', 'r', aws))).toBe(true);
  });

  it('an invalid request the retry classifier keeps (a role not assumable yet) is not', () => {
    const err = new CloudControlOperationFailedError(
      'Invalid request provided: The role defined for the function cannot be assumed by Lambda.',
      'AWS::Lambda::Function',
      'Fn',
      'fn',
      'InvalidRequest',
      'UPDATE'
    );
    expect(refusedAsInvalidRequest(err)).toBe(false);
  });

  it('an auth error, a throttle, a NotFound, a plain error and a non-error are not', () => {
    const named = (name: string, message = 'x'): Error => Object.assign(new Error(message), { name });
    expect(refusedAsInvalidRequest(named('AccessDeniedException', 'Invalid request'))).toBe(false);
    expect(refusedAsInvalidRequest(named('ThrottlingException', 'Rate exceeded'))).toBe(false);
    expect(
      refusedAsInvalidRequest(new CloudControlOperationFailedError('gone', T, 'Tbl', TBL, 'NotFound', 'UPDATE'))
    ).toBe(false);
    expect(refusedAsInvalidRequest(new Error('Invalid request'))).toBe(false);
    expect(refusedAsInvalidRequest('InvalidRequest')).toBe(false);
  });

  it('a Cloud Control InvalidRequest whose cause is an auth error is not', () => {
    const err = Object.assign(keyspacesRefusal(), {
      cause: Object.assign(new Error('The security token included in the request is expired'), {
        name: 'ExpiredTokenException',
      }),
    });
    expect(refusedAsInvalidRequest(err)).toBe(false);
  });
});

describe('the failed rollback tail (#8470)', () => {
  beforeEach(() => forgetRevertRefusals('S', 'us-east-1'));

  it('every failure is a refused revert or a resource kept for one: no re-run, the ways out named', () => {
    noteRevertFailure('S', 'us-east-1', 'Tbl', true);
    noteKeptForRefusedReaders('S', 'us-east-1', 'Key');
    const tail = failedRollbackTail('S', 'us-east-1', [], 2);
    expect(tail).not.toMatch(/re-run the rollback/);
    expect(tail).not.toMatch(/Re-run with:/);
    expect(tail).toMatch(/AWS refused the revert of Tbl as an invalid request, and a re-run sends the same request/);
    expect(tail).toMatch(/\nFix forward with: cdkd deploy S\b/);
    expect(tail).toMatch(/\nOr orphan with: cdkd rollback S --orphan Tbl$/);
  });

  it('another failure may still clear: the re-run stays, last, beside the ways out', () => {
    noteRevertFailure('S', 'us-east-1', 'Tbl', true);
    const tail = failedRollbackTail('S', 'us-east-1', [], 2);
    expect(tail).toMatch(/^ — re-run the rollback to retry\./);
    expect(tail).toMatch(/Or orphan with: cdkd rollback S --orphan Tbl\n/);
    expect(tail).toMatch(/\nRe-run with: cdkd rollback S$/);
  });

  it('no refused revert: the tail is unchanged', () => {
    expect(failedRollbackTail('S', 'us-east-1', [], 1)).toMatch(/^ — re-run the rollback to retry\.\nRe-run with: cdkd rollback S$/);
  });

  it('a refused id that is not a plain logical id is never put in a command', () => {
    noteRevertFailure('S', 'us-east-1', 'Tbl;rm', true);
    const tail = failedRollbackTail('S', 'us-east-1', [], 1);
    expect(tail).not.toMatch(/--orphan Tbl;rm/);
    expect(tail).toMatch(/--orphan '<logical id>'/);
  });

  it("a nested child's refused revert is named in the parent's tail, with the deploy forward and the re-run kept", () => {
    noteRevertFailure('S~Nested', 'us-east-1', 'Tbl', true);
    noteRevertFailure('S~Nested', 'us-west-2', 'Other', true);
    noteRevertFailure('Sx~Nested', 'us-east-1', 'Else', true);
    const tail = failedRollbackTail('S', 'us-east-1', [], 1);
    expect(tail).toMatch(/In nested stack S~Nested, AWS refused the revert of Tbl as an invalid request, which a re-run sends again: fix forward with a deploy of the top-level stack\./);
    expect(tail).not.toMatch(/Other|Else/);
    expect(tail).toMatch(/\nFix forward with: cdkd deploy S\nRe-run with: cdkd rollback S$/);
    // Consumed with the parent's records; another region's and another stack's stay.
    expect(revertsRefusedAsInvalid('S~Nested', 'us-east-1')).toEqual([]);
    expect(revertsRefusedAsInvalid('S~Nested', 'us-west-2')).toEqual(['Other']);
    expect(revertsRefusedAsInvalid('Sx~Nested', 'us-east-1')).toEqual(['Else']);
    forgetRevertRefusals('S~Nested', 'us-west-2');
    forgetRevertRefusals('Sx~Nested', 'us-east-1');
  });

  // go-to-k/cdkd#8488: the nested row fails because its child's revert did.
  it("a nested row whose child failed only on refused reverts: no re-run, the top-level deploy named", () => {
    childRevert('S~Nested', 1, 'Tbl');
    const tail = failedRollbackTail('S', 'us-east-1', [], 1);
    expect(tail).toMatch(/^\. In nested stack S~Nested, AWS refused the revert of Tbl as an invalid request/);
    expect(tail).not.toMatch(/re-run the rollback|Re-run with:|--orphan/);
    expect(tail).toMatch(/\nFix forward with: cdkd deploy S$/);
    expect(nestedRowsRefusedForGood('S', 'us-east-1')).toEqual([]);
  });

  it('a nested row whose child also failed otherwise keeps the re-run', () => {
    childRevert('S~Nested', 2, 'Tbl');
    expect(nestedRowsRefusedForGood('S', 'us-east-1')).toEqual([]);
    expect(failedRollbackTail('S', 'us-east-1', [], 1)).toMatch(/\nRe-run with: cdkd rollback S$/);
  });

  it("a grandchild's refusal reaches the top through its row in the child", () => {
    // The child's revert runs the grandchild's inside it.
    const child = trackNestedRevert('S~N', 'us-east-1');
    childRevert('S~N~G', 1, 'Tbl');
    child(1);
    expect(nestedRowsRefusedForGood('S~N', 'us-east-1')).toEqual(['G']);
    expect(nestedRowsRefusedForGood('S', 'us-east-1')).toEqual(['N']);
    expect(failedRollbackTail('S', 'us-east-1', [], 1)).not.toMatch(/re-run the rollback/);
  });

  // #8489 review: a row in two segments is reverted twice in one run.
  it('a nested row reverted twice: only what each revert noted counts, and the verdict accumulates', () => {
    childRevert('S~Nested', 1, 'Tbl');
    childRevert('S~Nested', 0);
    expect(nestedRowsRefusedForGood('S', 'us-east-1')).toEqual(['Nested']);
    let tail = failedRollbackTail('S', 'us-east-1', [], 1);
    expect(tail).toMatch(/In nested stack S~Nested, AWS refused the revert of Tbl/);
    expect(tail).not.toMatch(/re-run the rollback/);

    childRevert('S~Nested', 1, 'Tbl');
    childRevert('S~Nested', 1, 'Tbl');
    expect(failedRollbackTail('S', 'us-east-1', [], 2)).not.toMatch(/re-run the rollback/);

    // The first refusal does not make a second revert's other failure permanent,
    // and once one may clear the row stays clearable.
    childRevert('S~Nested', 1, 'Tbl');
    childRevert('S~Nested', 1);
    childRevert('S~Nested', 1, 'Tbl');
    expect(nestedRowsRefusedForGood('S', 'us-east-1')).toEqual([]);
    tail = failedRollbackTail('S', 'us-east-1', [], 3);
    expect(tail).toMatch(/\nRe-run with: cdkd rollback S$/);
  });

  it('a later failure of another kind, or a success, clears the record; each run starts clean', () => {
    noteRevertFailure('S', 'us-east-1', 'Tbl', true);
    noteRevertFailure('S', 'us-east-1', 'Tbl', false);
    expect(revertsRefusedAsInvalid('S', 'us-east-1')).toEqual([]);
    noteRevertFailure('S', 'us-east-1', 'Tbl', true);
    noteKeptForRefusedReaders('S', 'us-east-1', 'Key');
    expect(revertsRefusedAsInvalid('Other', 'us-east-1')).toEqual([]);
    // Keyed by stack AND region, as state is.
    expect(revertsRefusedAsInvalid('S', 'us-west-2')).toEqual([]);
    forgetRevertRefusals('S', 'us-east-1');
    expect(revertsRefusedAsInvalid('S', 'us-east-1')).toEqual([]);
    expect(keptForRefusedReaders('S', 'us-east-1')).toEqual([]);
  });
});

describe('a created resource kept for a reader AWS refused as invalid (#8470)', () => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const warned = (): string =>
    (logger.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('\n');

  function run(refusal: () => Error) {
    const del = vi.fn(() => Promise.resolve());
    const update = vi.fn(() => Promise.reject(refusal()));
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: del, update, create: vi.fn() }, provisionedBy: 'cc-api' }),
      },
    } as unknown as RollbackExecutorContext;
    const ops: CompletedOperation[] = [
      { logicalId: 'Key', changeType: 'CREATE', resourceType: K, physicalId: KEY } as CompletedOperation,
      {
        logicalId: 'Tbl',
        changeType: 'UPDATE',
        resourceType: T,
        physicalId: TBL,
        previousState: {
          physicalId: TBL,
          resourceType: T,
          properties: { RegularColumns: [{ ColumnName: 'name' }] },
          attributes: {},
          dependencies: [],
        } as ResourceState,
      } as CompletedOperation,
    ];
    const state: Record<string, ResourceState> = {
      Key: { physicalId: KEY, resourceType: K, properties: {}, attributes: {}, dependencies: [] } as ResourceState,
      Tbl: {
        physicalId: TBL,
        resourceType: T,
        properties: { RegularColumns: [{ ColumnName: 'name' }, { ColumnName: 'tags' }], Kms: { Ref: KEY } },
        attributes: {},
        dependencies: ['Key'],
      } as ResourceState,
    };
    return { ops, state, ctx, del, update };
  }

  beforeEach(() => {
    forgetRevertRefusals('S', 'us-east-1');
    (logger.warn as ReturnType<typeof vi.fn>).mockClear();
  });

  it('the Keyspaces shape: the key is kept, the op still fails, and the ways out are named', async () => {
    const { ops, state, ctx, del } = run(keyspacesRefusal);
    const result = await replayRollback(ops, state, 'S', ctx, {});
    expect(del).not.toHaveBeenCalled();
    expect(state['Key']).toBeDefined();
    expect(result.failures).toBe(2);
    expect(revertsRefusedAsInvalid('S', 'us-east-1')).toEqual(['Tbl']);
    expect(keptForRefusedReaders('S', 'us-east-1')).toEqual(['Key']);
    const text = warned();
    expect(text).toMatch(/Not deleting created Key yet: Tbl did not revert/);
    expect(text).not.toMatch(/reverts that resource first, then deletes it/);
    expect(text).toMatch(/keep it\. AWS refused the revert of Tbl as an invalid request, which a re-run sends again/);
    expect(text).toMatch(/fix forward with `cdkd deploy`.*--orphan on `cdkd rollback`, which keeps this resource for it/);
    // The CLI tail then names no re-run at all, and consumes this run's records.
    expect(failedRollbackTail('S', 'us-east-1', [], result.failures)).not.toMatch(/re-run the rollback/);
    expect(revertsRefusedAsInvalid('S', 'us-east-1')).toEqual([]);
    expect(keptForRefusedReaders('S', 'us-east-1')).toEqual([]);
  });

  it('#8488: a created resource kept only for a nested row whose child failed for good promises no re-run', async () => {
    childRevert('S~Nested', 1, 'Tbl');
    const h = run(keyspacesRefusal);
    h.ops.splice(1, 1, {
      logicalId: 'Nested',
      changeType: 'UPDATE',
      resourceType: 'AWS::CloudFormation::Stack',
      physicalId: 'S~Nested',
      previousState: { physicalId: 'S~Nested', resourceType: 'AWS::CloudFormation::Stack', properties: {}, attributes: {}, dependencies: [] } as ResourceState,
    } as CompletedOperation);
    delete h.state['Tbl'];
    h.state['Nested'] = { physicalId: 'S~Nested', resourceType: 'AWS::CloudFormation::Stack', properties: { Parameters: { KeyId: { Ref: KEY } } }, attributes: {}, dependencies: ['Key'] } as ResourceState;
    // The nested row's revert fails as the child's refusal makes it (not an AWS refusal).
    h.update.mockImplementation((() => Promise.reject(new Error('Cannot revert nested stack S~Nested (row Nested): 1 of its operation(s) failed to revert'))) as never);
    const result = await replayRollback(h.ops, h.state, 'S', h.ctx, {});
    expect(h.del).not.toHaveBeenCalled();
    expect(result.failures).toBe(2);
    expect(warned()).toMatch(/Not deleting created Key yet: Nested did not revert/);
    expect(warned()).not.toMatch(/reverts that resource first/);
    expect(warned()).toMatch(/Inside nested stack Nested, AWS refused a revert as an invalid request, which a re-run sends again, so re-running the rollback cannot delete it: fix forward with `cdkd deploy` of the top-level stack\./);
    expect(keptForRefusedReaders('S', 'us-east-1')).toEqual(['Key']);
    expect(failedRollbackTail('S', 'us-east-1', [], result.failures)).not.toMatch(/re-run the rollback/);
  });

  it('refusedHolders: refused and nested-for-good holders together are all refused; the way out names both', () => {
    noteRevertFailure('S', 'us-east-1', 'Tbl', true);
    childRevert('S~Nested', 0);
    expect(refusedHolders('S', 'us-east-1', ['Tbl', 'Nested'], 'Key').onlyRefused).toBe(false);
    childRevert('S~Nested', 1, 'X');
    const h = refusedHolders('S', 'us-east-1', ['Tbl', 'Nested'], 'Key');
    expect(h).toEqual({ refused: ['Tbl'], nestedRows: ['Nested'], onlyRefused: true, unrestorable: [] });
    const text = refusedReadersWayOut({}, h.refused, h.onlyRefused, h.nestedRows);
    expect(text).toMatch(/AWS refused the revert of Tbl as an invalid request, which a re-run sends again, so re-running/);
    expect(text).toMatch(/ Inside nested stack Nested, AWS refused a revert as an invalid request, which a re-run sends again: fix forward/);
    expect(refusedReadersWayOut({}, [], false, [])).toBe('');
  });

  it('`--revert-failed`: a failed UPDATE whose revert AWS refuses as invalid is recorded too', async () => {
    const update = vi.fn(() => Promise.reject(keyspacesRefusal()));
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: vi.fn(), update, create: vi.fn() }, provisionedBy: 'cc-api' }),
      },
    } as unknown as RollbackExecutorContext;
    const failed: FailedOperation[] = [
      {
        logicalId: 'Tbl',
        changeType: 'UPDATE',
        resourceType: T,
        physicalId: TBL,
        previousState: {
          physicalId: TBL,
          resourceType: T,
          properties: { RegularColumns: [{ ColumnName: 'name' }] },
          attributes: {},
          dependencies: [],
        } as ResourceState,
        attemptedProperties: { RegularColumns: [{ ColumnName: 'name' }, { ColumnName: 'tags' }] },
      },
    ];
    const state: Record<string, ResourceState> = {
      Tbl: {
        physicalId: TBL,
        resourceType: T,
        properties: { RegularColumns: [{ ColumnName: 'name' }, { ColumnName: 'tags' }] },
        attributes: {},
        dependencies: [],
      } as ResourceState,
    };
    const result = await replayFailedOperations(failed, state, 'S', ctx);
    expect(update).toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(revertsRefusedAsInvalid('S', 'us-east-1')).toEqual(['Tbl']);
    expect(failedRollbackTail('S', 'us-east-1', [], result.failures)).toMatch(/Or orphan with: cdkd rollback S --orphan Tbl$/);
  });

  it('a reader whose revert failed otherwise keeps the re-run advice, unchanged', async () => {
    const { ops, state, ctx } = run(
      () => new CloudControlOperationFailedError('Rate exceeded', T, 'Tbl', TBL, 'Throttling', 'UPDATE')
    );
    const result = await replayRollback(ops, state, 'S', ctx, {});
    expect(result.failures).toBe(2);
    expect(revertsRefusedAsInvalid('S', 'us-east-1')).toEqual([]);
    expect(keptForRefusedReaders('S', 'us-east-1')).toEqual([]);
    expect(warned()).toMatch(/reverts that resource first, then deletes it\./);
    expect(warned()).not.toMatch(/AWS refused the revert/);
    expect(failedRollbackTail('S', 'us-east-1', [], result.failures)).toMatch(/re-run the rollback to retry/);
  });

  // Review round 1 (#8479).
  const throttled = (): Error =>
    new CloudControlOperationFailedError('Rate exceeded', T, 'Tbl2', 'ks|tbl2', 'Throttling', 'UPDATE');

  it('inside a nested child revert only the top-level deploy is named; in a child engine the child rollback is', async () => {
    const nested = run(keyspacesRefusal);
    nested.ctx.nestedChildRevert = true;
    await replayRollback(nested.ops, nested.state, 'S', nested.ctx, {});
    expect(warned()).toMatch(/fix forward with `cdkd deploy` of the top-level stack\./);
    expect(warned()).not.toMatch(/--orphan/);
    forgetRevertRefusals('S', 'us-east-1');
    (logger.warn as ReturnType<typeof vi.fn>).mockClear();
    const child = run(keyspacesRefusal);
    child.ctx.nestedChildStack = 'Parent~Child';
    await replayRollback(child.ops, child.state, 'S', child.ctx, {});
    expect(warned()).toMatch(/with --orphan on the rollback of the nested stack .*Parent~Child.* itself, which keeps/);
  });

  it('mixed readers: the re-run stays for the clearable one, the way out is named for the refused one', async () => {
    const h = run(keyspacesRefusal);
    h.update.mockImplementation(((logicalId: string) =>
      Promise.reject(logicalId === 'Tbl' ? keyspacesRefusal() : throttled())) as never);
    h.ops.push({
      logicalId: 'Tbl2',
      changeType: 'UPDATE',
      resourceType: T,
      physicalId: 'ks|tbl2',
      previousState: { physicalId: 'ks|tbl2', resourceType: T, properties: { A: 1 }, attributes: {}, dependencies: [] } as ResourceState,
    } as CompletedOperation);
    h.state['Tbl2'] = { physicalId: 'ks|tbl2', resourceType: T, properties: { A: 2, Kms: { Ref: KEY } }, attributes: {}, dependencies: ['Key'] } as ResourceState;
    const result = await replayRollback(h.ops, h.state, 'S', h.ctx, {});
    expect(h.del).not.toHaveBeenCalled();
    expect(result.failures).toBe(3);
    const text = warned();
    expect(text).toMatch(/reverts them first, then deletes it\. AWS refused the revert of Tbl as an invalid request, which a re-run sends again: fix forward/);
    expect(text).not.toMatch(/cannot delete it/);
    expect(keptForRefusedReaders('S', 'us-east-1')).toEqual([]);
    expect(failedRollbackTail('S', 'us-east-1', [], result.failures)).toMatch(/\nRe-run with: cdkd rollback S$/);
  });

  it('a non-revert op refused as invalid (a CREATE whose delete AWS refuses) is not recorded', async () => {
    const h = run(keyspacesRefusal);
    h.ops.splice(1, 1);
    h.state['Tbl'] = { ...h.state['Tbl']!, dependencies: [] } as ResourceState;
    h.del.mockImplementation(() =>
      Promise.reject(new CloudControlOperationFailedError('Invalid request provided: Drop column is not supported in Amazon Keyspaces yet', K, 'Key', KEY, 'InvalidRequest', 'DELETE'))
    );
    const result = await replayRollback(h.ops, h.state, 'S', h.ctx, {});
    expect(h.del).toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(revertsRefusedAsInvalid('S', 'us-east-1')).toEqual([]);
  });

  it('a reversed replacement whose re-create AWS refuses as invalid is not recorded (only in-place reverts are)', async () => {
    const ROLE = 'AWS::IAM::Role';
    const doc = { Version: '2012-10-17', Statement: [] };
    const r = (id: string, properties: Record<string, unknown>): ResourceState =>
      ({ physicalId: id, resourceType: ROLE, properties, attributes: {}, dependencies: [], provisionedBy: 'sdk' }) as ResourceState;
    const create = vi.fn(() =>
      Promise.reject(new CloudControlOperationFailedError('Invalid request provided: Drop column is not supported in Amazon Keyspaces yet', ROLE, 'Role', undefined, 'InvalidRequest', 'CREATE'))
    );
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider: { delete: vi.fn(), update: vi.fn(), create }, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const ops = [
      { logicalId: 'Role', changeType: 'UPDATE', resourceType: ROLE, provisionedBy: 'sdk', physicalId: 'App-Role-new', previousState: r('App-Role-old', { AssumeRolePolicyDocument: doc }) },
    ] as CompletedOperation[];
    const result = await replayRollback(ops, { Role: r('App-Role-new', { AssumeRolePolicyDocument: doc }) }, 'S', ctx, {});
    expect(create).toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(revertsRefusedAsInvalid('S', 'us-east-1')).toEqual([]);
  });

  it('`--revert-failed`: a failed CREATE whose delete AWS refuses as invalid is not recorded', async () => {
    const del = vi.fn(() =>
      Promise.reject(new CloudControlOperationFailedError('Invalid request provided: Drop column is not supported in Amazon Keyspaces yet', K, 'Key', KEY, 'InvalidRequest', 'DELETE'))
    );
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider: { delete: del, update: vi.fn(), create: vi.fn() }, provisionedBy: 'cc-api' }) },
    } as unknown as RollbackExecutorContext;
    const failed: FailedOperation[] = [
      { logicalId: 'Key', changeType: 'CREATE', resourceType: K, physicalId: KEY, attemptedProperties: {} },
    ];
    const state: Record<string, ResourceState> = {
      Key: { physicalId: KEY, resourceType: K, properties: {}, attributes: {}, dependencies: [] } as ResourceState,
    };
    const result = await replayFailedOperations(failed, state, 'S', ctx);
    expect(del).toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(revertsRefusedAsInvalid('S', 'us-east-1')).toEqual([]);
  });

  it("a re-adopt held by a reader AWS refused as invalid names the way out, never the re-run", async () => {
    const ROLE = 'AWS::IAM::Role';
    const MANAGED = 'AWS::IAM::ManagedPolicy';
    const ARN = 'arn:aws:iam::aws:policy/App-Managed';
    const doc = { Version: '2012-10-17', Statement: [] };
    const r = (id: string, type: string, properties: Record<string, unknown>, deps: string[] = []): ResourceState =>
      ({ physicalId: id, resourceType: type, properties, attributes: {}, dependencies: deps, provisionedBy: 'sdk' }) as ResourceState;
    const del = vi.fn(() => Promise.resolve());
    const update = vi.fn(() =>
      Promise.reject(new CloudControlOperationFailedError('Invalid request provided: policy shape', MANAGED, 'Managed', ARN, 'InvalidRequest', 'UPDATE'))
    );
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider: { delete: del, update, create: vi.fn() }, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const ops = [
      { logicalId: 'Role', changeType: 'UPDATE', resourceType: ROLE, provisionedBy: 'sdk', physicalId: 'App-Role-new', previousState: r('App-Role-old', ROLE, { AssumeRolePolicyDocument: doc }), oldResourceRetained: true },
      { logicalId: 'Managed', changeType: 'UPDATE', resourceType: MANAGED, provisionedBy: 'sdk', physicalId: ARN, previousState: r(ARN, MANAGED, { PolicyDocument: doc, Roles: ['App-Role-old'] }, ['Role']) },
    ] as CompletedOperation[];
    const state = {
      Role: r('App-Role-new', ROLE, { AssumeRolePolicyDocument: doc }),
      Managed: r(ARN, MANAGED, { PolicyDocument: doc, Roles: ['App-Role-new'] }, ['Role']),
    };
    const result = await replayRollback(ops, state, 'S', ctx, {});
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(2);
    const text = warned();
    expect(text).toMatch(/Not re-adopting the retained old Role yet: Managed did not revert/);
    expect(text).not.toMatch(/reverts it first, then deletes it/);
    expect(text).toMatch(/keep the new resource\. AWS refused the revert of Managed as an invalid request, which a re-run sends again, so re-running the rollback cannot delete it/);
    expect(keptForRefusedReaders('S', 'us-east-1')).toEqual(['Role']);
    expect(failedRollbackTail('S', 'us-east-1', [], result.failures)).not.toMatch(/re-run the rollback/);
  });
});
