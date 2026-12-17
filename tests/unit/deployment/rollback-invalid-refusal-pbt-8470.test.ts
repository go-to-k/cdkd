/**
 * go-to-k/cdkd#8470 (a recurrence of #7747), the class: no rollback message
 * may promise that a re-run clears an in-place revert AWS refuses for good.
 * Over every writer of the refusal record (a completed op's in-place revert,
 * the `--revert-failed` revert of a failed UPDATE) and every reader that would
 * otherwise promise a re-run (the created-resource keep, the re-adopt keep,
 * the `cdkd rollback` tail), each reader's outcome is drawn from
 * {reverted, refused as invalid, throttled}, and the oracle is computed
 * here, independently of the record: the re-run advice appears exactly when
 * some failure may still clear, and every refused op is named for `--orphan`.
 * Only in-place reverts are recorded: a re-create's or a delete's refusal is
 * outside (#8479's negatives). A nested row counts through its child (#8488).
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  forgetRevertRefusals,
  noteKeptForRefusedReaders,
  noteRevertFailure,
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

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8470);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 60);

const S = 'S';
const REGION = 'us-east-1';

type Outcome = 'ok' | 'invalid' | 'throttle';
const outcome = fc.constantFrom<Outcome>('ok', 'invalid', 'throttle');
const failing = fc.constantFrom<Exclude<Outcome, 'ok'>>('invalid', 'throttle');

/**
 * What an SDK provider throws: its wrapper around the AWS error. The name
 * stands for the classifier's invalid class (`ValidationException` /
 * `InvalidParameter*`); IAM itself words such a refusal otherwise.
 */
function sdkRefusal(kind: Exclude<Outcome, 'ok'>, type: string, logicalId: string, physicalId: string): Error {
  const aws =
    kind === 'invalid'
      ? Object.assign(new Error('1 validation error detected: Value at policyDocument failed to satisfy constraint'), {
          name: 'ValidationException',
        })
      : Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
  return new ProvisioningError(`Failed to update ${logicalId}`, type, logicalId, physicalId, aws);
}

function refusal(kind: Exclude<Outcome, 'ok'>, type: string, logicalId: string, physicalId: string): Error {
  return kind === 'invalid'
    ? new CloudControlOperationFailedError(
        'Cloud Control UPDATE failed: Invalid request provided: Drop column is not supported in Amazon Keyspaces yet',
        type,
        logicalId,
        physicalId,
        'InvalidRequest',
        'UPDATE'
      )
    : new CloudControlOperationFailedError('Rate exceeded', type, logicalId, physicalId, 'Throttling', 'UPDATE');
}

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

function ctxWith(provider: Record<string, unknown>, provisionedBy: string): RollbackExecutorContext {
  return {
    region: REGION,
    logger,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy }) },
  } as unknown as RollbackExecutorContext;
}

/** The tail's verdict on the re-run and on `--orphan`, checked against the oracle. */
function expectTail(failures: number, refusedIds: readonly string[], mayClear: boolean): void {
  const tail = failedRollbackTail(S, REGION, [], failures);
  expect(/re-run the rollback/.test(tail)).toBe(mayClear);
  expect(/\nRe-run with: cdkd rollback S$/.test(tail)).toBe(mayClear);
  if (refusedIds.length > 0) {
    // In the order the replay recorded them, which is not the ops' order.
    const orphaned = /\nOr orphan with: cdkd rollback S((?: --orphan \w+)+)(?:\n|$)/.exec(tail)?.[1];
    expect(orphaned?.split(' --orphan ').filter(Boolean).sort()).toEqual([...refusedIds].sort());
    expect(tail).toMatch(/\nFix forward with: cdkd deploy S\b/);
  } else {
    expect(tail).not.toMatch(/--orphan|Fix forward with:/);
  }
}

beforeEach(() => {
  forgetRevertRefusals(S, REGION);
  (logger.warn as ReturnType<typeof vi.fn>).mockClear();
});

describe('#8470 class: re-run advice only while a failure may clear', () => {
  it('completed-op reverts, with and without a created resource they read', async () => {
    const T = 'AWS::Cassandra::Table';
    const K = 'AWS::KMS::Key';
    const KEY = 'k-created-0000000001';
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ outcome, readsKey: fc.boolean() }), { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        async (tables, withKey) => {
          forgetRevertRefusals(S, REGION);
          (logger.warn as ReturnType<typeof vi.fn>).mockClear();
          const ids = tables.map((_, i) => `Tbl${i}`);
          const phys = (i: number): string => `ks|tbl${i}`;
          const update = vi.fn((logicalId: string) => {
            const i = ids.indexOf(logicalId);
            const o = tables[i]!.outcome;
            return o === 'ok'
              ? Promise.resolve({ physicalId: phys(i), wasReplaced: false })
              : Promise.reject(refusal(o, T, logicalId, phys(i)));
          });
          const del = vi.fn(() => Promise.resolve());
          const ops: CompletedOperation[] = [];
          const state: Record<string, ResourceState> = {};
          if (withKey) {
            ops.push({ logicalId: 'Key', changeType: 'CREATE', resourceType: K, physicalId: KEY } as CompletedOperation);
            state['Key'] = { physicalId: KEY, resourceType: K, properties: {}, attributes: {}, dependencies: [] } as ResourceState;
          }
          tables.forEach((t, i) => {
            const reads = withKey && t.readsKey;
            ops.push({
              logicalId: ids[i]!,
              changeType: 'UPDATE',
              resourceType: T,
              physicalId: phys(i),
              previousState: {
                physicalId: phys(i),
                resourceType: T,
                properties: { RegularColumns: [{ ColumnName: 'name' }] },
                attributes: {},
                dependencies: [],
              } as ResourceState,
            } as CompletedOperation);
            state[ids[i]!] = {
              physicalId: phys(i),
              resourceType: T,
              properties: {
                RegularColumns: [{ ColumnName: 'name' }, { ColumnName: 'tags' }],
                ...(reads && { Kms: { Ref: KEY } }),
              },
              attributes: {},
              dependencies: reads ? ['Key'] : [],
            } as ResourceState;
          });

          const result = await replayRollback(ops, state, S, ctxWith({ delete: del, update, create: vi.fn() }, 'cc-api'), {});

          // Oracle.
          const refusedIds = ids.filter((_, i) => tables[i]!.outcome === 'invalid');
          const throttled = tables.filter((t) => t.outcome === 'throttle').length;
          const holders = tables.filter((t) => withKey && t.readsKey && t.outcome !== 'ok');
          const keyKept = holders.length > 0;
          const keyOnlyForRefused = keyKept && holders.every((h) => h.outcome === 'invalid');
          expect(result.failures).toBe(refusedIds.length + throttled + (keyKept ? 1 : 0));
          expect(del).toHaveBeenCalledTimes(withKey && !keyKept ? 1 : 0);
          if (keyKept) {
            // The keep promises a re-run reverts its readers only while one may clear.
            expect(/reverts (that resource|them) first, then deletes it/.test(warned())).toBe(!keyOnlyForRefused);
            expect(/AWS refused the revert of .* as an invalid request, which a re-run sends again/.test(warned())).toBe(
              holders.some((h) => h.outcome === 'invalid')
            );
          }
          if (result.failures > 0) expectTail(result.failures, refusedIds, throttled > 0);
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });

  it('a retained old resource re-adopted only after its readers revert', async () => {
    const ROLE = 'AWS::IAM::Role';
    const MANAGED = 'AWS::IAM::ManagedPolicy';
    const doc = { Version: '2012-10-17', Statement: [] };
    const r = (id: string, type: string, properties: Record<string, unknown>, deps: string[] = []): ResourceState =>
      ({ physicalId: id, resourceType: type, properties, attributes: {}, dependencies: deps, provisionedBy: 'sdk' }) as ResourceState;
    await fc.assert(
      fc.asyncProperty(fc.array(outcome, { minLength: 1, maxLength: 3 }), async (readers) => {
        forgetRevertRefusals(S, REGION);
        (logger.warn as ReturnType<typeof vi.fn>).mockClear();
        const ids = readers.map((_, i) => `Managed${i}`);
        const arn = (i: number): string => `arn:aws:iam::aws:policy/App-Managed${i}`;
        const update = vi.fn((logicalId: string) => {
          const i = ids.indexOf(logicalId);
          const o = readers[i]!;
          return o === 'ok'
            ? Promise.resolve({ physicalId: arn(i), wasReplaced: false })
            : Promise.reject(sdkRefusal(o, MANAGED, logicalId, arn(i)));
        });
        const del = vi.fn(() => Promise.resolve());
        const ops = [
          {
            logicalId: 'Role',
            changeType: 'UPDATE',
            resourceType: ROLE,
            provisionedBy: 'sdk',
            physicalId: 'App-Role-new',
            previousState: r('App-Role-old', ROLE, { AssumeRolePolicyDocument: doc }),
            oldResourceRetained: true,
          },
          ...ids.map((id, i) => ({
            logicalId: id,
            changeType: 'UPDATE',
            resourceType: MANAGED,
            provisionedBy: 'sdk',
            physicalId: arn(i),
            previousState: r(arn(i), MANAGED, { PolicyDocument: doc, Roles: ['App-Role-old'] }, ['Role']),
          })),
        ] as CompletedOperation[];
        const state: Record<string, ResourceState> = { Role: r('App-Role-new', ROLE, { AssumeRolePolicyDocument: doc }) };
        ids.forEach((id, i) => {
          state[id] = r(arn(i), MANAGED, { PolicyDocument: doc, Roles: ['App-Role-new'] }, ['Role']);
        });

        const result = await replayRollback(ops, state, S, ctxWith({ delete: del, update, create: vi.fn() }, 'sdk'), {});

        const refusedIds = ids.filter((_, i) => readers[i] === 'invalid');
        const throttled = readers.filter((o) => o === 'throttle').length;
        const kept = refusedIds.length + throttled > 0;
        expect(result.failures).toBe(refusedIds.length + throttled + (kept ? 1 : 0));
        expect(del).toHaveBeenCalledTimes(kept ? 0 : 1);
        if (kept) {
          expect(warned()).toMatch(/Not re-adopting the retained old Role yet/);
          expect(/reverts (it|them) first, then deletes it/.test(warned())).toBe(throttled > 0);
        }
        if (result.failures > 0) expectTail(result.failures, refusedIds, throttled > 0);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });

  // go-to-k/cdkd#8488: a nested row fails when its child's revert does; it is
  // permanent exactly when every failure inside the child is. The child's
  // writer (`revertNestedChildFromJournal`) is pinned in nested-child-journal.test.ts.
  it('a nested row beside the parent own in-place reverts', async () => {
    const T = 'AWS::Cassandra::Table';
    await fc.assert(
      fc.asyncProperty(
        fc.array(outcome, { minLength: 0, maxLength: 3 }),
        // `kept`: a created resource the child kept only for a refused reader.
        fc.array(fc.constantFrom<Outcome | 'kept'>('ok', 'invalid', 'throttle', 'kept'), { minLength: 1, maxLength: 3 }),
        async (parentTables, childOps) => {
          forgetRevertRefusals(S, REGION);
          const ids = parentTables.map((_, i) => `Tbl${i}`);
          const update = vi.fn((logicalId: string) => {
            const i = ids.indexOf(logicalId);
            const o = parentTables[i]!;
            return o === 'ok'
              ? Promise.resolve({ physicalId: `ks|tbl${i}`, wasReplaced: false })
              : Promise.reject(refusal(o, T, logicalId, `ks|tbl${i}`));
          });
          const ops = ids.map((id, i) => ({
            logicalId: id,
            changeType: 'UPDATE',
            resourceType: T,
            physicalId: `ks|tbl${i}`,
            previousState: { physicalId: `ks|tbl${i}`, resourceType: T, properties: { A: 1 }, attributes: {}, dependencies: [] },
          })) as CompletedOperation[];
          const state: Record<string, ResourceState> = {};
          ids.forEach((id, i) => {
            state[id] = { physicalId: `ks|tbl${i}`, resourceType: T, properties: { A: 2 }, attributes: {}, dependencies: [] } as ResourceState;
          });
          const parent = await replayRollback(ops, state, S, ctxWith({ delete: vi.fn(), update, create: vi.fn() }, 'cc-api'), {});
          // The child's replay as its writers leave it.
          const child = `${S}~Nested`;
          const childDone = trackNestedRevert(child, REGION);
          childOps.forEach((o, i) => {
            if (o === 'kept') noteKeptForRefusedReaders(child, REGION, `K${i}`);
            else if (o !== 'ok') noteRevertFailure(child, REGION, `C${i}`, o === 'invalid');
          });
          const childFailures = childOps.filter((o) => o !== 'ok').length;
          childDone(childFailures);

          const failures = parent.failures + (childFailures > 0 ? 1 : 0);
          const refusedIds = ids.filter((_, i) => parentTables[i] === 'invalid');
          const mayClear = parentTables.includes('throttle') || childOps.includes('throttle');
          if (failures === 0) return;
          const tail = failedRollbackTail(S, REGION, [], failures);
          expect(/re-run the rollback/.test(tail)).toBe(mayClear);
          expect(/\nRe-run with: cdkd rollback S$/.test(tail)).toBe(mayClear);
          expect(/In nested stack S~Nested, AWS refused/.test(tail)).toBe(childOps.includes('invalid'));
          const orphaned = /\nOr orphan with: cdkd rollback S((?: --orphan \w+)+)(?:\n|$)/.exec(tail)?.[1];
          expect(orphaned?.split(' --orphan ').filter(Boolean).sort() ?? []).toEqual([...refusedIds].sort());
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });

  it('`--revert-failed` reverts of failed UPDATEs', async () => {
    const T = 'AWS::Cassandra::Table';
    await fc.assert(
      fc.asyncProperty(fc.array(failing, { minLength: 1, maxLength: 4 }), async (outcomes) => {
        forgetRevertRefusals(S, REGION);
        const ids = outcomes.map((_, i) => `Tbl${i}`);
        const phys = (i: number): string => `ks|tbl${i}`;
        const update = vi.fn((logicalId: string) => {
          const i = ids.indexOf(logicalId);
          return Promise.reject(refusal(outcomes[i]!, T, logicalId, phys(i)));
        });
        const failed: FailedOperation[] = ids.map((id, i) => ({
          logicalId: id,
          changeType: 'UPDATE',
          resourceType: T,
          physicalId: phys(i),
          previousState: {
            physicalId: phys(i),
            resourceType: T,
            properties: { RegularColumns: [{ ColumnName: 'name' }] },
            attributes: {},
            dependencies: [],
          } as ResourceState,
          attemptedProperties: { RegularColumns: [{ ColumnName: 'name' }, { ColumnName: 'tags' }] },
        }));
        const state: Record<string, ResourceState> = {};
        ids.forEach((id, i) => {
          state[id] = {
            physicalId: phys(i),
            resourceType: T,
            properties: { RegularColumns: [{ ColumnName: 'name' }, { ColumnName: 'tags' }] },
            attributes: {},
            dependencies: [],
          } as ResourceState;
        });

        const result = await replayFailedOperations(failed, state, S, ctxWith({ delete: vi.fn(), update, create: vi.fn() }, 'cc-api'));

        expect(result.failures).toBe(outcomes.length);
        expectTail(result.failures, ids.filter((_, i) => outcomes[i] === 'invalid'), outcomes.includes('throttle'));
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});
