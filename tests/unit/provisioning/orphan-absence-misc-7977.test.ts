/**
 * go-to-k/cdkd#7977: `readResourceAbsence` of the SNS, SQS, SSM, Secrets
 * Manager, RDS proxy, AgentCore, Connect, DLM, GameLift and Lightsail
 * providers. `true` only on the service's own not-found for exactly the
 * recorded id form, read through a client in `expectedRegion`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { GetSubscriptionAttributesCommand, GetTopicAttributesCommand } from '@aws-sdk/client-sns';
import { GetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { DescribeSecretCommand } from '@aws-sdk/client-secrets-manager';
import { DescribeDBProxiesCommand, DescribeDBProxyEndpointsCommand } from '@aws-sdk/client-rds';
import {
  GetAgentRuntimeCommand,
  GetEvaluatorCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { DescribeInstanceCommand } from '@aws-sdk/client-connect';
import { GetLifecyclePolicyCommand } from '@aws-sdk/client-dlm';
import { DescribeGameServerGroupCommand } from '@aws-sdk/client-gamelift';
import { GetAlarmsCommand } from '@aws-sdk/client-lightsail';

const { mockSend, clientRegion, fakeClient } = vi.hoisted(() => {
  const mockSend = vi.fn();
  const clientRegion = { value: 'us-east-1' };
  /** Every provider's client: one `send`, and the region the guard compares. */
  const fakeClient = (): unknown => ({
    send: mockSend,
    config: { region: () => Promise.resolve(clientRegion.value) },
  });
  return { mockSend, clientRegion, fakeClient };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sns: fakeClient(),
    sqs: fakeClient(),
    sts: fakeClient(),
    ssm: fakeClient(),
    secretsManager: fakeClient(),
    bedrockAgentCoreControl: fakeClient(),
  }),
}));

for (const [pkg, cls] of [
  ['@aws-sdk/client-rds', 'RDSClient'],
  ['@aws-sdk/client-connect', 'ConnectClient'],
  ['@aws-sdk/client-dlm', 'DLMClient'],
  ['@aws-sdk/client-gamelift', 'GameLiftClient'],
  ['@aws-sdk/client-lightsail', 'LightsailClient'],
] as const) {
  vi.doMock(pkg, async () => ({
    ...(await vi.importActual<Record<string, unknown>>(pkg)),
    [cls]: vi.fn(() => fakeClient()),
  }));
}

const { SNSTopicProvider } = await import('../../../src/provisioning/providers/sns-topic-provider.js');
const { SNSSubscriptionProvider } =
  await import('../../../src/provisioning/providers/sns-subscription-provider.js');
const { SQSQueueProvider } = await import('../../../src/provisioning/providers/sqs-queue-provider.js');
const { SSMParameterProvider } =
  await import('../../../src/provisioning/providers/ssm-parameter-provider.js');
const { SecretsManagerSecretProvider } =
  await import('../../../src/provisioning/providers/secretsmanager-secret-provider.js');
const { RDSDBProxyProvider } = await import('../../../src/provisioning/providers/rds-dbproxy-provider.js');
const { RDSDBProxyEndpointProvider } =
  await import('../../../src/provisioning/providers/rds-dbproxy-endpoint-provider.js');
const { AgentCoreEvaluatorProvider } =
  await import('../../../src/provisioning/providers/agentcore-evaluator-provider.js');
const { AgentCoreRuntimeProvider } =
  await import('../../../src/provisioning/providers/agentcore-runtime-provider.js');
const { ConnectInstanceProvider } =
  await import('../../../src/provisioning/providers/connect-instance-provider.js');
const { DLMLifecyclePolicyProvider } =
  await import('../../../src/provisioning/providers/dlm-lifecycle-policy-provider.js');
const { GameLiftGameServerGroupProvider } =
  await import('../../../src/provisioning/providers/gamelift-game-server-group-provider.js');
const { LightsailAlarmProvider } =
  await import('../../../src/provisioning/providers/lightsail-alarm-provider.js');

interface AbsenceReader {
  readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined>;
}

const REGION = 'us-east-1';
const ACCOUNT = '123456789012';

function awsError(name: string): Error {
  return Object.assign(new Error(`${name}: simulated`), { name });
}

interface Case {
  type: string;
  make: () => AbsenceReader;
  id: string;
  command: new (input: never) => { input: unknown };
  input: Record<string, unknown>;
  notFound: string;
  found: unknown;
  /** Id forms the read must not send. */
  malformed: string[];
  /** A success naming another resource than `id`, read as `undefined`. */
  other?: unknown;
}

const TOPIC_ARN = `arn:aws:sns:${REGION}:${ACCOUNT}:my-topic`;
const SUB_ARN = `${TOPIC_ARN}:0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b`;
const QUEUE_URL = `https://sqs.${REGION}.amazonaws.com/${ACCOUNT}/my-queue`;
const SECRET_ARN = `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:my-secret-AbCdEf`;
const EVALUATOR_ARN = `arn:aws:bedrock-agentcore:${REGION}:${ACCOUNT}:evaluator/myEval-AbC123xyz`;
const CONNECT_ARN = `arn:aws:connect:${REGION}:${ACCOUNT}:instance/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b`;
const GSG_ARN = `arn:aws:gamelift:${REGION}:${ACCOUNT}:gameservergroup/my-group`;

const CASES: Case[] = [
  {
    type: 'AWS::SNS::Topic',
    make: () => new SNSTopicProvider(),
    id: TOPIC_ARN,
    command: GetTopicAttributesCommand,
    input: { TopicArn: TOPIC_ARN },
    notFound: 'NotFoundException',
    found: { Attributes: { TopicArn: TOPIC_ARN } },
    other: { Attributes: { TopicArn: `${TOPIC_ARN}-2` } },
    malformed: ['my-topic', TOPIC_ARN.replace(REGION, 'us-west-2'), `arn:aws:sqs:${REGION}:${ACCOUNT}:my-topic`, ''],
  },
  {
    type: 'AWS::SNS::Subscription',
    make: () => new SNSSubscriptionProvider(),
    id: SUB_ARN,
    command: GetSubscriptionAttributesCommand,
    input: { SubscriptionArn: SUB_ARN },
    notFound: 'NotFoundException',
    found: { Attributes: { SubscriptionArn: SUB_ARN, PendingConfirmation: 'false' } },
    other: { Attributes: { SubscriptionArn: `${TOPIC_ARN}:00000000-0000-0000-0000-000000000000` } },
    // create()'s `<topicArn>:<logicalId>` fallback names no subscription.
    malformed: ['PendingConfirmation', 'pending confirmation', `${TOPIC_ARN}:MySub1234`, TOPIC_ARN],
  },
  {
    type: 'AWS::SQS::Queue',
    make: () => new SQSQueueProvider(),
    id: QUEUE_URL,
    command: GetQueueAttributesCommand,
    input: { QueueUrl: QUEUE_URL, AttributeNames: ['QueueArn'] },
    notFound: 'QueueDoesNotExist',
    found: { Attributes: { QueueArn: `arn:aws:sqs:${REGION}:${ACCOUNT}:my-queue` } },
    malformed: [
      'my-queue',
      QUEUE_URL.replace(REGION, 'us-west-2'),
      `https://evil.example.com/${ACCOUNT}/my-queue`,
      `arn:aws:sqs:${REGION}:${ACCOUNT}:my-queue`,
    ],
  },
  {
    type: 'AWS::SSM::Parameter',
    make: () => new SSMParameterProvider(),
    id: '/app/param',
    command: GetParameterCommand,
    input: { Name: '/app/param', WithDecryption: false },
    notFound: 'ParameterNotFound',
    found: { Parameter: { Name: '/app/param', Type: 'String' } },
    other: { Parameter: { Name: '/app/other' } },
    malformed: ['', `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/app/param`, '/app/param:3'],
  },
  {
    type: 'AWS::SecretsManager::Secret',
    make: () => new SecretsManagerSecretProvider(),
    id: SECRET_ARN,
    command: DescribeSecretCommand,
    input: { SecretId: SECRET_ARN },
    notFound: 'ResourceNotFoundException',
    found: { ARN: SECRET_ARN, Name: 'my-secret' },
    other: { ARN: `${SECRET_ARN.slice(0, -6)}ZyXwVu` },
    malformed: ['my-secret', SECRET_ARN.replace(REGION, 'eu-west-1'), ''],
  },
  {
    type: 'AWS::RDS::DBProxy',
    make: () => new RDSDBProxyProvider(),
    id: 'my-proxy',
    command: DescribeDBProxiesCommand,
    input: { DBProxyName: 'my-proxy' },
    notFound: 'DBProxyNotFoundFault',
    found: { DBProxies: [{ DBProxyName: 'my-proxy', Status: 'available' }] },
    other: { DBProxies: [{ DBProxyName: 'other-proxy' }] },
    malformed: ['', `arn:aws:rds:${REGION}:${ACCOUNT}:db-proxy:prx-0123`, 'my proxy'],
  },
  {
    type: 'AWS::RDS::DBProxyEndpoint',
    make: () => new RDSDBProxyEndpointProvider(),
    id: 'my-endpoint',
    command: DescribeDBProxyEndpointsCommand,
    input: { DBProxyEndpointName: 'my-endpoint' },
    notFound: 'DBProxyEndpointNotFoundFault',
    found: { DBProxyEndpoints: [{ DBProxyEndpointName: 'my-endpoint' }] },
    other: { DBProxyEndpoints: [] },
    malformed: ['', `arn:aws:rds:${REGION}:${ACCOUNT}:db-proxy-endpoint:prx-endpoint-0123`],
  },
  {
    type: 'AWS::BedrockAgentCore::Evaluator',
    make: () => new AgentCoreEvaluatorProvider(),
    id: EVALUATOR_ARN,
    command: GetEvaluatorCommand,
    input: { evaluatorId: 'myEval-AbC123xyz' },
    notFound: 'ResourceNotFoundException',
    found: { evaluatorArn: EVALUATOR_ARN, status: 'ACTIVE' },
    other: { evaluatorArn: `${EVALUATOR_ARN}2` },
    malformed: ['myEval-AbC123xyz', EVALUATOR_ARN.replace(REGION, 'us-west-2'), ''],
  },
  {
    type: 'AWS::BedrockAgentCore::Runtime',
    make: () => new AgentCoreRuntimeProvider(),
    id: 'my_runtime-AbC123',
    command: GetAgentRuntimeCommand,
    input: { agentRuntimeId: 'my_runtime-AbC123' },
    notFound: 'ResourceNotFoundException',
    found: { agentRuntimeId: 'my_runtime-AbC123', status: 'READY' },
    other: { agentRuntimeId: 'other_runtime-XyZ' },
    malformed: ['', `arn:aws:bedrock-agentcore:${REGION}:${ACCOUNT}:runtime/my_runtime-AbC123`],
  },
  {
    type: 'AWS::Connect::Instance',
    make: () => new ConnectInstanceProvider(),
    id: CONNECT_ARN,
    command: DescribeInstanceCommand,
    input: { InstanceId: '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b' },
    notFound: 'ResourceNotFoundException',
    found: { Instance: { Arn: CONNECT_ARN, InstanceStatus: 'ACTIVE' } },
    other: { Instance: { Arn: CONNECT_ARN.replace('0f1e', 'aaaa') } },
    malformed: ['0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b', CONNECT_ARN.replace(REGION, 'us-west-2')],
  },
  {
    type: 'AWS::DLM::LifecyclePolicy',
    make: () => new DLMLifecyclePolicyProvider(),
    id: 'policy-0123456789abcdef0',
    command: GetLifecyclePolicyCommand,
    input: { PolicyId: 'policy-0123456789abcdef0' },
    notFound: 'ResourceNotFoundException',
    found: { Policy: { PolicyId: 'policy-0123456789abcdef0', State: 'ENABLED' } },
    other: { Policy: { PolicyId: 'policy-ffffffffffffffff0' } },
    malformed: ['', 'my-policy', `arn:aws:dlm:${REGION}:${ACCOUNT}:policy/policy-0123456789abcdef0`],
  },
  {
    type: 'AWS::GameLift::GameServerGroup',
    make: () => new GameLiftGameServerGroupProvider(),
    id: GSG_ARN,
    command: DescribeGameServerGroupCommand,
    input: { GameServerGroupName: GSG_ARN },
    notFound: 'NotFoundException',
    found: { GameServerGroup: { GameServerGroupArn: GSG_ARN, Status: 'ACTIVE' } },
    other: { GameServerGroup: { GameServerGroupArn: `${GSG_ARN}-2`, Status: 'DELETED' } },
    malformed: ['my-group', GSG_ARN.replace(REGION, 'us-west-2')],
  },
  {
    type: 'AWS::Lightsail::Alarm',
    make: () => new LightsailAlarmProvider(),
    id: 'my-alarm',
    command: GetAlarmsCommand,
    input: { alarmName: 'my-alarm' },
    notFound: 'NotFoundException',
    found: { alarms: [{ name: 'my-alarm' }] },
    other: { alarms: [{ name: 'other-alarm' }] },
    malformed: ['', 'my alarm', `arn:aws:lightsail:${REGION}:${ACCOUNT}:Alarm/abc`],
  },
];

async function read(c: Case, id = c.id, type = c.type): Promise<boolean | undefined> {
  return c.make().readResourceAbsence(id, type, { expectedRegion: REGION });
}

beforeEach(() => {
  mockSend.mockReset();
  clientRegion.value = REGION;
});

describe.each(CASES)('$type readResourceAbsence (go-to-k/cdkd#7977)', (c) => {
  it(`reads gone on ${c.notFound} for the recorded id`, async () => {
    mockSend.mockRejectedValueOnce(awsError(c.notFound));
    expect(await read(c)).toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
    const sent = mockSend.mock.calls[0]![0] as { input: unknown };
    expect(sent).toBeInstanceOf(c.command);
    expect(sent.input).toEqual(c.input);
  });

  it('reads present when the service returns it', async () => {
    mockSend.mockResolvedValueOnce(c.found);
    expect(await read(c)).toBe(false);
  });

  if (c.other !== undefined) {
    it('a success naming another resource is unknown', async () => {
      mockSend.mockResolvedValueOnce(c.other);
      expect(await read(c)).toBeUndefined();
    });
  }

  it.each(['InternalFailure', 'ValidationException', 'AccessDeniedException', 'ThrottlingException'])(
    'never reads gone on %s',
    async (name) => {
      mockSend.mockRejectedValueOnce(awsError(name));
      const answer = await read(c).catch(() => 'threw');
      expect(answer).not.toBe(true);
    }
  );

  it('asks nothing through a client in another region', async () => {
    clientRegion.value = 'us-west-2';
    expect(await read(c)).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it.each(c.malformed)('asks nothing for the id form %j', async (id) => {
    expect(await read(c, id)).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('answers nothing for another type', async () => {
    expect(await read(c, c.id, 'AWS::S3::Bucket')).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('per-service states (go-to-k/cdkd#7977)', () => {
  const byType = (type: string): Case => CASES.find((c) => c.type === type)!;

  it('a secret scheduled for deletion is still there (restorable)', async () => {
    mockSend.mockResolvedValueOnce({ ARN: SECRET_ARN, DeletedDate: new Date() });
    expect(await read(byType('AWS::SecretsManager::Secret'))).toBe(false);
  });

  it('an SQS NonExistentQueue error code also reads gone', async () => {
    mockSend.mockRejectedValueOnce(awsError('AWS.SimpleQueueService.NonExistentQueue'));
    expect(await read(byType('AWS::SQS::Queue'))).toBe(true);
  });

  it('a legacy <region>.queue.amazonaws.com URL is read', async () => {
    const url = `https://${REGION}.queue.amazonaws.com/${ACCOUNT}/my-queue.fifo`;
    mockSend.mockRejectedValueOnce(awsError('QueueDoesNotExist'));
    expect(await read(byType('AWS::SQS::Queue'), url)).toBe(true);
  });

  it('a proxy endpoint read never takes the parent proxy not-found (the id names no proxy)', async () => {
    mockSend.mockRejectedValueOnce(awsError('DBProxyNotFoundFault'));
    const answer = await read(byType('AWS::RDS::DBProxyEndpoint')).catch(() => 'threw');
    expect(answer).not.toBe(true);
  });

  it('a DELETING proxy still exists', async () => {
    mockSend.mockResolvedValueOnce({ DBProxies: [{ DBProxyName: 'my-proxy', Status: 'deleting' }] });
    expect(await read(byType('AWS::RDS::DBProxy'))).toBe(false);
  });

  it('a DELETING runtime still exists', async () => {
    mockSend.mockResolvedValueOnce({ agentRuntimeId: 'my_runtime-AbC123', status: 'DELETING' });
    expect(await read(byType('AWS::BedrockAgentCore::Runtime'))).toBe(false);
  });

  it.each(['DELETE_SCHEDULED', 'DELETING', 'ERROR'])(
    'a game server group in %s still exists',
    async (status) => {
      mockSend.mockResolvedValueOnce({ GameServerGroup: { GameServerGroupArn: GSG_ARN, Status: status } });
      expect(await read(byType('AWS::GameLift::GameServerGroup'))).toBe(false);
    }
  );

  it('a game server group in DELETED is gone', async () => {
    mockSend.mockResolvedValueOnce({ GameServerGroup: { GameServerGroupArn: GSG_ARN, Status: 'DELETED' } });
    expect(await read(byType('AWS::GameLift::GameServerGroup'))).toBe(true);
  });

  it('a Lightsail GetAlarms for exactly the name answering no alarm is gone', async () => {
    mockSend.mockResolvedValueOnce({ alarms: [] });
    expect(await read(byType('AWS::Lightsail::Alarm'))).toBe(true);
  });

  it('a Lightsail answer with no alarms list is unknown', async () => {
    mockSend.mockResolvedValueOnce({});
    expect(await read(byType('AWS::Lightsail::Alarm'))).toBeUndefined();
  });

  it('an empty expectedRegion asks nothing', async () => {
    const c = byType('AWS::SSM::Parameter');
    expect(await c.make().readResourceAbsence(c.id, c.type, { expectedRegion: '' })).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});
