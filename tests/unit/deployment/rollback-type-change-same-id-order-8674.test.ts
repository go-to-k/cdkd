/**
 * go-to-k/cdkd#8674: a replacement that changed the resource's type and kept
 * its physical id (an IAM role swapped for a user of the same name: two name
 * spaces) has two copies the replay plan told apart by id alone. A plain
 * create-first reversal then deleted the new copy before the resource naming
 * it moved off it, and a deferred one whose old copy is gone re-created it
 * after the revert of the resource naming it (#8632's failure). Copies are now
 * told apart by (type, id), so both order as a renamed reversal does.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const ROLE = 'AWS::IAM::Role';
const USER = 'AWS::IAM::User';
const POLICY = 'AWS::IAM::ManagedPolicy';
const NAME = 'app-principal-01';
const POLICY_ARN = 'arn:aws:iam::123456789012:policy/app-policy';

function rec(
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = []
): ResourceState {
  return { physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' };
}

/** P: a role replaced by a user of the same name, created first. */
const swapP = (mark: CompletedOperation['oldResourceMaySurvive']): CompletedOperation => ({
  logicalId: 'P',
  changeType: 'UPDATE',
  resourceType: USER,
  provisionedBy: 'sdk',
  physicalId: NAME,
  previousState: rec(NAME, ROLE, { RoleName: NAME }),
  properties: { UserName: NAME },
  oldResourceRetained: false,
  ...(mark !== undefined && { oldResourceMaySurvive: mark }),
});
/** A: a managed policy attached to the role before, to the user now. */
const policyA = (): CompletedOperation => ({
  logicalId: 'A',
  changeType: 'UPDATE',
  resourceType: POLICY,
  provisionedBy: 'sdk',
  physicalId: POLICY_ARN,
  previousState: rec(POLICY_ARN, POLICY, { Roles: [NAME] }, ['P']),
  properties: { Users: [NAME] },
  oldResourceRetained: false,
});

describe('a replacement that changed type and kept its physical id (#8674)', () => {
  let live: Set<string>;
  let calls: string[];
  let ctx: RollbackExecutorContext;

  beforeEach(() => {
    const key = (type: string, id: string): string => `${type} ${id}`;
    live = new Set([key(USER, NAME), key(POLICY, POLICY_ARN)]);
    calls = [];
    // IAM's traits: the policy cannot attach to a role that does not exist,
    // and a user with an attached policy cannot be deleted.
    const refuse = (call: string): string | undefined => {
      if (call === 'update A' && !live.has(key(ROLE, NAME))) return 'NoSuchEntity: role';
      if (call === `delete P ${NAME} ${USER}` && !calls.includes('update A')) {
        return 'DeleteConflict: detach the policy first';
      }
      return undefined;
    };
    const run = (call: string): void => {
      const reason = refuse(call);
      calls.push(call);
      if (reason !== undefined) throw new Error(reason);
    };
    const provider = {
      create: vi.fn(async (logicalId: string, type: string) => {
        run(`create ${logicalId} ${type}`);
        live.add(key(type, NAME));
        return { physicalId: NAME, attributes: {} };
      }),
      update: vi.fn(async (logicalId: string, physicalId: string) => {
        run(`update ${logicalId}`);
        return { physicalId, wasReplaced: false, attributes: {} };
      }),
      delete: vi.fn(async (logicalId: string, physicalId: string, type: string) => {
        run(`delete ${logicalId} ${physicalId} ${type}`);
        live.delete(key(type, physicalId));
      }),
      readCurrentState: vi.fn(async (physicalId: string, _l: string, type: string) =>
        live.has(key(type, physicalId)) ? { Name: physicalId } : RESOURCE_NOT_FOUND
      ),
    };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getProvider: () => provider,
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  const state = (): Record<string, ResourceState> => ({
    P: rec(NAME, USER, { UserName: NAME }),
    A: rec(POLICY_ARN, POLICY, { Users: [NAME] }, ['P']),
  });

  it('re-creates a gone deferred old copy before the revert of the resource naming it', async () => {
    const s = state();
    const result = await replayRollback([swapP('deferred'), policyA()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls).toEqual([`create P ${ROLE}`, 'update A', `delete P ${NAME} ${USER}`]);
    expect(s['P']).toMatchObject({ physicalId: NAME, resourceType: ROLE });
  });

  it('deletes the new copy of a plain create-first reversal after the resource naming it moved off', async () => {
    const s = state();
    const result = await replayRollback([swapP(undefined), policyA()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls).toEqual([`create P ${ROLE}`, 'update A', `delete P ${NAME} ${USER}`]);
  });

  it('re-adopts a surviving deferred old copy at the delete step, after the revert, with no create', async () => {
    live.add(`${ROLE} ${NAME}`);
    const s = state();
    const result = await replayRollback([swapP('deferred'), policyA()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls).toEqual(['update A', `delete P ${NAME} ${USER}`]);
    expect(s['P']).toMatchObject({ physicalId: NAME, resourceType: ROLE });
  });
});
