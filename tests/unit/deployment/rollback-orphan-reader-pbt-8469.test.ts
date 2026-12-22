import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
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

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8469);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 120);
const ROLE = 'AWS::IAM::Role';
const MANAGED = 'AWS::IAM::ManagedPolicy';
const OLD = 'App-Target-7b29ef5fc296';
const NEW = 'App-Target-gen2-0a1b2c3d4e5f';
const DOC = { Version: '2012-10-17', Statement: [] };

type Target = 'created' | 'reversal' | 'readopt' | 'unrecordable' | 'delete-first';
type Fate = 'reverts' | 'fails' | 'orphan' | 'credential' | 'started';
interface Reader {
  readonly kind: 'update' | 'create';
  readonly fate: Fate;
}

const rec = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = []
): ResourceState => ({ physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' });

function scenario(target: Target, readers: readonly Reader[]) {
  const ops: CompletedOperation[] = [
    target === 'created'
      ? ({ logicalId: 'Target', changeType: 'CREATE', resourceType: ROLE, physicalId: NEW, provisionedBy: 'sdk' } as CompletedOperation)
      : ({
          logicalId: 'Target',
          changeType: 'UPDATE',
          resourceType: ROLE,
          provisionedBy: 'sdk',
          physicalId: NEW,
          previousState: rec(OLD, ROLE, { AssumeRolePolicyDocument: DOC }),
          oldResourceRetained: target === 'readopt',
          ...(target === 'delete-first' && { oldDeletedBeforeCreate: true }),
        } as CompletedOperation),
  ];
  const state: Record<string, ResourceState> = { Target: rec(NEW, ROLE, { AssumeRolePolicyDocument: DOC }) };
  // A rotated access key: a reader journaled reading its secret keeps the copy, its revert aside.
  const rotation = readers.some((r) => r.fate === 'started');
  if (rotation) Object.assign(ops[0]!, { resourceType: 'AWS::IAM::AccessKey', credentialReadersJournaled: true });
  // Only a create-only credential producer (an access key) counts, so the copy must take that
  // type.
  if (rotation || readers.some((r) => r.fate === 'credential')) {
    state['Target'] = {
      ...state['Target']!,
      resourceType: 'AWS::IAM::AccessKey',
      noEchoAttributeNames: ['SecretAccessKey'],
    } as ResourceState;
  }
  if (target === 'unrecordable') state['Target'] = { ...state['Target']!, noEchoLeaves: [['Secret']] } as ResourceState;
  readers.forEach((r, i) => {
    const arn = `arn:aws:iam::111122223333:policy/R${i}`;
    ops.push(
      r.kind === 'create'
        ? ({ logicalId: `R${i}`, changeType: 'CREATE', resourceType: MANAGED, physicalId: arn, provisionedBy: 'sdk' } as CompletedOperation)
        : ({
            logicalId: `R${i}`,
            changeType: 'UPDATE',
            resourceType: MANAGED,
            provisionedBy: 'sdk',
            physicalId: arn,
            previousState:
              r.fate === 'credential'
                ? ({
                    ...rec(arn, MANAGED, { PolicyDocument: DOC, Roles: [OLD], Description: '***' }, ['Target']),
                    noEchoLeaves: [['Description']],
                  } as ResourceState)
                : rec(arn, MANAGED, { PolicyDocument: DOC, Roles: [OLD] }, ['Target']),
          } as CompletedOperation)
    );
    if (rotation) {
      ops.at(-1)!.credentialReads = r.fate === 'started' ? [{ producer: 'Target', attribute: 'SecretAccessKey' }] : [];
    }
    state[`R${i}`] = rec(arn, MANAGED, { PolicyDocument: DOC, Roles: [NEW] }, ['Target']);
  });
  return { ops, state };
}

async function run(target: Target, readers: readonly Reader[]) {
  const failing = new Set(readers.flatMap((r, i) => (r.fate === 'fails' ? [`R${i}`] : [])));
  const live = new Set<string>([NEW]);
  const provider = {
    create: vi.fn(async () => ({ physicalId: OLD, attributes: {} })),
    update: vi.fn(async (logicalId: string, physicalId: string, type: string) => {
      if (failing.has(logicalId)) {
        throw new ProvisioningError(
          `Failed to update ${logicalId}`,
          type,
          logicalId,
          physicalId,
          Object.assign(new Error('Rate exceeded'), { name: 'LimitExceededException' })
        );
      }
      return { physicalId, wasReplaced: false };
    }),
    readCurrentState: vi.fn(async () => ({
      PolicyDocument: DOC,
      Roles: [NEW],
      Description: 'value-minted-by-the-new-copy-8832',
    })),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      // A failing CREATE reader is deleted, not reverted, so its delete must fail for it to stay.
      if (failing.has(logicalId)) {
        throw new ProvisioningError(`Failed to delete ${logicalId}`, MANAGED, logicalId, physicalId);
      }
      live.delete(physicalId);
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
  const { ops, state } = scenario(target, readers);
  await replayRollback(ops, state, 'S', ctx, {
    orphanLogicalIds: new Set(readers.flatMap((r, i) => (r.fate === 'orphan' ? [`R${i}`] : []))),
    onSuperseded: vi.fn(),
    onSupersededSettled: vi.fn(),
  });
  return { copyDeleted: !live.has(NEW) };
}

const readerArb = fc.record({
  kind: fc.constantFrom<'update' | 'create'>('update', 'create'),
  fate: fc.constantFrom<Fate>('reverts', 'fails', 'orphan', 'credential', 'started'),
});
const caseArb = fc
  .record({
    target: fc.constantFrom<Target>('created', 'reversal', 'readopt', 'unrecordable', 'delete-first'),
    readers: fc.array(readerArb, { minLength: 1, maxLength: 3 }),
  })
  // Only shapes a deploy produces: a CREATE reads same-deploy creations; a replacement's new copy
  // is read by updates.
  .map(({ target, readers }) =>
    target === 'created'
      ? {
          target,
          // A created key is no rotation: its CREATE readers follow CloudFormation's delete.
          readers: readers.map((r) =>
            (r.kind === 'create' && r.fate === 'credential') || r.fate === 'started' ? { ...r, fate: 'reverts' as const } : r
          ),
        }
      : {
          target,
          readers: readers.map((r) => ({
            kind: 'update' as const,
            // An unkeepable copy under a FAILED reader is outside the model's
            // NoReaderOnDeletedCopy, so it is not generated.
            fate:
              (target === 'unrecordable' || target === 'delete-first') &&
              (r.fate === 'fails' ||
                r.fate === 'credential' ||
                (r.fate === 'started' && target === 'delete-first'))
                ? 'reverts'
                : r.fate,
          })),
        }
  );

describe('orphan-reader twin (#8469): the copy goes exactly when no reader is left on it', () => {
  it('NoReaderOnDeletedCopy and NoNeedlessKeep over every arm and reader mix', async () => {
    let held = 0;
    let freed = 0;
    await fc.assert(
      fc.asyncProperty(caseArb, async ({ target, readers }) => {
        const leftOnCopy = readers.some((r) => r.fate !== 'reverts');
        const { copyDeleted } = await run(target, readers);
        if (leftOnCopy) held++;
        else freed++;
        expect(copyDeleted).toBe(!leftOnCopy);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
    expect(held).toBeGreaterThan(0);
    expect(freed).toBeGreaterThan(0);
  });
});
