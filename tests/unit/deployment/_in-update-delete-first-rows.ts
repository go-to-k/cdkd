/**
 * Every provider source whose own `update()` replaces the resource delete-first (it asks
 * `beforeReplace('delete-first')`), with cases driving that path. Each case says what the
 * provider does under `UpdateReplacePolicy: Retain`. Where CloudFormation replaces (a create-only
 * key changed): `keeps` (creates the copy and sends no delete) or `refuses` (the copy cannot sit
 * beside the kept resource; nothing is sent). Where CloudFormation updates in place: `cfn-update`
 * (deletes first as without Retain, saying so to the hook). A new delete-first provider fails the
 * class test until it has a row. `oldDelete` says how the old resource's delete is sent: `apart`
 * from the create, through `deleteOldFirst`, or `with-create` in one atomic AWS call.
 */
import { NotFoundException } from '@aws-sdk/client-sns';
import { vi } from 'vite-plus/test';
import { join } from 'node:path';
import type { ResourceProvider } from '../../../src/types/resource.js';

export interface DeleteFirstCase {
  name: string;
  underRetain: 'keeps' | 'refuses' | 'cfn-update';
  type: string;
  physicalId: string;
  desired: Record<string, unknown>;
  previous: Record<string, unknown>;
  oldDelete: 'apart' | 'with-create';
  /** The provider's own read finds the old resource gone before its delete. */
  oldAlreadyGone?: true;
  /**
   * A provider with its AWS writes faked: each pushes `create` or `delete` onto `order`. `fails`
   * makes that write fail after pushing.
   */
  provider(order: string[], fails?: DeleteFirstFault): Promise<ResourceProvider>;
}

/**
 * The write that fails: the create, the delete (it throws), the delete returns a skip, or the old
 * resource is already gone (the delete removes nothing) and the create fails.
 */
export type DeleteFirstFault = 'create' | 'delete' | 'skip' | 'absent';

export class FakeAwsRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidParameterValue';
  }
}

type Methods = Record<string, (...args: unknown[]) => Promise<unknown>>;

function spyWrites(
  provider: object,
  order: string[],
  create: string,
  del: string,
  made: Record<string, unknown> = { physicalId: 'copy-id', attributes: {} },
  fails?: DeleteFirstFault
): void {
  const methods = provider as Methods;
  vi.spyOn(methods, create).mockImplementation(async () => {
    order.push('create');
    if (fails === 'create' || fails === 'absent') {
      throw new FakeAwsRefusal('the create was refused');
    }
    return made;
  });
  vi.spyOn(methods, del).mockImplementation(async (...args: unknown[]) => {
    order.push('delete');
    if (fails === 'absent') {
      const context = args.find(
        (arg): arg is { onNothingRemoved?: () => void } =>
          typeof arg === 'object' && arg !== null && 'onNothingRemoved' in arg
      );
      context?.onNothingRemoved?.();
    }
    if (fails === 'delete') throw new FakeAwsRefusal('the delete was refused');
    if (fails === 'skip') return { outcome: 'skipped', reason: 'no address' };
    return undefined;
  });
}

async function route53(order: string[], fails?: DeleteFirstFault): Promise<ResourceProvider> {
  const { Route53Provider } = await import('../../../src/provisioning/providers/route53-provider.js');
  const provider = new Route53Provider();
  const send = vi.fn(async (command: { constructor: { name: string }; input: unknown }) => {
    const name = command.constructor.name;
    if (name === 'ListResourceRecordSetsCommand') {
      return {
        ResourceRecordSets: [
          { Name: 'a.example.com.', Type: 'A', TTL: 60, ResourceRecords: [{ Value: '192.0.2.1' }] },
        ],
      };
    }
    if (name === 'ChangeResourceRecordSetsCommand') {
      const input = command.input as { ChangeBatch: { Changes: { Action: string }[] } };
      for (const change of input.ChangeBatch.Changes) {
        order.push(change.Action === 'DELETE' ? 'delete' : 'create');
      }
      if (fails !== undefined) throw new FakeAwsRefusal('the change batch was refused');
      return { ChangeInfo: { Id: '/change/C1' } };
    }
    throw new Error(`unexpected Route 53 call ${name}`);
  });
  vi.spyOn(provider, 'getClient').mockReturnValue({ send } as never);
  // A rename sends through a client of its own, without 5xx replays.
  const { Route53Client } = await import('@aws-sdk/client-route-53');
  vi.spyOn(Route53Client.prototype, 'send').mockImplementation(send as never);
  return provider;
}

async function sns(
  order: string[],
  live: Record<string, string> | 'gone',
  fails?: DeleteFirstFault
): Promise<ResourceProvider> {
  const { SNSSubscriptionProvider } = await import(
    '../../../src/provisioning/providers/sns-subscription-provider.js'
  );
  const provider = new SNSSubscriptionProvider();
  (provider as unknown as { snsClient: unknown }).snsClient = {
    send: vi.fn(async () => {
      if (live === 'gone') {
        throw new NotFoundException({ message: 'Subscription does not exist', $metadata: {} });
      }
      return { Attributes: live };
    }),
  };
  spyWrites(
    provider,
    order,
    'create',
    'delete',
    { physicalId: 'arn:aws:sns:us-east-1:123456789012:t:copy', attributes: {} },
    fails
  );
  return provider;
}

async function ec2(
  order: string[],
  create: string,
  del: string,
  made?: Record<string, unknown>,
  fails?: DeleteFirstFault
): Promise<ResourceProvider> {
  const { EC2Provider } = await import('../../../src/provisioning/providers/ec2-provider.js');
  const provider = new EC2Provider();
  (provider as unknown as { ec2Client: unknown }).ec2Client = {
    send: vi.fn(async () => ({ RouteTables: [{ Routes: [] }] })),
  };
  spyWrites(provider, order, create, del, made, fails);
  return provider;
}

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:t';
const QUEUE = 'arn:aws:sqs:us-east-1:123456789012:q';
const subscription = { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: QUEUE };
const liveSubscription = { ...subscription, PendingConfirmation: 'false' };
const ingress = { GroupId: 'sg-1', IpProtocol: 'tcp', CidrIp: '10.0.0.0/8' };

export const DELETE_FIRST_ROWS: Record<string, readonly DeleteFirstCase[]> = {
  [join('route53', 'record-set.ts')]: [
    {
      name: 'a renamed record',
      underRetain: 'keeps',
      type: 'AWS::Route53::RecordSet',
      physicalId: 'Z1|a.example.com|A',
      desired: { HostedZoneId: 'Z1', Name: 'b.example.com', Type: 'A', TTL: '60', ResourceRecords: ['192.0.2.1'] },
      previous: { HostedZoneId: 'Z1', Name: 'a.example.com', Type: 'A', TTL: '60', ResourceRecords: ['192.0.2.1'] },
      oldDelete: 'with-create',
      provider: route53,
    },
  ],
  'sns-subscription-provider.ts': [
    {
      name: 'a removed SubscriptionRoleArn, which CloudFormation updates',
      underRetain: 'cfn-update',
      type: 'AWS::SNS::Subscription',
      physicalId: `${TOPIC}:old`,
      desired: subscription,
      previous: { ...subscription, SubscriptionRoleArn: 'arn:aws:iam::123456789012:role/r' },
      oldDelete: 'apart',
      provider: (order, fails) =>
        sns(
          order,
          { ...liveSubscription, SubscriptionRoleArn: 'arn:aws:iam::123456789012:role/r' },
          fails
        ),
    },
    {
      name: 'a moved endpoint, the old one live',
      underRetain: 'keeps',
      type: 'AWS::SNS::Subscription',
      physicalId: `${TOPIC}:old`,
      desired: { ...subscription, Endpoint: `${QUEUE}-other` },
      previous: subscription,
      oldDelete: 'apart',
      provider: (order, fails) => sns(order, liveSubscription, fails),
    },
    {
      name: 'the moved endpoint already live with other attributes',
      underRetain: 'refuses',
      type: 'AWS::SNS::Subscription',
      physicalId: `${TOPIC}:old`,
      desired: { ...subscription, Endpoint: `${QUEUE}-other` },
      previous: { ...subscription, SubscriptionRoleArn: 'arn:aws:iam::123456789012:role/r' },
      oldDelete: 'apart',
      provider: (order, fails) =>
        sns(
          order,
          {
            ...liveSubscription,
            Endpoint: `${QUEUE}-other`,
            SubscriptionRoleArn: 'arn:aws:iam::123456789012:role/r',
          },
          fails
        ),
    },
    {
      name: 'a moved endpoint, the old subscription gone',
      oldAlreadyGone: true,
      underRetain: 'keeps',
      type: 'AWS::SNS::Subscription',
      physicalId: `${TOPIC}:old`,
      desired: { ...subscription, Endpoint: `${QUEUE}-other` },
      previous: subscription,
      oldDelete: 'apart',
      provider: (order, fails) => sns(order, 'gone', fails),
    },
  ],
  [join('ec2', 'route.ts')]: [
    {
      name: 'a moved destination',
      underRetain: 'keeps',
      type: 'AWS::EC2::Route',
      physicalId: 'rtb-1|10.0.0.0/16',
      desired: { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.1.0.0/16', GatewayId: 'igw-1' },
      previous: { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'igw-1' },
      oldDelete: 'apart',
      provider: (order, fails) => ec2(order, 'createRoute', 'deleteRoute', undefined, fails),
    },
    {
      // The id names another destination, but the template changed only the target.
      name: 'a target change under an id naming another destination, which CloudFormation updates',
      underRetain: 'cfn-update',
      type: 'AWS::EC2::Route',
      physicalId: 'rtb-1|10.9.0.0/16',
      desired: { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.1.0.0/16', GatewayId: 'igw-2' },
      previous: { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.1.0.0/16', GatewayId: 'igw-1' },
      oldDelete: 'apart',
      provider: (order, fails) => ec2(order, 'createRoute', 'deleteRoute', undefined, fails),
    },
  ],
  [join('ec2', 'sg-ingress-update.ts')]: [
    {
      name: 'other ports',
      underRetain: 'keeps',
      type: 'AWS::EC2::SecurityGroupIngress',
      physicalId: 'sg-1|tcp|80|80',
      desired: { ...ingress, FromPort: 443, ToPort: 443 },
      previous: { ...ingress, FromPort: 80, ToPort: 80 },
      oldDelete: 'apart',
      provider: (order, fails) =>
        ec2(order, 'createSecurityGroupIngress', 'deleteSecurityGroupIngress', undefined, fails),
    },
    {
      // The id names group, protocol and ports only: the copy has the old rule's id.
      name: 'another source on the same ports',
      underRetain: 'keeps',
      type: 'AWS::EC2::SecurityGroupIngress',
      physicalId: 'sg-1|tcp|22|22',
      desired: { ...ingress, FromPort: 22, ToPort: 22, CidrIp: '10.0.0.0/8' },
      previous: { ...ingress, FromPort: 22, ToPort: 22, CidrIp: '0.0.0.0/0' },
      oldDelete: 'apart',
      provider: (order, fails) =>
        ec2(
          order,
          'createSecurityGroupIngress',
          'deleteSecurityGroupIngress',
          { physicalId: 'sg-1|tcp|22|22', attributes: { Id: 'sgr-new' } },
          fails
        ),
    },
    {
      name: 'a protocol respelled, the same rule to EC2',
      underRetain: 'refuses',
      type: 'AWS::EC2::SecurityGroupIngress',
      physicalId: 'sgr-old',
      desired: { ...ingress, IpProtocol: '6', FromPort: 80, ToPort: 80, Description: '***' },
      previous: { ...ingress, FromPort: 80, ToPort: 80, Description: 'web' },
      oldDelete: 'apart',
      provider: (order, fails) =>
        ec2(order, 'createSecurityGroupIngress', 'deleteSecurityGroupIngress', undefined, fails),
    },
    {
      name: 'the same rule with a redacted description, which CloudFormation updates',
      underRetain: 'cfn-update',
      type: 'AWS::EC2::SecurityGroupIngress',
      physicalId: 'sgr-old',
      desired: { ...ingress, FromPort: 80, ToPort: 80, Description: '***' },
      previous: { ...ingress, FromPort: 80, ToPort: 80, Description: 'web' },
      oldDelete: 'apart',
      provider: (order, fails) =>
        ec2(order, 'createSecurityGroupIngress', 'deleteSecurityGroupIngress', undefined, fails),
    },
  ],
};
