/**
 * go-to-k/cdkd#8837 (review round 10, X10-1): a case-only inline policy
 * rename whose recorded document cannot be put back reads the live one first.
 * That read ran after the principal's other writes (a permissions boundary
 * deleted, a managed policy detached), so a denied read stopped the update
 * with those already applied. Each principal's `update()` now reads before
 * its first write: a denied read sends nothing but reads.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { IAMPolicyProvider } from '../../../src/provisioning/providers/iam-policy-provider.js';
import {
  isResourceDeadlineStop,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';

const DOC_A = {
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '*' }],
};
const DOC_B = {
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action: 's3:PutObject', Resource: '*' }],
};
const BOUNDARY = 'arn:aws:iam::aws:policy/PowerUserAccess';
const MANAGED = 'arn:aws:iam::aws:policy/ReadOnlyAccess';
const TRUST = {
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Principal: { Service: 'ec2.amazonaws.com' }, Action: 'sts:AssumeRole' }],
};

/** The recorded policy is masked, so its document comes from IAM. */
const PREV_POLICIES = [{ PolicyName: 'CasePol', PolicyDocument: '***' }];
const NEXT_POLICIES = [{ PolicyName: 'casepol', PolicyDocument: DOC_B }];

const KINDS = [
  {
    kind: 'role',
    getPolicy: 'GetRolePolicyCommand',
    firstWrite: 'DeleteRolePermissionsBoundaryCommand',
    run: () =>
      new IAMRoleProvider().update(
        'Role',
        'r',
        'AWS::IAM::Role',
        { AssumeRolePolicyDocument: TRUST, Policies: NEXT_POLICIES },
        {
          AssumeRolePolicyDocument: TRUST,
          PermissionsBoundary: BOUNDARY,
          ManagedPolicyArns: [MANAGED],
          Policies: PREV_POLICIES,
        }
      ),
  },
  {
    kind: 'user',
    getPolicy: 'GetUserPolicyCommand',
    firstWrite: 'DeleteUserPermissionsBoundaryCommand',
    run: () =>
      new IAMUserGroupProvider().update(
        'User',
        'u',
        'AWS::IAM::User',
        { Policies: NEXT_POLICIES },
        { PermissionsBoundary: BOUNDARY, ManagedPolicyArns: [MANAGED], Policies: PREV_POLICIES }
      ),
  },
  {
    kind: 'group',
    getPolicy: 'GetGroupPolicyCommand',
    firstWrite: 'DetachGroupPolicyCommand',
    run: () =>
      new IAMUserGroupProvider().update(
        'Group',
        'g',
        'AWS::IAM::Group',
        // A moved Path: `UpdateGroup` is the group's first write.
        { Path: '/moved/', Policies: NEXT_POLICIES },
        { Path: '/', ManagedPolicyArns: [MANAGED], Policies: PREV_POLICIES }
      ),
  },
] as const;

const sent = () => mockSend.mock.calls.map((c) => (c[0] as object).constructor.name);

function respond(denyPolicyRead: boolean, policyReadMs = 0) {
  mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    const name = command.constructor.name;
    if (/^Get(Role|User|Group)PolicyCommand$/.test(name)) {
      if (denyPolicyRead) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
      if (policyReadMs > 0) await new Promise((resolve) => setTimeout(resolve, policyReadMs));
      return { PolicyDocument: encodeURIComponent(JSON.stringify(DOC_A)) };
    }
    if (name === 'GetRoleCommand') {
      return { Role: { RoleName: 'r', RoleId: 'AROA1', Arn: 'arn:aws:iam::1:role/r' } };
    }
    if (name === 'GetUserCommand') {
      return { User: { UserName: 'u', UserId: 'AIDA1', Arn: 'arn:aws:iam::1:user/u' } };
    }
    if (name === 'GetGroupCommand') {
      return { Group: { GroupName: 'g', GroupId: 'AGPA1', Arn: 'arn:aws:iam::1:group/g' } };
    }
    return {};
  });
}

beforeEach(() => {
  mockSend.mockReset();
});

describe.each(KINDS)('$kind update: respelling preflight (X10-1)', ({ getPolicy, firstWrite, run }) => {
  it('a denied read of the live document sends no write at all', async () => {
    respond(true);
    await expect(run()).rejects.toThrow(/Could not read inline policy .* deleted nothing/);
    expect(sent()).toContain(getPolicy);
    expect(sent().filter((name) => !/^(Get|List)/.test(name))).toEqual([]);
  });

  it('a readable one goes on to the other writes, then the respelling (control)', async () => {
    respond(false);
    await run();
    const names = sent();
    expect(names).toContain(firstWrite);
    expect(names.indexOf(getPolicy)).toBeLessThan(names.indexOf(firstWrite));
    // Read once, by update() (P1b): the put step reuses that document.
    expect(names.filter((name) => name === getPolicy)).toHaveLength(1);
  });
});

/**
 * X11-1: the restore document's read can end past `--resource-timeout`; the
 * principal's writes after it must not go out. Fake time: a 25 ms deadline,
 * a 55 ms read.
 */
async function pastDeadline(work: () => Promise<unknown>): Promise<unknown> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  try {
    respond(false, 55);
    let inner!: Promise<unknown>;
    const outer = withResourceDeadline(
      () => {
        inner = work();
        return inner;
      },
      { warnAfterMs: 1, timeoutMs: 25, onTimeout: () => new Error('deadline fired') }
    );
    const outerSettled = outer.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(3_600_000);
    await outerSettled;
    return await inner.then(
      () => 'resolved',
      (error: unknown) => error
    );
  } finally {
    vi.useRealTimers();
  }
}

const writes = () => sent().filter((name) => !/^(Get|List)/.test(name));

describe.each(KINDS)('$kind update: a respelling read ending past the deadline (X11-1)', ({ getPolicy, run }) => {
  it('sends no write after it', async () => {
    const reason = await pastDeadline(run);
    expect(isResourceDeadlineStop(reason)).toBe(true);
    expect(sent()).toContain(getPolicy);
    expect(writes()).toEqual([]);
  });
});

describe('AWS::IAM::Policy update: a respelling read ending past the deadline (X11-1)', () => {
  it('sends no write after it', async () => {
    const reason = await pastDeadline(() =>
      new IAMPolicyProvider().update(
        'P',
        'CasePol',
        'AWS::IAM::Policy',
        { PolicyName: 'casepol', PolicyDocument: DOC_B, Roles: ['r1'] },
        { PolicyName: 'CasePol', PolicyDocument: '***', Roles: ['r1'] }
      )
    );
    expect(isResourceDeadlineStop(reason)).toBe(true);
    expect(sent()).toContain('GetRolePolicyCommand');
    expect(writes()).toEqual([]);
  });
});
