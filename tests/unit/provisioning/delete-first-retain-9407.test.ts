/**
 * go-to-k/cdkd#9407: the delete-first providers under `UpdateReplacePolicy: Retain`
 * (`retainOldOnReplace`), per provider shape the class test does not reach.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { NotFoundException } from '@aws-sdk/client-sns';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';
import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import type { UpdateContext } from '../../../src/types/resource.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const record = (name: string, type = 'A') => ({
  HostedZoneId: 'Z1',
  Name: name,
  Type: type,
  TTL: '60',
  ResourceRecords: ['192.0.2.1'],
});

function route53(live: boolean) {
  const provider = new Route53Provider();
  const batches: string[][] = [];
  const send = vi.fn(async (command: { constructor: { name: string }; input: unknown }) => {
    if (command.constructor.name === 'ListResourceRecordSetsCommand') {
      const input = command.input as { StartRecordName: string; StartRecordType: string };
      return {
        ResourceRecordSets: live
          ? [
              {
                Name: input.StartRecordName.endsWith('.')
                  ? input.StartRecordName
                  : `${input.StartRecordName}.`,
                Type: input.StartRecordType,
                TTL: 60,
                ResourceRecords: [{ Value: '192.0.2.1' }],
              },
            ]
          : [],
      };
    }
    const input = command.input as {
      ChangeBatch: { Changes: { Action: string; ResourceRecordSet: { Name: string } }[] };
    };
    batches.push(input.ChangeBatch.Changes.map((c) => `${c.Action} ${c.ResourceRecordSet.Name}`));
    return { ChangeInfo: { Id: '/change/C1' } };
  });
  vi.spyOn(provider, 'getClient').mockReturnValue({ send } as never);
  return { provider, batches };
}

const retain = (order: string[] = []): UpdateContext => ({
  retainOldOnReplace: true,
  beforeReplace: async (o) => {
    order.push(o);
  },
});

describe('Route 53 record set under Retain (#9407)', () => {
  it('a rename creates the new record and sends no DELETE of the old one', async () => {
    const { provider, batches } = route53(true);
    const order: string[] = [];
    const result = await provider.update(
      'Rec',
      'Z1|a.example.com|A',
      'AWS::Route53::RecordSet',
      record('b.example.com'),
      record('a.example.com'),
      retain(order)
    );
    expect(order).toEqual(['create-first']);
    expect(batches).toEqual([['CREATE b.example.com']]);
    expect(result).toMatchObject({ physicalId: 'Z1|b.example.com|A', wasReplaced: true });
    expect(result.nothingRetained).toBeUndefined();
  });

  it('a rename whose old record is not live reports nothing retained', async () => {
    const { provider, batches } = route53(false);
    const result = await provider.update(
      'Rec',
      'Z1|a.example.com|A',
      'AWS::Route53::RecordSet',
      record('b.example.com'),
      record('a.example.com'),
      retain()
    );
    expect(batches).toEqual([['UPSERT b.example.com']]);
    expect(result.nothingRetained).toBe(true);
  });

  it('a Type change is an update to CloudFormation: Retain keeps nothing, the batch swaps it', async () => {
    const { provider, batches } = route53(true);
    const order: string[] = [];
    await provider.update(
      'Rec',
      'Z1|a.example.com|A',
      'AWS::Route53::RecordSet',
      { ...record('a.example.com', 'TXT'), ResourceRecords: ['"x"'] },
      record('a.example.com'),
      retain(order)
    );
    expect(order).toEqual([]);
    expect(batches).toEqual([['DELETE a.example.com.', 'CREATE a.example.com']]);
  });

  it('without Retain a rename still swaps the records in one batch', async () => {
    const { provider, batches } = route53(true);
    await provider.update(
      'Rec',
      'Z1|a.example.com|A',
      'AWS::Route53::RecordSet',
      record('b.example.com'),
      record('a.example.com'),
      {}
    );
    expect(batches).toEqual([['DELETE a.example.com.', 'CREATE b.example.com']]);
  });
});

describe('security group ingress under Retain (#9407)', () => {
  it('re-authorizes a rule AWS no longer has, sending no revoke, with nothing retained', async () => {
    const { EC2Provider } = await import('../../../src/provisioning/providers/ec2-provider.js');
    const provider = new EC2Provider();
    const gone = Object.assign(new Error('The specified rule does not exist'), {
      name: 'InvalidPermission.NotFound',
    });
    provider.ec2Client = { send: vi.fn(async () => Promise.reject(gone)) } as never;
    const methods = provider as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const order: string[] = [];
    vi.spyOn(methods, 'createSecurityGroupIngress').mockImplementation(async () => {
      order.push('create');
      return { physicalId: 'sgr-new', attributes: { Id: 'sgr-new' } };
    });
    vi.spyOn(methods, 'deleteSecurityGroupIngress').mockImplementation(async () => {
      order.push('delete');
      return undefined;
    });
    const rule = { GroupId: 'sg-1', IpProtocol: 'tcp', CidrIp: '10.0.0.0/8', FromPort: 80, ToPort: 80 };
    const result = await provider.update(
      'Rule',
      'sgr-old',
      'AWS::EC2::SecurityGroupIngress',
      { ...rule, Description: 'new' },
      { ...rule, Description: 'old' },
      retain(order)
    );
    expect(order).toEqual(['create-first', 'create']);
    expect(result).toMatchObject({ physicalId: 'sgr-new', wasReplaced: true, nothingRetained: true });
  });
});

describe('SNS subscription under Retain (#9407)', () => {
  const TOPIC = 'arn:aws:sns:us-east-1:123456789012:t';
  const subscription = {
    TopicArn: TOPIC,
    Protocol: 'sqs',
    Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q',
  };

  function sns(live: Record<string, string> | 'gone') {
    const provider = new SNSSubscriptionProvider();
    const sent: string[] = [];
    (provider as unknown as { snsClient: unknown }).snsClient = {
      send: vi.fn(async (command: { constructor: { name: string } }) => {
        sent.push(command.constructor.name);
        if (command.constructor.name === 'SubscribeCommand') {
          return { SubscriptionArn: `${TOPIC}:copy` };
        }
        if (live === 'gone') {
          throw new NotFoundException({ message: 'Subscription does not exist', $metadata: {} });
        }
        return { Attributes: live };
      }),
    };
    return { provider, sent };
  }

  it('refuses a same-endpoint replacement before it sends anything, naming the cause and the next step', async () => {
    const { provider, sent } = sns({
      ...subscription,
      PendingConfirmation: 'false',
      SubscriptionRoleArn: 'arn:aws:iam::123456789012:role/r',
    });
    const order: string[] = [];
    await expect(
      provider.update(
        'Sub',
        `${TOPIC}:old`,
        'AWS::SNS::Subscription',
        subscription,
        { ...subscription, SubscriptionRoleArn: 'arn:aws:iam::123456789012:role/r' },
        retain(order)
      )
    ).rejects.toThrow(
      /UpdateReplacePolicy: Retain keeps the old subscription.*Nothing was changed\. Remove UpdateReplacePolicy: Retain/s
    );
    expect(order).toEqual([]);
    expect(sent).toEqual(['GetSubscriptionAttributesCommand']);
  });

  it('re-subscribes a subscription AWS no longer has, with nothing retained', async () => {
    const { provider, sent } = sns('gone');
    const result = await provider.update(
      'Sub',
      `${TOPIC}:old`,
      'AWS::SNS::Subscription',
      subscription,
      subscription,
      retain()
    );
    expect(sent).not.toContain('UnsubscribeCommand');
    expect(result).toMatchObject({
      physicalId: `${TOPIC}:copy`,
      wasReplaced: true,
      nothingRetained: true,
      oldDeletedBeforeCreate: true,
    });
  });
});
