/**
 * go-to-k/cdkd#10046: a delete-first reversal is blocked while its old properties name a resource
 * the deploy replaced, unless AWS shows that resource's old copy. An internet gateway holds one
 * attachment, so a needless block makes the re-create fail for good.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { awsSdkError } from '../_aws-sdk-error.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

const ATT = 'AWS::EC2::VPCGatewayAttachment';
const VPC = 'AWS::EC2::VPC';

const MARKS = ['deferred', 'kept', 'unconfirmed', 'absent', 'deleted', 'failed'] as const;
const READS = ['alive', 'gone', 'unreadable', 'throws'] as const;
type Mark = (typeof MARKS)[number];
type Read = (typeof READS)[number];
interface Parent {
  mark: Mark;
  read: Read;
}

const oldVpc = (i: number): string => `vpc-0aaaaaaaaaaaaaaa${i}`;
const newVpc = (i: number): string => `vpc-0bbbbbbbbbbbbbbb${i}`;
const record = (
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown>
): ResourceState => ({ physicalId, resourceType, properties, attributes: {}, dependencies: [] });

async function run(parents: readonly Parent[]) {
  let attachedTo: string | undefined = 'new';
  const calls: string[] = [];
  const warns: string[] = [];
  const attProvider = {
    create: vi.fn(async () => {
      calls.push('create');
      if (attachedTo !== undefined) {
        throw awsSdkError('resource igw-1 is already attached', 'Resource.AlreadyAssociated');
      }
      if (parents.some((p) => p.read === 'gone')) {
        throw awsSdkError('The vpc ID does not exist', 'InvalidVpcID.NotFound');
      }
      attachedTo = 'old';
      return { physicalId: 'IGW|old-2', attributes: {} };
    }),
    delete: vi.fn(async () => {
      calls.push('delete');
      attachedTo = undefined;
    }),
  };
  const vpcProvider = {
    create: vi.fn(async () => ({ physicalId: 'vpc-recreated', attributes: {} })),
    delete: vi.fn(async () => undefined),
    update: vi.fn(async (_l: string, id: string) => ({ physicalId: id, wasReplaced: false })),
    readCurrentState: vi.fn(async (id: string) => {
      const read = parents[Number(id.at(-1))]!.read;
      if (read === 'throws') throw awsSdkError('denied', 'UnauthorizedOperation');
      if (read === 'gone') return RESOURCE_NOT_FOUND;
      return read === 'alive' ? { CidrBlock: '10.0.0.0/16' } : undefined;
    }),
  };
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: string) => warns.push(m)),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProvider: (t: string) => (t === ATT ? attProvider : vpcProvider),
      getProviderFor: (r: { resourceType: string }) => ({
        provider: r.resourceType === ATT ? attProvider : vpcProvider,
        provisionedBy: 'sdk',
      }),
    },
  } as unknown as RollbackExecutorContext;

  const state: Record<string, ResourceState> = {
    Att: record(ATT, 'IGW|new', { InternetGatewayId: 'igw-1', VpcId: newVpc(0) }),
  };
  const ops: CompletedOperation[] = [];
  const failedOperations: FailedOperation[] = [];
  parents.forEach(({ mark }, i) => {
    const previousState = record(VPC, oldVpc(i), { CidrBlock: '10.0.0.0/16' });
    const base = { logicalId: `Vpc${i}`, resourceType: VPC, previousState } as const;
    if (mark === 'failed') {
      failedOperations.push({
        ...base,
        changeType: 'UPDATE',
        oldDeletedBeforeCreate: true,
      } as FailedOperation);
      return;
    }
    if (mark === 'deleted') {
      ops.push({ ...base, changeType: 'DELETE' } as CompletedOperation);
      return;
    }
    state[`Vpc${i}`] = record(VPC, newVpc(i), { CidrBlock: '10.1.0.0/16' });
    ops.push({
      ...base,
      changeType: 'UPDATE',
      physicalId: newVpc(i),
      oldResourceRetained: false,
      ...(mark !== 'absent' && { oldResourceMaySurvive: mark }),
    } as CompletedOperation);
  });
  ops.push({
    logicalId: 'Att',
    changeType: 'UPDATE',
    resourceType: ATT,
    physicalId: 'IGW|new',
    previousState: record(ATT, 'IGW|old', {
      InternetGatewayId: 'igw-1',
      VpcId: oldVpc(0),
      ...(parents.length > 1 && { Peer: oldVpc(1) }),
    }),
    oldResourceRetained: false,
    oldDeletedBeforeCreate: true,
  });
  const result = await replayRollback(ops, state, 'S', ctx, { failedOperations });
  return { calls, warns, state, attachedTo, result, vpcProvider };
}

describe('a delete-first reversal beside replaced resources it names (go-to-k/cdkd#10046)', () => {
  it('moves the gateway back when the old VPC waits for its deferred delete', async () => {
    const r = await run([{ mark: 'deferred', read: 'alive' }]);
    expect(r.calls).toEqual(['delete', 'create']);
    expect(r.attachedTo).toBe('old');
    expect(r.state['Att']!.physicalId).toBe('IGW|old-2');
    expect(r.state['Vpc0']!.physicalId).toBe(oldVpc(0));
    expect(r.result.failures).toBe(0);
    expect(r.warns.join('\n')).not.toContain('not deleting the new');
  });

  const all: Parent[] = MARKS.flatMap((mark) => READS.map((read) => ({ mark, read })));
  const whole = (p: Parent): boolean =>
    (p.mark === 'deferred' || p.mark === 'kept') && p.read === 'alive';

  it.each(all)('deletes first only on a proven old copy: $mark / $read', async (parent) => {
    const r = await run([parent]);
    expect(r.calls[0]).toBe(whole(parent) ? 'delete' : 'create');
    expect(r.attachedTo).toBe(whole(parent) ? 'old' : 'new');
  });

  it('with two named resources, one unproven old copy keeps the block', async () => {
    for (const a of all) {
      for (const b of all) {
        const r = await run([a, b]);
        const proven = whole(a) && whole(b);
        expect(r.calls[0], JSON.stringify([a, b])).toBe(proven ? 'delete' : 'create');
        expect(r.attachedTo, JSON.stringify([a, b])).toBe(proven ? 'old' : 'new');
      }
    }
  });
});
