import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { NoSuchEntityException } from '@aws-sdk/client-iam';

// go-to-k/cdkd#7432: an AWS::IAM::Policy CREATE refuses, before any put, a
// principal that already holds an inline policy of its name from another
// owner, as CloudFormation does. Put*Policy is an upsert: without the check
// the create took the other owner's policy over, and destroy deleted it.

const { mockSend, childLogger } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  },
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { IAMPolicyProvider } from '../../../src/provisioning/providers/iam-policy-provider.js';
import {
  priorAttemptLookup,
  withPriorAttempts,
  isRefusedBeforeApplying,
} from '../../../src/deployment/prior-attempt-scope.js';
import {
  destroyStackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::IAM::Policy';
const NAME = 'Shared';
const DOC = {
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action: 'sqs:ListQueues', Resource: '*' }],
};
const OTHER_DOC = {
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action: 's3:ListAllMyBuckets', Resource: '*' }],
};
const PROPS = { PolicyName: NAME, PolicyDocument: DOC, Roles: ['ext-role'] };

const encoded = (doc: unknown): string => encodeURIComponent(JSON.stringify(doc));
const noSuchEntity = (): NoSuchEntityException =>
  new NoSuchEntityException({ message: 'cannot be found', $metadata: {} });

/** Answer each Get*Policy from `held` (principal -> document), every put with {}. */
function answer(held: Record<string, unknown | Error>): void {
  mockSend.mockImplementation((command: { constructor: { name: string }; input: never }) => {
    const name = command.constructor.name;
    if (/^Get(Role|Group|User)PolicyCommand$/.test(name)) {
      const input = command.input as Record<string, string>;
      const principal = input['RoleName'] ?? input['GroupName'] ?? input['UserName'];
      const value = held[principal!];
      if (value === undefined) return Promise.reject(noSuchEntity());
      if (value instanceof Error) return Promise.reject(value);
      return Promise.resolve({ PolicyDocument: encoded(value) });
    }
    return Promise.resolve({});
  });
}

const puts = (): string[] =>
  mockSend.mock.calls
    .map(([c]) => (c as { constructor: { name: string } }).constructor.name)
    .filter((n) => n.startsWith('Put'));

async function createError(
  props: Record<string, unknown> = PROPS,
  context?: Record<string, unknown>
): Promise<Error> {
  return new IAMPolicyProvider().create('P', TYPE, props, context).then(
    () => {
      throw new Error('expected create to fail');
    },
    (e: unknown) => e as Error
  );
}

const record = (
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown>
): ResourceState => ({ physicalId, resourceType, properties }) as unknown as ResourceState;

describe('AWS::IAM::Policy create on a held inline-policy name (go-to-k/cdkd#7432)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    childLogger.warn.mockReset();
  });

  it('refuses a role holding the name from another owner, with nothing put', async () => {
    answer({ 'ext-role': OTHER_DOC });
    const error = await createError();
    expect(error.message).toContain('The policy Shared already exists on the role ext-role.');
    expect(puts()).toEqual([]);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(isRefusedBeforeApplying(error, 'P')).toBe(true);
  });

  it('refuses a user or group holder too, before the put to any principal', async () => {
    answer({ 'ext-user': OTHER_DOC });
    const error = await createError({ ...PROPS, Roles: ['free-role'], Users: ['ext-user'] });
    expect(error.message).toContain('already exists on the user ext-user.');
    expect(puts()).toEqual([]);

    mockSend.mockReset();
    answer({ 'ext-group': OTHER_DOC });
    const groupError = await createError({ PolicyName: NAME, PolicyDocument: DOC, Groups: ['ext-group'] });
    expect(groupError.message).toContain('already exists on the group ext-group.');
    expect(puts()).toEqual([]);
  });

  it('refuses even a holder whose document equals what it sends, without own evidence', async () => {
    answer({ 'ext-role': DOC });
    await createError();
    expect(puts()).toEqual([]);
  });

  it('puts when no principal holds the name', async () => {
    answer({});
    await new IAMPolicyProvider().create('P', TYPE, PROPS);
    expect(puts()).toEqual(['PutRolePolicyCommand']);
  });

  it('warns and puts when the read is denied (403)', async () => {
    answer({
      'ext-role': Object.assign(new Error('not authorized to perform iam:GetRolePolicy'), {
        name: 'AccessDenied',
        $metadata: { httpStatusCode: 403 },
      }),
    });
    await new IAMPolicyProvider().create('P', TYPE, PROPS);
    expect(puts()).toEqual(['PutRolePolicyCommand']);
    expect(childLogger.warn.mock.calls.join('\n')).toContain('Grant iam:GetRolePolicy');
  });

  it('refuses when the read fails otherwise, with nothing put', async () => {
    answer({ 'ext-role': Object.assign(new Error('boom'), { name: 'ServiceFailure' }) });
    const error = await createError();
    expect(error.message).toContain('could not read whether role ext-role already holds');
    expect(puts()).toEqual([]);
  });

  it("puts over a holder another IAM::Policy record of this stack writes (a rename)", async () => {
    answer({ 'ext-role': OTHER_DOC });
    const view = destroyStackRecordsView({
      Old: record(TYPE, NAME, { PolicyName: NAME, Roles: ['EXT-ROLE'] }),
    });
    await withStackRecords(view, () => new IAMPolicyProvider().create('P', TYPE, PROPS));
    expect(puts()).toEqual(['PutRolePolicyCommand']);
  });

  it("puts over a holder the role's own Policies or a standalone RolePolicy record writes", async () => {
    answer({ 'ext-role': OTHER_DOC });
    const viaRole = destroyStackRecordsView({
      Role: record('AWS::IAM::Role', 'ext-role', {
        Policies: [{ PolicyName: NAME, PolicyDocument: OTHER_DOC }],
      }),
    });
    await withStackRecords(viaRole, () => new IAMPolicyProvider().create('P', TYPE, PROPS));
    const viaStandalone = destroyStackRecordsView({
      Rp: record('AWS::IAM::RolePolicy', 'x', { RoleName: 'ext-role', PolicyName: NAME }),
    });
    await withStackRecords(viaStandalone, () => new IAMPolicyProvider().create('P', TYPE, PROPS));
    expect(puts()).toEqual(['PutRolePolicyCommand', 'PutRolePolicyCommand']);
  });

  it('refuses when a stack record writes the name on ANOTHER principal, or another name', async () => {
    answer({ 'ext-role': OTHER_DOC });
    const view = destroyStackRecordsView({
      A: record(TYPE, NAME, { PolicyName: NAME, Roles: ['other-role'] }),
      B: record(TYPE, 'Other', { PolicyName: 'Other', Roles: ['ext-role'] }),
      C: record('AWS::IAM::Role', 'other-role', { Policies: [{ PolicyName: NAME }] }),
      // The create's own logical id is never its own evidence.
      P: record(TYPE, NAME, { PolicyName: NAME, Roles: ['ext-role'] }),
    });
    await withStackRecords(view, () => createError());
    expect(puts()).toEqual([]);
  });

  it('warns and puts on a rollback replay restoring the recorded policy', async () => {
    answer({ 'ext-role': OTHER_DOC });
    await new IAMPolicyProvider().create('P', TYPE, PROPS, { replayingState: true });
    expect(puts()).toEqual(['PutRolePolicyCommand']);
    expect(childLogger.warn.mock.calls.join('\n')).toContain('rollback replay restores');
  });

  it("re-sends its own leftover: an equal document after this dispatch's ambiguous put", async () => {
    answer({ 'ext-role': DOC });
    const lookup = priorAttemptLookup('P', () => Promise.resolve([]));
    lookup.notePossiblyLanded();
    await withPriorAttempts(lookup, () => new IAMPolicyProvider().create('P', TYPE, PROPS));
    expect(puts()).toEqual(['PutRolePolicyCommand']);
  });

  it('refuses a DIFFERENT document after an ambiguous put, kept as evidence', async () => {
    answer({ 'ext-role': OTHER_DOC });
    const lookup = priorAttemptLookup('P', () => Promise.resolve([]));
    lookup.notePossiblyLanded();
    const error = await withPriorAttempts(lookup, () => createError());
    expect(error.message).toContain('got no definite answer');
    expect(isRefusedBeforeApplying(error, 'P')).toBe(false);
    expect(puts()).toEqual([]);
  });

  it("re-sends a journaled failed attempt's equal document on the same principal", async () => {
    answer({ 'ext-role': DOC });
    const lookup = priorAttemptLookup('P', () =>
      Promise.resolve([{ PolicyName: NAME, PolicyDocument: DOC, Roles: ['ext-role'] }])
    );
    await withPriorAttempts(lookup, () => new IAMPolicyProvider().create('P', TYPE, PROPS));
    expect(puts()).toEqual(['PutRolePolicyCommand']);
  });

  it('refuses a journaled attempt naming another principal, another name, or an unreadable journal', async () => {
    answer({ 'ext-role': DOC });
    for (const attempts of [
      () => Promise.resolve([{ PolicyName: NAME, PolicyDocument: DOC, Roles: ['other-role'] }]),
      () => Promise.resolve([{ PolicyName: 'Other', PolicyDocument: DOC, Roles: ['ext-role'] }]),
      () => Promise.reject(new Error('journal unreadable')),
    ]) {
      const lookup = priorAttemptLookup('P', attempts);
      await withPriorAttempts(lookup, () => createError());
    }
    expect(puts()).toEqual([]);
  });

  it('records a possibly-landed put on an ambiguous put failure', async () => {
    answer({});
    mockSend.mockImplementation((command: { constructor: { name: string } }) =>
      command.constructor.name === 'PutRolePolicyCommand'
        ? Promise.reject(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }))
        : command.constructor.name.startsWith('Get')
          ? Promise.reject(noSuchEntity())
          : Promise.resolve({})
    );
    const lookup = priorAttemptLookup('P', () => Promise.resolve([]));
    await withPriorAttempts(lookup, () => createError());
    expect(lookup.possiblyLanded()).toBe(true);
  });
});
