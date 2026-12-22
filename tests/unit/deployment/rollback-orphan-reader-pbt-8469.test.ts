/**
 * Property twin of `specs/tla/orphan-reader` (`NoReaderOnDeletedCopy`,
 * `NoReaderOnDeletedKeepable`, `NoNeedlessKeep`, go-to-k/cdkd#8469): a completed-op replay removes a copy
 * the failed deploy made (a created resource, a renamed replacement's new
 * copy, a re-adopt's new copy) that up to three readers were moved onto.
 * Each reader is reverted, fails its revert, or is named with `--orphan`;
 * or (go-to-k/cdkd#8832, `RefuseUnrestorable`) holds a secret the copy
 * minted, recorded only as `***`, which no revert can take back; or
 * (go-to-k/cdkd#8841, `MacCheck`) its FORWARD update failed, landed or not,
 * and the copy's step MACs its live value (`unreadable`: kept fail-closed).
 * Whatever the mix, the copy is deleted exactly when no reader is left on
 * it: never under a reader `--orphan` left in place or one whose revert
 * failed, and never kept when every reader moved off.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { setCredentialRereadDelayMs } from '../../../src/deployment/rollback-executor/landed-credential-readers.js';
import {
  settleRotatedCredentialMacs,
  startRotatedCredentialMacs,
} from '../../../src/deployment/rotated-credential-macs.js';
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

/** HMAC-SHA256 under a local key, standing in for kms:GenerateMac (#8841). */
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  const { createHmac: hmac } = await import('node:crypto');
  class FakeKMSClient {
    async send(command: { input: { Message: Uint8Array } }): Promise<unknown> {
      return {
        KeyId: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
        Mac: new Uint8Array(hmac('sha256', 'local-hmac-key').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8469);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 120);
const ROLE = 'AWS::IAM::Role';
const MANAGED = 'AWS::IAM::ManagedPolicy';
const OLD = 'App-Target-7b29ef5fc296';
const NEW = 'App-Target-gen2-0a1b2c3d4e5f';
const DOC = { Version: '2012-10-17', Statement: [] };

type Target = 'created' | 'reversal' | 'readopt' | 'unrecordable' | 'delete-first';
type Fate =
  | 'reverts'
  | 'fails'
  | 'orphan'
  | 'credential'
  | 'fwd-landed'
  | 'fwd-rejected'
  | 'fwd-unreadable';
const FORWARD_FAILED: ReadonlySet<Fate> = new Set(['fwd-landed', 'fwd-rejected', 'fwd-unreadable']);
const ACCESS_KEY = 'AWS::IAM::AccessKey';
const PARAM = 'AWS::SSM::Parameter';
const NEW_SECRET = 'value-minted-by-the-new-copy-8832';
const OLD_SECRET = 'value-of-the-old-copy-8841';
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

async function scenario(target: Target, readers: readonly Reader[]) {
  const failed: FailedOperation[] = [];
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
  // #8832: the copy is a create-only credential producer (an access key)
  // whose secret a credential reader holds; only that type counts.
  if (readers.some((r) => r.fate === 'credential')) {
    state['Target'] = {
      ...state['Target']!,
      resourceType: 'AWS::IAM::AccessKey',
      noEchoAttributeNames: ['SecretAccessKey'],
    } as ResourceState;
  }
  // #8841: a rotation (the copy is an access key's new copy) whose MAC the deploy took.
  if (readers.some((r) => FORWARD_FAILED.has(r.fate))) {
    const key = ops[0]!;
    key.resourceType = ACCESS_KEY;
    key.previousState = { ...key.previousState!, resourceType: ACCESS_KEY };
    state['Target'] = { ...state['Target']!, resourceType: ACCESS_KEY } as ResourceState;
    startRotatedCredentialMacs(
      key,
      { physicalId: NEW, resourceType: ACCESS_KEY, properties: {}, attributes: { SecretAccessKey: NEW_SECRET } },
      { stackName: 'S', region: 'us-east-1', logger: { debug: () => {}, info: () => {} } }
    );
    await settleRotatedCredentialMacs([key]);
  }
  // `keepable = FALSE`: a NoEcho mask no superseded record can hold.
  if (target === 'unrecordable') state['Target'] = { ...state['Target']!, noEchoLeaves: [['Secret']] } as ResourceState;
  readers.forEach((r, i) => {
    const arn = `arn:aws:iam::111122223333:policy/R${i}`;
    if (FORWARD_FAILED.has(r.fate)) {
      const name = `/app/R${i}`;
      const prior = {
        ...rec(name, PARAM, { Name: name, Type: 'String', Value: '***' }, ['Target']),
        noEchoLeaves: [['Value']],
      } as ResourceState;
      failed.push({
        logicalId: `R${i}`,
        changeType: 'UPDATE',
        resourceType: PARAM,
        provisionedBy: 'sdk',
        physicalId: name,
        previousState: prior,
        attemptedProperties: { Name: name, Type: 'String', Value: '***' },
        credentialReads: [{ producer: 'Target', attribute: 'SecretAccessKey', path: ['Value'] }],
      });
      state[`R${i}`] = prior;
      return;
    }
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
    state[`R${i}`] = rec(arn, MANAGED, { PolicyDocument: DOC, Roles: [NEW] }, ['Target']);
  });
  return { ops, state, failed };
}

async function run(target: Target, readers: readonly Reader[]) {
  setCredentialRereadDelayMs(0);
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
    // #8832: AWS answers a credential reader with the value the copy minted,
    // which a revert would re-send as if it were the old one.
    readCurrentState: vi.fn(async (physicalId: string) => {
      const fate = readers[Number(physicalId.slice(physicalId.lastIndexOf('R') + 1))]?.fate;
      if (fate === 'fwd-unreadable') throw new Error('AccessDenied');
      if (physicalId.startsWith('/app/')) {
        return { Type: 'String', Value: fate === 'fwd-rejected' ? OLD_SECRET : NEW_SECRET };
      }
      return { PolicyDocument: DOC, Roles: [NEW], Description: NEW_SECRET };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      // A failing reader that is a CREATE is not reverted but deleted:
      // its delete fails, so it stays.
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
  const { ops, state, failed } = await scenario(target, readers);
  await replayRollback(ops, state, 'S', ctx, {
    failedOperations: failed,
    orphanLogicalIds: new Set(readers.flatMap((r, i) => (r.fate === 'orphan' ? [`R${i}`] : []))),
    onSuperseded: vi.fn(),
    onSupersededSettled: vi.fn(),
  });
  return { copyDeleted: !live.has(NEW) };
}

const readerArb = fc.record({
  kind: fc.constantFrom<'update' | 'create'>('update', 'create'),
  fate: fc.constantFrom<Fate>(
    'reverts',
    'fails',
    'orphan',
    'credential',
    'fwd-landed',
    'fwd-rejected',
    'fwd-unreadable'
  ),
});
const caseArb = fc
  .record({
    target: fc.constantFrom<Target>('created', 'reversal', 'readopt', 'unrecordable', 'delete-first'),
    readers: fc.array(readerArb, { minLength: 1, maxLength: 3 }),
  })
  // A CREATE reads what the same deploy made; a replacement's new copy is
  // read by updated resources (the shape a deploy produces).
  .map(({ target, readers }) =>
    target === 'created'
      ? {
          target,
          readers: readers.map((r) =>
            (r.kind === 'create' && r.fate === 'credential') || FORWARD_FAILED.has(r.fate)
              ? { ...r, fate: 'reverts' as const }
              : r
          ),
        }
      : {
          target,
          readers: readers.map((r) => ({
            kind: 'update' as const,
            // An unkeepable copy under a FAILED reader is outside the model's
            // NoReaderOnDeletedCopy (NoReaderOnDeletedKeepable covers keepable ones).
            fate:
              (target === 'unrecordable' || target === 'delete-first') &&
              (r.fate === 'fails' || r.fate === 'credential')
                ? 'reverts'
                : r.fate,
          })),
        }
  );

describe('orphan-reader twin (#8469): the copy goes exactly when no reader is left on it', () => {
  it('NoReaderOnDeletedCopy and NoNeedlessKeep over every arm and reader mix', async () => {
    let held = 0;
    let freed = 0;
    const forward = new Set<Fate>();
    await fc.assert(
      fc.asyncProperty(caseArb, async ({ target, readers }) => {
        // A rejected forward update never moved its reader; an unreadable one is kept fail-closed.
        const leftOnCopy = readers.some((r) => r.fate !== 'reverts' && r.fate !== 'fwd-rejected');
        const { copyDeleted } = await run(target, readers);
        for (const r of readers) if (FORWARD_FAILED.has(r.fate)) forward.add(r.fate);
        if (leftOnCopy) held++;
        else freed++;
        expect(copyDeleted).toBe(!leftOnCopy);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
    // Both sides of the property were drawn.
    expect(held).toBeGreaterThan(0);
    expect(freed).toBeGreaterThan(0);
    // Every forward-failed reader shape reached a rotation.
    expect([...forward].sort()).toEqual([...FORWARD_FAILED].sort());
  });
});
