/**
 * go-to-k/cdkd#8949: a provider that replaces inside `update()` awaits
 * `beforeReplace` first. When it throws, nothing has been created or deleted.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { sent, replies, client } = vi.hoisted(() => {
  const sent: string[] = [];
  const replies: Record<string, unknown> = {};
  const client = {
    config: { region: () => Promise.resolve('us-east-1') },
    send: async (command: { constructor: { name: string } }) => {
      const name = command.constructor.name;
      sent.push(name);
      return replies[name] ?? {};
    },
  };
  return { sent, replies, client };
});

vi.mock('@aws-sdk/client-route-53', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-route-53')>()),
  Route53Client: vi.fn(() => client),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => new Proxy({}, { get: () => client }),
  getAccountId: async () => '123456789012',
}));
vi.mock('../../../src/utils/logger.js', () => {
  const log: Record<string, unknown> = {};
  for (const level of ['debug', 'info', 'warn', 'error', 'setLevel']) log[level] = vi.fn();
  log['child'] = () => log;
  return { getLogger: () => log };
});

import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import { IAMManagedPolicyProvider } from '../../../src/provisioning/providers/iam-managed-policy-provider.js';
import { ACMCertificateProvider } from '../../../src/provisioning/providers/acm-certificate-provider.js';
import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

type Props = Record<string, unknown>;
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:t';
const TRUST = { Version: '2012-10-17', Statement: [] };
const RULE = { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '10.0.0.0/8' };
const RECORD = { HostedZoneId: 'Z1', Type: 'A', TTL: '60', ResourceRecords: ['10.0.0.1'] };

const cases: Array<[string, () => ResourceProvider, string, Props, Props]> = [
  [
    'AWS::SNS::Subscription',
    () => new SNSSubscriptionProvider(),
    `${TOPIC}:1`,
    { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q' },
    { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:r' },
  ],
  [
    'AWS::IAM::Role',
    () => new IAMRoleProvider(),
    'r1',
    { RoleName: 'r1', AssumeRolePolicyDocument: TRUST },
    { RoleName: 'r2', AssumeRolePolicyDocument: TRUST },
  ],
  [
    'AWS::IAM::ManagedPolicy',
    () => new IAMManagedPolicyProvider(),
    'arn:aws:iam::123456789012:policy/p1',
    { ManagedPolicyName: 'p1', PolicyDocument: TRUST },
    { ManagedPolicyName: 'p2', PolicyDocument: TRUST },
  ],
  [
    'AWS::CertificateManager::Certificate',
    () => new ACMCertificateProvider(),
    'arn:aws:acm:us-east-1:123456789012:certificate/1',
    { DomainName: 'a.example.com' },
    { DomainName: 'b.example.com' },
  ],
  [
    'AWS::ApiGateway::Resource',
    () => new ApiGatewayProvider(),
    'res1',
    { RestApiId: 'api', ParentId: 'root', PathPart: 'a' },
    { RestApiId: 'api', ParentId: 'root', PathPart: 'b' },
  ],
  [
    'AWS::EC2::Route',
    () => new EC2Provider(),
    'rtb-1|10.0.0.0/16',
    { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'igw-1' },
    { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.1.0.0/16', GatewayId: 'igw-1' },
  ],
  [
    'AWS::EC2::SecurityGroupIngress',
    () => new EC2Provider(),
    'sgr-1',
    RULE,
    { ...RULE, FromPort: 443, ToPort: 443 },
  ],
  [
    'AWS::Route53::RecordSet',
    () => new Route53Provider(),
    'Z1|a.example.com|A',
    { ...RECORD, Name: 'a.example.com' },
    { ...RECORD, Name: 'b.example.com' },
  ],
];

describe('beforeReplace (#8949)', () => {
  beforeEach(() => {
    sent.length = 0;
    const live = { Name: 'a.example.com.', Type: 'A', TTL: 60, ResourceRecords: [{ Value: '10.0.0.1' }] };
    replies['ListResourceRecordSetsCommand'] = {
      ResourceRecordSets: [live, { ...live, SetIdentifier: 's1', Weight: 1 }],
    };
    replies['ChangeResourceRecordSetsCommand'] = { ChangeInfo: { Id: 'c', Status: 'INSYNC' } };
    replies['GetSubscriptionAttributesCommand'] = {
      Attributes: { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q' },
    };
  });

  it.each(cases)('%s asks before it creates or deletes', async (type, make, id, old, next) => {
    const beforeReplace = vi.fn(async () => {
      throw new Error('EXPORT IN USE');
    });
    let caught: unknown;
    await make()
      .update('L', id, type, next, old, { beforeReplace })
      .catch((error: unknown) => {
        caught = error;
      });
    expect(beforeReplace).toHaveBeenCalledTimes(1);
    expect(String((caught as Error).message)).toContain('EXPORT IN USE');
    expect(sent.filter((name) => !/^(Get|List|Describe)/.test(name))).toEqual([]);
  });

  it.each([
    ['Type', { ...RECORD, Name: 'a.example.com', Type: 'CNAME', ResourceRecords: ['c.example.com'] }],
    ['SetIdentifier', { ...RECORD, Name: 'a.example.com', SetIdentifier: 's2', Weight: 1 }],
  ])('does not ask for a record set whose %s changes: its Ref keeps the name', async (_label, next) => {
    const beforeReplace = vi.fn(async () => {});
    const old = { ...RECORD, Name: 'a.example.com', SetIdentifier: 's1', Weight: 1 };
    await new Route53Provider()
      .update('L', 'Z1|a.example.com|A', 'AWS::Route53::RecordSet', next, old, { beforeReplace });
    expect(sent.filter((name) => !/^(Get|List|Describe)/.test(name))).not.toEqual([]);
    expect(beforeReplace).not.toHaveBeenCalled();
  });
});
