/**
 * go-to-k/cdkd#9437: a delete-first provider's delete tells `deleteOldFirst` when it removed
 * nothing (the old resource was already gone, or another record of the stack holds it), so a
 * failed create keeps the verdict of an update that removed nothing: a resource deleted outside
 * cdkd is not re-created by the rollback. A delete that removed the resource says nothing.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { InvalidParameterException, NotFoundException } from '@aws-sdk/client-sns';
import { deleteOldFirst } from '../../../src/provisioning/old-delete-first.js';
import { withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import type { OldDeleteEvent, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:t';
const SUB_ARN = `${TOPIC}:old`;
const subscription = { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q' };
const ingress = { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '10.0.0.0/8' };

type Send = (command: { constructor: { name: string }; input: unknown }) => Promise<unknown>;

async function sns(send: Send): Promise<ResourceProvider> {
  const { SNSSubscriptionProvider } = await import(
    '../../../src/provisioning/providers/sns-subscription-provider.js'
  );
  const provider = new SNSSubscriptionProvider();
  (provider as unknown as { snsClient: unknown }).snsClient = {
    send: vi.fn(send),
    config: { region: async () => 'us-east-1' },
  };
  return provider;
}

async function ec2(send: Send): Promise<ResourceProvider> {
  const { EC2Provider } = await import('../../../src/provisioning/providers/ec2-provider.js');
  const provider = new EC2Provider();
  (provider as unknown as { ec2Client: unknown }).ec2Client = {
    send: vi.fn(send),
    config: { region: async () => 'us-east-1' },
  };
  return provider;
}

const named = (name: string, message: string): Error => Object.assign(new Error(message), { name });
/** What an SDK client answers after resending a call whose first answer it lost. */
const onResend = <T extends object>(answer: T): T =>
  Object.assign(answer, { $metadata: { attempts: 2 } });
const liveRule = {
  SecurityGroupRuleId: 'sgr-0aaaaaaaaaaaaaaaa',
  GroupId: 'sg-1',
  IsEgress: false,
  IpProtocol: 'tcp',
  FromPort: 80,
  ToPort: 80,
  CidrIpv4: '10.0.0.0/8',
  Description: 'ours',
};

interface Arm {
  name: string;
  provider: () => Promise<ResourceProvider>;
  type: string;
  physicalId: string;
  properties?: Record<string, unknown>;
  recordedAttributes?: Record<string, unknown>;
  /** Another record of the stack holding the same resource. */
  holder?: ResourceState;
  removedNothing: boolean;
  /** An answer that proves nothing about what an earlier send removed. */
  mayHaveRemoved?: true;
}

const ARMS: Arm[] = [
  {
    name: 'SNS: Unsubscribe removes the subscription',
    provider: () => sns(async () => ({})),
    type: 'AWS::SNS::Subscription',
    physicalId: SUB_ARN,
    removedNothing: false,
  },
  {
    name: 'SNS: the subscription is already gone',
    provider: () =>
      sns(async () => {
        throw new NotFoundException({ message: 'Subscription does not exist', $metadata: {} });
      }),
    type: 'AWS::SNS::Subscription',
    physicalId: SUB_ARN,
    removedNothing: true,
  },
  {
    name: 'SNS: SNS cannot unsubscribe a pending subscription',
    provider: () =>
      sns(async () => {
        throw new InvalidParameterException({
          message: 'Invalid parameter: pending confirmation',
          $metadata: {},
        });
      }),
    type: 'AWS::SNS::Subscription',
    physicalId: SUB_ARN,
    removedNothing: true,
  },
  {
    name: 'SNS: the record names a pending subscription',
    provider: () => sns(async () => ({})),
    type: 'AWS::SNS::Subscription',
    physicalId: 'PendingConfirmation',
    removedNothing: true,
  },
  {
    name: 'SNS: another record holds the subscription',
    provider: () => sns(async () => ({})),
    type: 'AWS::SNS::Subscription',
    physicalId: SUB_ARN,
    holder: {
      physicalId: SUB_ARN,
      resourceType: 'AWS::SNS::Subscription',
      properties: subscription,
      attributes: {},
      dependencies: [],
    },
    removedNothing: true,
  },
  {
    name: 'Route: DeleteRoute removes the route',
    provider: () => ec2(async () => ({})),
    type: 'AWS::EC2::Route',
    physicalId: 'rtb-1|10.0.0.0/16',
    removedNothing: false,
  },
  {
    name: 'Route: the route is already gone',
    provider: () =>
      ec2(async () => {
        throw named('InvalidRoute.NotFound', 'The route does not exist');
      }),
    type: 'AWS::EC2::Route',
    physicalId: 'rtb-1|10.0.0.0/16',
    removedNothing: true,
  },
  {
    name: 'SG ingress: the revoke removes the rule',
    provider: () => ec2(async () => ({})),
    type: 'AWS::EC2::SecurityGroupIngress',
    physicalId: 'sg-1|tcp|80|80',
    properties: ingress,
    removedNothing: false,
  },
  {
    name: 'SG ingress: the revoke matches no rule',
    provider: () =>
      ec2(async () => ({ UnknownIpPermissions: [{ IpProtocol: 'tcp', FromPort: 80, ToPort: 80 }] })),
    type: 'AWS::EC2::SecurityGroupIngress',
    physicalId: 'sg-1|tcp|80|80',
    properties: ingress,
    removedNothing: true,
  },
  {
    name: 'SG ingress: the revoke answers not found',
    provider: () =>
      ec2(async () => {
        throw named('InvalidPermission.NotFound', 'The specified rule does not exist in this security group.');
      }),
    type: 'AWS::EC2::SecurityGroupIngress',
    physicalId: 'sg-1|tcp|80|80',
    properties: ingress,
    removedNothing: true,
  },
  {
    name: 'SG ingress: the recorded rule id is revoked',
    provider: () => ec2(async () => ({})),
    type: 'AWS::EC2::SecurityGroupIngress',
    physicalId: 'sg-1|tcp|80|80',
    properties: ingress,
    recordedAttributes: { Id: 'sgr-0123456789abcdef0' },
    removedNothing: false,
  },
  {
    name: 'SG ingress: the recorded rule id is gone and no live rule matches',
    provider: () =>
      ec2(async (command) => {
        if (command.constructor.name === 'DescribeSecurityGroupRulesCommand') {
          return { SecurityGroupRules: [] };
        }
        throw named('InvalidSecurityGroupRuleId.NotFound', 'The security group rule ID does not exist');
      }),
    type: 'AWS::EC2::SecurityGroupIngress',
    physicalId: 'sg-1|tcp|80|80',
    properties: ingress,
    recordedAttributes: { Id: 'sgr-0123456789abcdef0' },
    removedNothing: true,
  },
  {
    name: 'SG ingress: the recorded rule id is gone and the matching live rule carries another description',
    provider: () =>
      ec2(async (command) => {
        if (command.constructor.name === 'DescribeSecurityGroupRulesCommand') {
          return {
            SecurityGroupRules: [
              {
                SecurityGroupRuleId: 'sgr-0fedcba9876543210',
                GroupId: 'sg-1',
                IsEgress: false,
                IpProtocol: 'tcp',
                FromPort: 80,
                ToPort: 80,
                CidrIpv4: '10.0.0.0/8',
                Description: 'someone else',
              },
            ],
          };
        }
        throw named('InvalidSecurityGroupRuleId.NotFound', 'The security group rule ID does not exist');
      }),
    type: 'AWS::EC2::SecurityGroupIngress',
    physicalId: 'sg-1|tcp|80|80',
    properties: { ...ingress, Description: 'ours' },
    recordedAttributes: { Id: 'sgr-0123456789abcdef0' },
    removedNothing: true,
  },
  {
    name: 'SG ingress: the recorded rule id is stale and another record holds the live rule',
    provider: () =>
      ec2(async (command) => {
        if (command.constructor.name === 'DescribeSecurityGroupRulesCommand') {
          return {
            SecurityGroupRules: [
              {
                SecurityGroupRuleId: 'sgr-0aaaaaaaaaaaaaaaa',
                GroupId: 'sg-1',
                IsEgress: false,
                IpProtocol: 'tcp',
                FromPort: 80,
                ToPort: 80,
                CidrIpv4: '10.0.0.0/8',
                Description: 'ours',
              },
            ],
          };
        }
        throw named('InvalidSecurityGroupRuleId.NotFound', 'The security group rule ID does not exist');
      }),
    type: 'AWS::EC2::SecurityGroupIngress',
    physicalId: 'sg-1|tcp|80|80',
    properties: { ...ingress, Description: 'ours' },
    recordedAttributes: { Id: 'sgr-0123456789abcdef0' },
    holder: {
      physicalId: 'sg-1|tcp|443|443',
      resourceType: 'AWS::EC2::SecurityGroupIngress',
      properties: { ...ingress, FromPort: 443, ToPort: 443 },
      attributes: { Id: 'sgr-0aaaaaaaaaaaaaaaa' },
      dependencies: [],
    },
    removedNothing: true,
  },
  {
    name: 'SG ingress: another record holds the rule',
    provider: () => ec2(async () => ({})),
    type: 'AWS::EC2::SecurityGroupIngress',
    physicalId: 'sg-1|tcp|80|80',
    properties: ingress,
    holder: {
      physicalId: 'sg-1|tcp|80|80',
      resourceType: 'AWS::EC2::SecurityGroupIngress',
      properties: ingress,
      attributes: {},
      dependencies: [],
    },
    removedNothing: true,
  },
  {
    name: 'SG ingress: the rule matching its record vanished before the revoke',
    provider: () =>
      ec2(async (command) => {
        if (command.constructor.name === 'DescribeSecurityGroupRulesCommand') {
          return { SecurityGroupRules: [liveRule] };
        }
        throw named('InvalidSecurityGroupRuleId.NotFound', 'The security group rule ID does not exist');
      }),
    type: 'AWS::EC2::SecurityGroupIngress',
    physicalId: 'sg-1|tcp|80|80',
    properties: { ...ingress, Description: 'ours' },
    recordedAttributes: { Id: 'sgr-0123456789abcdef0' },
    removedNothing: true,
  },
  {
    name: 'SNS: not found on a resend, after the first Unsubscribe may have removed it',
    provider: () =>
      sns(async () => {
        throw onResend(new NotFoundException({ message: 'Subscription does not exist', $metadata: {} }));
      }),
    type: 'AWS::SNS::Subscription',
    physicalId: SUB_ARN,
    removedNothing: false,
    mayHaveRemoved: true,
  },
  {
    name: 'Route: not found on a resend, after the first DeleteRoute may have removed it',
    provider: () =>
      ec2(async () => {
        throw onResend(named('InvalidRoute.NotFound', 'The route does not exist'));
      }),
    type: 'AWS::EC2::Route',
    physicalId: 'rtb-1|10.0.0.0/16',
    removedNothing: false,
    mayHaveRemoved: true,
  },
  {
    name: 'SG ingress: no match on a resend, after the first revoke may have removed it',
    provider: () =>
      ec2(async () =>
        onResend({ UnknownIpPermissions: [{ IpProtocol: 'tcp', FromPort: 80, ToPort: 80 }] })
      ),
    type: 'AWS::EC2::SecurityGroupIngress',
    physicalId: 'sg-1|tcp|80|80',
    properties: ingress,
    removedNothing: true,
    mayHaveRemoved: true,
  },
  {
    name: 'SG ingress: the recorded rule id not found on a resend, then no live rule matches',
    provider: () =>
      ec2(async (command) => {
        if (command.constructor.name === 'DescribeSecurityGroupRulesCommand') {
          return { SecurityGroupRules: [] };
        }
        throw onResend(
          named('InvalidSecurityGroupRuleId.NotFound', 'The security group rule ID does not exist')
        );
      }),
    type: 'AWS::EC2::SecurityGroupIngress',
    physicalId: 'sg-1|tcp|80|80',
    properties: ingress,
    recordedAttributes: { Id: 'sgr-0123456789abcdef0' },
    removedNothing: true,
    mayHaveRemoved: true,
  },
  {
    name: 'SG ingress: the recorded rule id not found on a resend, then the fallback cannot list',
    provider: () =>
      ec2(async (command) => {
        if (command.constructor.name === 'DescribeSecurityGroupRulesCommand') {
          throw named('RequestLimitExceeded', 'Request limit exceeded.');
        }
        throw onResend(
          named('InvalidSecurityGroupRuleId.NotFound', 'The security group rule ID does not exist')
        );
      }),
    type: 'AWS::EC2::SecurityGroupIngress',
    physicalId: 'sg-1|tcp|80|80',
    properties: ingress,
    recordedAttributes: { Id: 'sgr-0123456789abcdef0' },
    removedNothing: false,
    mayHaveRemoved: true,
  },
];

describe("a delete-first provider's delete says when it removed nothing (#9437)", () => {
  it('covers each delete-first provider, both answers', () => {
    const types = new Set(ARMS.map((a) => a.type));
    expect(types.size).toBe(3);
    for (const type of types) {
      const answers = new Set(ARMS.filter((a) => a.type === type).map((a) => a.removedNothing));
      expect(answers.size).toBe(2);
    }
  });

  it.each(ARMS)('$name', async (arm) => {
    const provider = await arm.provider();
    const events: OldDeleteEvent[] = [];
    const send = () =>
      deleteOldFirst({ onOldDelete: (event) => events.push(event) }, (reporting) =>
        provider.delete('Res', arm.physicalId, arm.type, arm.properties, {
          ...reporting,
          ...(arm.recordedAttributes && { recordedAttributes: arm.recordedAttributes }),
        })
      );
    await (arm.holder === undefined
      ? send()
      : withStackRecords(
          { live: () => [['Twin', arm.holder!]], survivors: () => [['Twin', arm.holder!]] },
          send
        ));
    expect(events.map((e) => e.step)).toEqual(['sending', 'returned']);
    const returned = events[1] as Extract<OldDeleteEvent, { step: 'returned' }>;
    expect(returned.removedNothing === true).toBe(arm.removedNothing);
    expect(returned.mayHaveRemoved === true).toBe(arm.mayHaveRemoved === true);
  });
});

describe('SNS: a subscription its plan read gone stays gone, whatever the Unsubscribe answers (#9437)', () => {
  it.each([
    ['a first answer', 1],
    ['a resend', 2],
  ] as const)('Unsubscribe not found on %s, then the create fails', async (_name, attempts) => {
    const provider = await sns(async (command) => {
      const name = command.constructor.name;
      if (name === 'GetSubscriptionAttributesCommand' || name === 'UnsubscribeCommand') {
        throw Object.assign(
          new NotFoundException({ message: 'Subscription does not exist', $metadata: {} }),
          { $metadata: { attempts: name === 'UnsubscribeCommand' ? attempts : 1 } }
        );
      }
      throw new InvalidParameterException({ message: 'Invalid parameter: Endpoint', $metadata: {} });
    });
    const events: OldDeleteEvent[] = [];
    await expect(
      provider.update(
        'Res',
        SUB_ARN,
        'AWS::SNS::Subscription',
        { ...subscription, Endpoint: `${subscription.Endpoint}-other` },
        subscription,
        {
          beforeReplace: async () => undefined,
          onOldDelete: (event) => events.push(event),
        }
      )
    ).rejects.toThrow();
    expect(events).toEqual([
      { step: 'sending' },
      { step: 'returned', result: undefined, removedNothing: true },
    ]);
  });
});
