import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreatePolicyCommand,
  CreateRoleCommand,
  DeletePolicyCommand,
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  PutRolePolicyCommand,
} from '@aws-sdk/client-iam';

/**
 * go-to-k/cdkd#8263: whether an `update()` keeps an un-named resource's
 * recorded name is decided by PROVENANCE (did the template declare a name, now
 * or before), never by the name's shape. The #5064 guard used to accept only
 * cdkd's own `{stack}-{logicalId}[-12 hex]`, so CloudFormation's
 * `{stack}-{logicalId}-{12 mixed-case}` after `cdkd import
 * --migrate-from-cloudformation` replaced the role on its first update.
 *
 * Generated over the input space: every provider that re-derives a name in
 * `update()` x every source a recorded name can come from x every declaration
 * state x a no-op and a changed update. A broken guard fails sources neither
 * the issue's name nor cdkd's schemes cover. The provider population itself is
 * fenced by `generated-name-guard-population-8263.test.ts`.
 */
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
import { IAMManagedPolicyProvider } from '../../../src/provisioning/providers/iam-managed-policy-provider.js';
import { IAMPolicyProvider } from '../../../src/provisioning/providers/iam-policy-provider.js';
import { generateResourceName, withStackScope } from '../../../src/provisioning/resource-name.js';

const STACK = 'main-CdkdCoverageAudit';
const ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const OTHER_ID = '7b1e2c3d-9a8f-4e6d-b5c4-a3b2c1d0e9f8';
const scopes = {
  v13: { stackName: STACK, stackInstanceId: ID, nameGenerations: new Map() },
  legacy: { stackName: STACK, stackInstanceId: undefined, nameGenerations: undefined },
};

/** Every source a recorded name of an un-named resource can come from. */
function nameSources(logicalId: string, maxLength: number): Array<[string, string]> {
  const cdkd = (id: string | undefined): string =>
    withStackScope({ stackName: STACK, stackInstanceId: id, nameGenerations: new Map() }, () =>
      generateResourceName(logicalId, { maxLength })
    );
  const cut = (value: string, length: number): string => value.slice(0, length);
  return [
    ['cdkd legacy scheme', cdkd(undefined)],
    ["cdkd suffixed scheme, an earlier lifetime's id", cdkd(OTHER_ID)],
    ['CloudFormation, the issue shape', `${STACK}-${logicalId}-hghoju5DCn3G`],
    ['CloudFormation, an upper-case-only suffix', `${STACK}-${logicalId}-1A2B3C4D5E6F`],
    ['CloudFormation, a 13-character suffix', `${STACK}-${logicalId}-AbCdEfGhIjKlM`],
    [
      'CloudFormation, a truncated long base',
      `${cut(`${STACK}LongerStackNamePart`, 20)}-${cut(`${logicalId}WithAVeryLongConstructPath`, 30)}-Xy12Zw34Qr56`,
    ],
    [
      'CloudFormation, a nested stack',
      `${STACK}-NestedStackNe-1Q2W3E4R5T6Y-${logicalId}-aB3dE5gH7jK9`,
    ],
    ['another stack name (a migration under a new stack name)', `OtherStack-${logicalId}-hghoju5DCn3G`],
    ['any name a plain import mapped onto the logical id', 'someone-elses-name'],
  ];
}

const sent = (klass: abstract new (...args: never[]) => unknown): Array<Record<string, unknown>> =>
  mockSend.mock.calls
    .filter((c) => c[0] instanceof klass)
    .map((c) => (c[0] as { input: Record<string, unknown> }).input);

const doc = (actions: string[]) => ({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: actions }],
});

beforeEach(() => {
  vi.clearAllMocks();
  mockSend.mockImplementation(async (command: unknown) => {
    if (command instanceof CreateRoleCommand) {
      const name = (command.input as { RoleName: string }).RoleName;
      return { Role: { RoleName: name, Arn: `arn:aws:iam::1:role/${name}`, RoleId: 'R' } };
    }
    if (command instanceof CreatePolicyCommand) {
      const name = (command.input as { PolicyName: string }).PolicyName;
      return { Policy: { Arn: `arn:aws:iam::1:policy/${name}` } };
    }
    return {};
  });
});

interface Subject {
  type: string;
  logicalId: string;
  maxLength: number;
  nameKey: string;
  /** The physical id a recorded name is stored under. */
  physicalId: (name: string) => string;
  bags: (changed: boolean) => { desired: Record<string, unknown>; previous: Record<string, unknown> };
  run: (
    physicalId: string,
    desired: Record<string, unknown>,
    previous: Record<string, unknown>
  ) => Promise<{ physicalId: string }>;
  /** The names the update created and removed. */
  created: () => unknown[];
  removed: () => unknown[];
}

const SUBJECTS: Subject[] = [
  {
    type: 'AWS::IAM::Role',
    logicalId: 'CoverageAuditRoleA2FB9963',
    maxLength: 64,
    nameKey: 'RoleName',
    physicalId: (name) => name,
    bags: (changed) => ({
      desired: { AssumeRolePolicyDocument: doc(changed ? ['sts:AssumeRole', 'sts:TagSession'] : ['sts:AssumeRole']) },
      previous: { AssumeRolePolicyDocument: doc(['sts:AssumeRole']) },
    }),
    run: (physicalId, desired, previous) =>
      new IAMRoleProvider().update('CoverageAuditRoleA2FB9963', physicalId, 'AWS::IAM::Role', desired, previous),
    created: () => sent(CreateRoleCommand).map((i) => i['RoleName']),
    removed: () => sent(DeleteRoleCommand).map((i) => i['RoleName']),
  },
  {
    type: 'AWS::IAM::ManagedPolicy',
    logicalId: 'AuditPolicy1A2B3C4D',
    maxLength: 128,
    nameKey: 'ManagedPolicyName',
    physicalId: (name) => `arn:aws:iam::123456789012:policy/${name}`,
    bags: (changed) => ({
      desired: { PolicyDocument: doc(changed ? ['s3:GetObject', 's3:ListBucket'] : ['s3:GetObject']) },
      previous: { PolicyDocument: doc(['s3:GetObject']) },
    }),
    run: (physicalId, desired, previous) =>
      new IAMManagedPolicyProvider().update(
        'AuditPolicy1A2B3C4D',
        physicalId,
        'AWS::IAM::ManagedPolicy',
        desired,
        previous
      ),
    created: () => sent(CreatePolicyCommand).map((i) => i['PolicyName']),
    removed: () => sent(DeletePolicyCommand).map((i) => i['PolicyArn']),
  },
  {
    type: 'AWS::IAM::Policy',
    logicalId: 'AuditInline5E6F7A8B',
    maxLength: 64,
    nameKey: 'PolicyName',
    physicalId: (name) => name,
    bags: (changed) => ({
      desired: {
        Roles: ['r'],
        PolicyDocument: doc(changed ? ['s3:GetObject', 's3:ListBucket'] : ['s3:GetObject']),
      },
      previous: { Roles: ['r'], PolicyDocument: doc(['s3:GetObject']) },
    }),
    run: (physicalId, desired, previous) =>
      new IAMPolicyProvider().update('AuditInline5E6F7A8B', physicalId, 'AWS::IAM::Policy', desired, previous),
    // An inline policy's "replacement" is a PUT under the new name plus a
    // DELETE of the old one: a put under the recorded name is an update.
    created: () => sent(PutRolePolicyCommand).map((i) => i['PolicyName']),
    removed: () => sent(DeleteRolePolicyCommand).map((i) => i['PolicyName']),
  },
];

describe.each(SUBJECTS)('$type: an un-named resource keeps its recorded name (#8263)', (subject) => {
  const cases = nameSources(subject.logicalId, subject.maxLength).flatMap(([source, name]) =>
    (['v13', 'legacy'] as const).flatMap((scope) =>
      [false, true].map((changed) => ({ source, name, scope, changed }))
    )
  );

  it.each(cases)('$source, $scope scope, changed=$changed', async ({ name, scope, changed }) => {
    const { desired, previous } = subject.bags(changed);
    const physicalId = subject.physicalId(name);
    const result = await withStackScope(scopes[scope], () => subject.run(physicalId, desired, previous));
    expect(result.physicalId).toBe(physicalId);
    expect(subject.removed()).toEqual([]);
    // The inline policy puts its document under the recorded name.
    expect(subject.created().filter((n) => n !== name)).toEqual([]);
  });
});

describe.each(SUBJECTS)('$type: a declared name still decides (#5064, #8263)', (subject) => {
  const recorded = `${STACK}-${subject.logicalId}-hghoju5DCn3G`;

  it.each([
    ['declared now, never before', { now: 'audit-name', before: undefined }],
    ['declared before, removed now', { now: undefined, before: recorded }],
    ['declared before and renamed now', { now: 'audit-name', before: recorded }],
  ])('%s: the resource is renamed', async (_label, { now, before }) => {
    const { desired, previous } = subject.bags(true);
    if (now !== undefined) desired[subject.nameKey] = now;
    if (before !== undefined) previous[subject.nameKey] = before;
    const physicalId = subject.physicalId(recorded);
    const result = await withStackScope(scopes.v13, () => subject.run(physicalId, desired, previous));
    expect(result.physicalId).not.toBe(physicalId);
    expect(subject.created().filter((n) => n !== recorded).length).toBeGreaterThan(0);
  });
});
