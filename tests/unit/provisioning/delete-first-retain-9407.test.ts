/**
 * go-to-k/cdkd#9407: the delete-first providers under `UpdateReplacePolicy: Retain`
 * (`retainOldOnReplace`), per provider shape the class test does not reach.
 */
import { Route53Client } from '@aws-sdk/client-route-53';
import { describe, it, expect, vi } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NotFoundException } from '@aws-sdk/client-sns';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';
import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import type { UpdateContext } from '../../../src/types/resource.js';
import { createdBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';

const wait = vi.hoisted(() => ({ fails: undefined as Error | undefined }));
vi.mock('../../../src/provisioning/providers/route53/change-wait.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/providers/route53/change-wait.js')>()),
  waitForRoute53ChangeInsync: vi.fn(async () => {
    if (wait.fails !== undefined) throw wait.fails;
  }),
}));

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

/** `live`: every name is live, none, or only the names listed. */
function route53(live: boolean | readonly string[]) {
  const provider = new Route53Provider();
  const batches: string[][] = [];
  const send = vi.fn(async (command: { constructor: { name: string }; input: unknown }) => {
    if (command.constructor.name === 'ListResourceRecordSetsCommand') {
      const input = command.input as { StartRecordName: string; StartRecordType: string };
      return {
        ResourceRecordSets: (
          Array.isArray(live)
            ? live.includes(input.StartRecordName.replace(/\.$/, ''))
            : live
        )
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
  // A rename sends through a client of its own, without 5xx replays.
  vi.spyOn(Route53Client.prototype, 'send').mockImplementation(send as never);
  return { provider, batches };
}

const retain = (order: string[] = []): UpdateContext => ({
  retainOldOnReplace: true,
  beforeReplace: async (o, change) => {
    order.push(change?.cfnUpdatesInPlace === true ? `${o} in-place` : o);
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
    expect(batches).toEqual([['CREATE b.example.com']]);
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

  it('a rename whose wait fails after the CREATE marks the new record created', async () => {
    const { provider } = route53(true);
    wait.fails = new Error('interrupted');
    try {
      const error = await provider
        .update(
          'Rec',
          'Z1|a.example.com|A',
          'AWS::Route53::RecordSet',
          record('b.example.com'),
          record('a.example.com'),
          retain()
        )
        .then(() => undefined, (e: unknown) => e);
      expect(createdBeforeFailure(error, 'Rec', 'AWS::Route53::RecordSet')).toBe(
        'Z1|b.example.com|A'
      );
    } finally {
      wait.fails = undefined;
    }
  });

  it("a rollback revert finding the record's own name live, kept by Retain, sends nothing", async () => {
    const { provider, batches } = route53(true);
    const warn = vi.spyOn(provider.logger, 'warn').mockImplementation(() => undefined);
    const result = await provider.update(
      'Rec',
      'Z1|a.example.com|A',
      'AWS::Route53::RecordSet',
      record('a.example.com'),
      record('b.example.com'),
      { ...retain(), replayingState: true }
    );
    expect(batches).toEqual([]);
    expect(warn.mock.calls.map(([line]) => String(line)).join('\n')).toContain(
      'b.example.com is left as it is, tracked by no record'
    );
    expect(result).toMatchObject({
      physicalId: 'Z1|a.example.com|A',
      wasReplaced: false,
      sentNothing: true,
    });
  });

  it("a rollback revert whose own name is not live re-creates it", async () => {
    const { provider, batches } = route53(['b.example.com']);
    const result = await provider.update(
      'Rec',
      'Z1|a.example.com|A',
      'AWS::Route53::RecordSet',
      record('a.example.com'),
      record('b.example.com'),
      { ...retain(), replayingState: true }
    );
    expect(batches).toEqual([['CREATE a.example.com']]);
    expect(result.sentNothing).toBeUndefined();
  });

  it('a rollback revert whose own name is live sends nothing though the renamed one is gone', async () => {
    const { provider, batches } = route53(['a.example.com']);
    const warn = vi.spyOn(provider.logger, 'warn').mockImplementation(() => undefined);
    const result = await provider.update(
      'Rec',
      'Z1|a.example.com|A',
      'AWS::Route53::RecordSet',
      record('a.example.com'),
      record('b.example.com'),
      { ...retain(), replayingState: true }
    );
    expect(batches).toEqual([]);
    expect(result.sentNothing).toBe(true);
    const warned = warn.mock.calls.map(([line]) => String(line)).join('\n');
    expect(warned).toContain('kept by UpdateReplacePolicy: Retain, so the rollback sent no change');
    expect(warned).not.toContain('is left as it is');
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
  it('a description change CloudFormation updates in place revokes and authorizes as without Retain', async () => {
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
    expect(order).toEqual(['delete-first in-place', 'delete', 'create']);
    expect(result).toMatchObject({ physicalId: 'sgr-new', wasReplaced: true });
    expect(result.nothingRetained).toBeUndefined();
    expect(result.oldRetained).toBeUndefined();
  });
});

describe('EC2 route under Retain (#9407)', () => {
  async function route(read: () => Promise<unknown>) {
    const { EC2Provider } = await import('../../../src/provisioning/providers/ec2-provider.js');
    const provider = new EC2Provider();
    provider.ec2Client = { send: vi.fn(read) } as never;
    const methods = provider as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const order: string[] = [];
    vi.spyOn(methods, 'createRoute').mockImplementation(async () => {
      order.push('create');
      return { physicalId: 'rtb-1|10.1.0.0/16' };
    });
    vi.spyOn(methods, 'deleteRoute').mockImplementation(async () => {
      order.push('delete');
    });
    const result = await provider.update(
      'Route',
      'rtb-1|10.0.0.0/16',
      'AWS::EC2::Route',
      { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.1.0.0/16', GatewayId: 'igw-1' },
      { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'igw-1' },
      retain(order)
    );
    return { order, result };
  }

  it('keeps a live old route', async () => {
    const { order, result } = await route(async () => ({
      RouteTables: [{ Routes: [{ DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'igw-1' }] }],
    }));
    expect(order).toEqual(['create-first', 'create']);
    expect(result.nothingRetained).toBeUndefined();
  });

  it('reports nothing retained when the old route reads gone', async () => {
    const { order, result } = await route(async () => ({ RouteTables: [{ Routes: [] }] }));
    expect(order).toEqual(['create-first', 'create']);
    expect(result.nothingRetained).toBe(true);
  });

  it('keeps reporting the old route retained when the read fails', async () => {
    const { result } = await route(async () =>
      Promise.reject(Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }))
    );
    expect(result.nothingRetained).toBeUndefined();
  });
});

describe('security group ingress under Retain, without a write to AWS (#9407)', () => {
  const rule = { GroupId: 'sg-1', IpProtocol: 'tcp', CidrIp: '10.0.0.0/8', FromPort: 80, ToPort: 80 };
  async function ec2(order: string[]) {
    const { EC2Provider } = await import('../../../src/provisioning/providers/ec2-provider.js');
    const provider = new EC2Provider();
    const methods = provider as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    vi.spyOn(methods, 'createSecurityGroupIngress').mockImplementation(async () => {
      order.push('create');
      return { physicalId: 'sg-1|tcp|443|443', attributes: { Id: 'sgr-new' } };
    });
    vi.spyOn(methods, 'deleteSecurityGroupIngress').mockImplementation(async () => {
      order.push('delete');
      return undefined;
    });
    return provider;
  }

  it('authorizes the new rule and reports nothing retained when another record holds the old one', async () => {
    const { withStackRecords } = await import('../../../src/deployment/stack-records-scope.js');
    const order: string[] = [];
    const provider = await ec2(order);
    const holder = {
      physicalId: 'sg-1|tcp|80|80',
      resourceType: 'AWS::EC2::SecurityGroupIngress',
      properties: rule,
      attributes: { Id: 'sgr-old' },
      dependencies: [],
    };
    const view = {
      live: () => Object.entries({ Holder: holder }),
      survivors: () => Object.entries({ Holder: holder }),
    };
    const result = await withStackRecords(view as never, () =>
      provider.update(
        'Rule',
        'sg-1|tcp|80|80',
        'AWS::EC2::SecurityGroupIngress',
        { ...rule, FromPort: 443, ToPort: 443 },
        rule,
        { ...retain(order), recordedAttributes: { Id: 'sgr-old' } }
      )
    );
    expect(order).toEqual(['create-first', 'create']);
    expect(result).toMatchObject({ wasReplaced: true, nothingRetained: true });
    expect(result.oldRetained).toBeUndefined();
  });

  it('refuses when the desired rule is unreadable, so cdkd cannot tell it differs', async () => {
    const order: string[] = [];
    const provider = await ec2(order);
    await expect(
      provider.update(
        'Rule',
        'sg-1|tcp|80|80',
        'AWS::EC2::SecurityGroupIngress',
        { ...rule, CidrIp: '***' },
        rule,
        retain(order)
      )
    ).rejects.toThrow(/UpdateReplacePolicy: Retain keeps the old rule.*Nothing was changed/s);
    expect(order).toEqual([]);
  });

  it('refuses when the recorded rule is unreadable, so cdkd cannot tell the new one differs', async () => {
    const order: string[] = [];
    const provider = await ec2(order);
    await expect(
      provider.update(
        'Rule',
        'sg-1|tcp|80|80',
        'AWS::EC2::SecurityGroupIngress',
        rule,
        { ...rule, CidrIp: '***' },
        retain(order)
      )
    ).rejects.toThrow(/UpdateReplacePolicy: Retain keeps the old rule.*Nothing was changed/s);
    expect(order).toEqual([]);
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

  const OTHER = 'arn:aws:sqs:us-east-1:123456789012:other';
  /** The template moved the endpoint: CloudFormation replaces the subscription. */
  const moved = { ...subscription, Endpoint: OTHER };

  it('a removed SubscriptionRoleArn, which CloudFormation updates, unsubscribes and subscribes as without Retain', async () => {
    const { provider, sent } = sns({
      ...subscription,
      PendingConfirmation: 'false',
      SubscriptionRoleArn: 'arn:aws:iam::123456789012:role/r',
    });
    const order: string[] = [];
    const result = await provider.update(
      'Sub',
      `${TOPIC}:old`,
      'AWS::SNS::Subscription',
      subscription,
      { ...subscription, SubscriptionRoleArn: 'arn:aws:iam::123456789012:role/r' },
      retain(order)
    );
    expect(order).toEqual(['delete-first in-place']);
    expect(sent.indexOf('UnsubscribeCommand')).toBeGreaterThan(-1);
    expect(sent.indexOf('SubscribeCommand')).toBeGreaterThan(sent.indexOf('UnsubscribeCommand'));
    expect(result).toMatchObject({ wasReplaced: true, oldDeletedBeforeCreate: true });
    expect(result.nothingRetained).toBeUndefined();
  });

  it('refuses a moved endpoint whose live subscription is already the new one, before it sends anything', async () => {
    const { provider, sent } = sns({
      ...moved,
      PendingConfirmation: 'false',
      SubscriptionRoleArn: 'arn:aws:iam::123456789012:role/r',
    });
    const order: string[] = [];
    await expect(
      provider.update('Sub', `${TOPIC}:old`, 'AWS::SNS::Subscription', moved, subscription, retain(order))
    ).rejects.toThrow(
      /UpdateReplacePolicy: Retain keeps the old subscription.*Nothing was changed\. Remove UpdateReplacePolicy: Retain/s
    );
    expect(order).toEqual([]);
    expect(sent).toEqual(['GetSubscriptionAttributesCommand']);
  });

  it('refuses when AWS returns no attributes for the subscription, sending nothing', async () => {
    const provider = new SNSSubscriptionProvider();
    const sent: string[] = [];
    (provider as unknown as { snsClient: unknown }).snsClient = {
      send: vi.fn(async (command: { constructor: { name: string } }) => {
        sent.push(command.constructor.name);
        return {};
      }),
    };
    const order: string[] = [];
    await expect(
      provider.update('Sub', `${TOPIC}:old`, 'AWS::SNS::Subscription', moved, subscription, retain(order))
    ).rejects.toThrow(/AWS returned no attributes for it.*UpdateReplacePolicy: Retain/s);
    expect(order).toEqual([]);
    expect(sent).toEqual(['GetSubscriptionAttributesCommand']);
  });

  it('subscribes the moved endpoint beside the live old subscription and keeps it', async () => {
    const { provider, sent } = sns({ ...subscription, PendingConfirmation: 'false' });
    const order: string[] = [];
    const result = await provider.update(
      'Sub',
      `${TOPIC}:old`,
      'AWS::SNS::Subscription',
      moved,
      subscription,
      retain(order)
    );
    expect(order).toEqual(['create-first']);
    expect(sent).not.toContain('UnsubscribeCommand');
    expect(result).toMatchObject({ physicalId: `${TOPIC}:copy`, wasReplaced: true });
    expect(result.nothingRetained).toBeUndefined();
    expect(result.oldDeletedBeforeCreate).toBeUndefined();
    expect(result.oldRetained).toBe(true);
  });

  it('subscribes over the PendingConfirmation placeholder with nothing retained', async () => {
    const { provider, sent } = sns('gone');
    const result = await provider.update(
      'Sub',
      'PendingConfirmation',
      'AWS::SNS::Subscription',
      moved,
      subscription,
      retain()
    );
    expect(sent).toEqual(['SubscribeCommand']);
    expect(result).toMatchObject({ physicalId: `${TOPIC}:copy`, nothingRetained: true });
  });

  it('re-subscribes a subscription AWS no longer has, with nothing retained', async () => {
    const { provider, sent } = sns('gone');
    const result = await provider.update(
      'Sub',
      `${TOPIC}:old`,
      'AWS::SNS::Subscription',
      moved,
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

describe('Retain applies only to what CloudFormation replaces (#9407)', () => {
  const schemaCreateOnly = (file: string): string[] =>
    (
      JSON.parse(
        readFileSync(join(import.meta.dirname, '../../fixtures/cfn-schemas', file), 'utf8')
      ) as { createOnlyProperties: string[] }
    ).createOnlyProperties.map((path) => path.replace(/^\/properties\//, ''));

  it.each([
    ['AWS-EC2-Route.json', 'route'],
    ['AWS-EC2-SecurityGroupIngress.json', 'ingress'],
    ['AWS-SNS-Subscription.json', 'subscription'],
  ] as const)('%s: the keys gating Retain are its create-only properties', async (file, which) => {
    const keys =
      which === 'route'
        ? (await import('../../../src/provisioning/providers/ec2/route.js')).ROUTE_CREATE_ONLY_KEYS
        : which === 'ingress'
          ? (await import('../../../src/provisioning/providers/ec2/sg-ingress-update.js'))
              .SG_INGRESS_CREATE_ONLY_KEYS
          : (await import('../../../src/provisioning/providers/sns-subscription-provider.js'))
              .CREATE_ONLY_FIELDS;
    expect([...keys].sort()).toEqual(schemaCreateOnly(file).sort());
  });
});
