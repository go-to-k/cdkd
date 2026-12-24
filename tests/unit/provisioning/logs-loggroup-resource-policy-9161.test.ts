import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudWatchLogs: { send, config: { region: () => Promise.resolve('us-east-1') } },
    sts: { send: vi.fn(async () => ({ Account: '123456789012' })) },
  }),
}));

import { LogsLogGroupProvider } from '../../../src/provisioning/providers/logs-loggroup-provider.js';
import type { ReadCurrentStateContext } from '../../../src/types/resource.js';

const TYPE = 'AWS::Logs::LogGroup';
const ARN = 'arn:aws:logs:us-east-1:123456789012:log-group:g';
const LIVE = { Statement: [{ Sid: 'Oob', Principal: { AWS: 'arn:aws:iam::123456789012:root' } }] };
let policies: unknown;

beforeEach(() => {
  policies = [{ policyDocument: JSON.stringify(LIVE), revisionId: '7' }];
  send.mockReset();
  send.mockImplementation(async (command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'DescribeLogGroupsCommand':
        return { logGroups: [{ logGroupName: 'g', arn: `${ARN}:*` }] };
      case 'DescribeResourcePoliciesCommand':
        if (policies instanceof Error) throw policies;
        return { resourcePolicies: policies };
      default:
        return {};
    }
  });
});

const sent = (name: string) =>
  send.mock.calls.map(([c]) => c).filter((c) => c.constructor.name === name).map((c) => c.input);
const read = async (context?: Partial<ReadCurrentStateContext>) =>
  (await new LogsLogGroupProvider().readCurrentState(
    'g', 'Logs', TYPE, {}, context as ReadCurrentStateContext | undefined
  )) as Record<string, unknown>;

describe('a log group resource policy (#9161)', () => {
  it('a drift read reports a policy the template does not declare', async () => {
    expect((await read({ unreadKeys: new Set() }))['ResourcePolicyDocument']).toEqual(LIVE);
    expect(sent('DescribeResourcePoliciesCommand')).toEqual([{ resourceArn: ARN, policyScope: 'RESOURCE' }]);
  });

  it('leaves the key out when there is none', async () => {
    policies = [];
    expect(await read({})).not.toHaveProperty('ResourcePolicyDocument');
  });

  it('a denied read is noted, never taken for unset', async () => {
    policies = Object.assign(new Error('no'), { name: 'AccessDeniedException' });
    const unreadKeys = new Set<string>();
    expect(await read({ unreadKeys })).not.toHaveProperty('ResourcePolicyDocument');
    expect([...unreadKeys]).toEqual(['ResourcePolicyDocument']);
  });

  it("a deploy's own read costs no call unless the baseline holds a policy", async () => {
    await read({ afterOwnWrite: true });
    expect(sent('DescribeResourcePoliciesCommand')).toEqual([]);
    const kept = await read({ afterOwnWrite: true, previousBaseline: { ResourcePolicyDocument: LIVE } });
    expect(kept['ResourcePolicyDocument']).toEqual(LIVE);
  });

  const update = (next: Record<string, unknown>, before: Record<string, unknown>) =>
    new LogsLogGroupProvider().update('Logs', 'g', TYPE, next, before);

  it('a revert deletes the policy at its live revision', async () => {
    await update({}, { ResourcePolicyDocument: LIVE });
    expect(sent('DeleteResourcePolicyCommand')).toEqual([{ resourceArn: ARN, expectedRevisionId: '7' }]);
  });

  it('a revert puts back a recorded policy in the principal form AWS takes', async () => {
    policies = [];
    await update({ ResourcePolicyDocument: LIVE }, {});
    const [put] = sent('PutResourcePolicyCommand');
    expect(put).toEqual({ resourceArn: ARN, policyDocument: expect.any(String) });
    expect(JSON.parse(put.policyDocument).Statement[0].Principal.AWS).toBe('123456789012');
  });

  it('rewrites an account principal alone, not a condition', async () => {
    policies = [];
    const root = 'arn:aws:iam::123456789012:root';
    const Condition = { ArnEquals: { 'aws:PrincipalArn': root } };
    const document = { Statement: { Effect: 'Deny', Principal: { AWS: [root] }, Condition } };
    await update({ ResourcePolicyDocument: document }, {});
    expect(JSON.parse(sent('PutResourcePolicyCommand')[0].policyDocument).Statement).toEqual({
      Effect: 'Deny',
      Principal: { AWS: ['123456789012'] },
      Condition,
    });
  });

  describe('the statement AWS adds for log delivery', () => {
    const delivery = {
      Sid: 'AWSLogDeliveryWrite1',
      Effect: 'Allow',
      Principal: { Service: 'delivery.logs.amazonaws.com' },
      Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      Resource: `${ARN}:log-stream:*`,
      Condition: {
        StringEquals: { 'aws:SourceAccount': '123456789012' },
        ArnLike: { 'aws:SourceArn': 'arn:aws:logs:us-east-1:123456789012:*' },
      },
    };
    const hold = (...Statement: unknown[]) => {
      policies = [{ policyDocument: JSON.stringify({ Version: '2012-10-17', Statement }), revisionId: '7' }];
    };

    it('is not read as a hand edit, and one beside it still is', async () => {
      hold(delivery);
      expect(await read({})).not.toHaveProperty('ResourcePolicyDocument');
      hold(delivery, LIVE.Statement[0]);
      expect((await read({}))['ResourcePolicyDocument']).toMatchObject({ Statement: LIVE.Statement });
    });

    it.each([
      ['another principal', { Principal: { Service: 'delivery.logs.amazonaws.com', AWS: '*' } }],
      ['no principal', { Principal: undefined, NotPrincipal: { AWS: '1' } }],
      ['another action', { Action: 'logs:*' }],
      ['no action', { Action: [] }],
      ['another resource', { Resource: '*' }],
      ['no condition', { Condition: undefined }],
      ['another account', { Condition: { StringEquals: { 'aws:SourceAccount': '210987654321' } } }],
    ])('is reported with %s', async (_label, change) => {
      hold({ ...delivery, ...change });
      expect(await read({})).toHaveProperty('ResourcePolicyDocument');
    });

    it('survives a revert that removes or replaces the rest', async () => {
      hold(delivery, LIVE.Statement[0]);
      await update({}, { ResourcePolicyDocument: LIVE });
      await update({ ResourcePolicyDocument: { Statement: [{ Sid: 'Own' }] } }, { ResourcePolicyDocument: LIVE });
      expect(sent('DeleteResourcePolicyCommand')).toEqual([]);
      expect(sent('PutResourcePolicyCommand').map((p) => JSON.parse(p.policyDocument).Statement)).toEqual([
        [delivery],
        [{ Sid: 'Own' }, delivery],
      ]);
    });

    it('goes with a template that declared it', async () => {
      hold(delivery);
      await update({}, { ResourcePolicyDocument: { Statement: [delivery] } });
      expect(sent('DeleteResourcePolicyCommand')).toHaveLength(1);
    });
  });

  it('an unrelated update makes no policy call', async () => {
    await update({ RetentionInDays: 7 }, { RetentionInDays: 3 });
    expect(send.mock.calls.filter(([c]) => /ResourcePolic/.test(c.constructor.name))).toEqual([]);
  });
});
