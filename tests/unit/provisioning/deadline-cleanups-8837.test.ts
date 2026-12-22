import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837: a failed create's cleanup runs on past the per-resource
// deadline (`--resource-timeout`). Each row drives the real `create()`: the
// resource is made, the step after it fails only once the deadline has fired,
// and the cleanup's delete still goes out. Where the cleanup waits or retries,
// the row scripts AWS so it has to. Cloud Control's remnant delete is covered
// by `cloud-control-remnant-deadline-8837.test.ts`.

const { send, waitUntilInstanceRunning } = vi.hoisted(() => ({
  send: vi.fn(),
  waitUntilInstanceRunning: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => {
  const client = { send, config: { region: () => Promise.resolve('us-east-1') } };
  return { getAwsClients: () => new Proxy({}, { get: () => client }) };
});

vi.mock('@aws-sdk/client-ec2', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  waitUntilInstanceRunning,
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => child,
  };
  return { getLogger: () => child };
});

import { AutoScalingClient } from '@aws-sdk/client-auto-scaling';
import { BedrockAgentCoreControlClient } from '@aws-sdk/client-bedrock-agentcore-control';
import { ConnectClient, ResourceNotFoundException } from '@aws-sdk/client-connect';
import {
  DynamoDBClient,
  ResourceNotFoundException as TableNotFound,
} from '@aws-sdk/client-dynamodb';
import { GameLiftClient } from '@aws-sdk/client-gamelift';
import { LambdaWebClient } from '@aws-sdk/client-lambda-web';
import { Route53Client } from '@aws-sdk/client-route-53';
import { NotFoundException, PipesClient } from '@aws-sdk/client-pipes';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { failCopiedTagReconcile } from '../../../src/provisioning/cloud-control/copied-nested-tags.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { ConnectInstanceProvider } from '../../../src/provisioning/providers/connect-instance-provider.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { GameLiftGameServerGroupProvider } from '../../../src/provisioning/providers/gamelift-game-server-group-provider.js';
import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import { LambdaWebFunctionRevisionProvider } from '../../../src/provisioning/providers/lambda-web-function-revision-provider.js';
import { PipesPipeProvider } from '../../../src/provisioning/providers/pipes-provider.js';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';

const TIMEOUT_MS = 600_000;
const FAIL_AT_MS = 700_000;

let fired = false;

/** The post-create step: rejects only after the deadline has fired. */
const failsLate = (): Promise<never> =>
  new Promise((_resolve, reject) =>
    setTimeout(() => reject(new Error('post-create step failed')), FAIL_AT_MS)
  );

/** Answers in turn, the last repeating; an `Error` is thrown, a function called. */
function seq(...answers: unknown[]): () => unknown {
  let i = 0;
  return () => {
    const next = answers[Math.min(i++, answers.length - 1)];
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? (next as () => unknown)() : next;
  };
}

const named = (name: string): Error => Object.assign(new Error(name), { name });

interface Row {
  name: string;
  /** Command class name -> answer; anything else answers `{}`. */
  answers: () => Record<string, () => unknown>;
  create: () => Promise<unknown>;
  cleanup: string;
  /** How many times the cleanup command goes out. */
  times: number;
}

const rows: Row[] = [
  {
    name: 'EC2 instance: terminate of the failed launch',
    answers: () => {
      waitUntilInstanceRunning.mockImplementation(failsLate);
      return { RunInstancesCommand: seq({ Instances: [{ InstanceId: 'i-1' }] }) };
    },
    create: () =>
      new EC2Provider().create('I', 'AWS::EC2::Instance', {
        ImageId: 'ami-1',
        InstanceType: 't3.micro',
      }),
    cleanup: 'TerminateInstancesCommand',
    times: 1,
  },
  {
    name: 'DynamoDB table: rollBackCreatedTable',
    answers: () => ({
      CreateTableCommand: seq({ TableDescription: { TableName: 't', TableStatus: 'ACTIVE' } }),
      DescribeTableCommand: seq({
        Table: { TableName: 't', TableStatus: 'ACTIVE', TableArn: 'arn:t', TableId: 'id-1' },
      }),
      UpdateContinuousBackupsCommand: seq(failsLate),
      // A busy refusal first: the retry waits, past the expired deadline.
      DeleteTableCommand: seq(
        Object.assign(new Error('Cannot delete table while indexes are being created'), {
          name: 'ResourceInUseException',
        }),
        {}
      ),
    }),
    create: () =>
      new DynamoDBTableProvider().create('T', 'AWS::DynamoDB::Table', {
        TableName: 't',
        KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
        AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
        BillingMode: 'PAY_PER_REQUEST',
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      }),
    cleanup: 'DeleteTableCommand',
    times: 2,
  },
  {
    name: 'DynamoDB global table: failed-create cleanup, replica drop included',
    answers: () => {
      const active = { TableName: 't', TableStatus: 'ACTIVE', TableArn: 'arn:t', TableId: 'id-1' };
      return {
        CreateTableCommand: seq({ TableDescription: active }),
        DescribeTableCommand: seq(
          { Table: active },
          // The cleanup's read finds another replica, which it drops first.
          { Table: { ...active, Replicas: [{ RegionName: 'eu-west-1' }] } },
          new TableNotFound({ message: 'gone', $metadata: {} })
        ),
        UpdateTimeToLiveCommand: seq(failsLate),
      };
    },
    create: () =>
      new DynamoDBGlobalTableProvider().create('T', 'AWS::DynamoDB::GlobalTable', {
        TableName: 't',
        KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
        AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
        BillingMode: 'PAY_PER_REQUEST',
        Replicas: [{ Region: 'us-east-1' }],
        TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      }),
    cleanup: 'DeleteTableCommand',
    times: 1,
  },
  {
    name: 'Auto Scaling group: retire with its gone wait',
    answers: () => ({
      EnableMetricsCollectionCommand: seq(failsLate),
      DescribeAutoScalingGroupsCommand: seq(
        { AutoScalingGroups: [{ AutoScalingGroupName: 'g', Status: 'Delete in progress' }] },
        { AutoScalingGroups: [{ AutoScalingGroupName: 'g', Status: 'Delete in progress' }] },
        { AutoScalingGroups: [] }
      ),
    }),
    create: () =>
      new ASGProvider().create('G', 'AWS::AutoScaling::AutoScalingGroup', {
        AutoScalingGroupName: 'g',
        MinSize: 0,
        MaxSize: 1,
        LaunchConfigurationName: 'lc',
        MetricsCollection: [{ Granularity: '1Minute' }],
      }),
    cleanup: 'DeleteAutoScalingGroupCommand',
    times: 1,
  },
  {
    name: 'Pipes pipe: retire after a failed settle',
    answers: () => ({
      CreatePipeCommand: seq({ Arn: 'arn:p', CreationTime: new Date(0) }),
      DescribePipeCommand: seq(
        failsLate,
        { Name: 'p', CurrentState: 'DELETING' },
        new NotFoundException({ message: 'gone', $metadata: {} })
      ),
    }),
    create: () =>
      new PipesPipeProvider().create('P', 'AWS::Pipes::Pipe', {
        Name: 'p',
        RoleArn: 'arn:aws:iam::123456789012:role/r',
        Source: 'arn:aws:sqs:us-east-1:123456789012:in',
        Target: 'arn:aws:sqs:us-east-1:123456789012:out',
      }),
    cleanup: 'DeletePipeCommand',
    times: 1,
  },
  {
    name: 'Lambda function: DeleteFunction retried past a state conflict',
    answers: () => ({
      CreateFunctionCommand: seq({ FunctionName: 'f', FunctionArn: 'arn:f' }),
      PutFunctionConcurrencyCommand: seq(failsLate),
      DeleteFunctionCommand: seq(named('ResourceConflictException'), {}),
    }),
    create: () =>
      new LambdaFunctionProvider().create('F', 'AWS::Lambda::Function', {
        FunctionName: 'f',
        Role: 'arn:aws:iam::123456789012:role/r',
        Runtime: 'nodejs20.x',
        Handler: 'index.handler',
        Code: { ZipFile: 'exports.handler = async () => {};' },
        ReservedConcurrentExecutions: 1,
      }),
    cleanup: 'DeleteFunctionCommand',
    times: 2,
  },
  {
    name: 'Connect instance: confirmed delete, retried past a first NotFound',
    answers: () => ({
      CreateInstanceCommand: seq({
        Id: 'c-1',
        Arn: 'arn:aws:connect:us-east-1:123456789012:instance/c-1',
      }),
      DescribeInstanceCommand: seq(failsLate, {}),
      DeleteInstanceCommand: seq(
        new ResourceNotFoundException({ message: 'not yet', $metadata: {} }),
        {}
      ),
    }),
    create: () =>
      new ConnectInstanceProvider().create('C', 'AWS::Connect::Instance', {
        IdentityManagementType: 'CONNECT_MANAGED',
        InstanceAlias: 'alias',
        Attributes: { InboundCalls: true, OutboundCalls: true },
      }),
    cleanup: 'DeleteInstanceCommand',
    times: 2,
  },
  {
    name: 'GameLift game server group: delete with its gone wait',
    answers: () => ({
      CreateGameServerGroupCommand: seq({
        GameServerGroup: {
          GameServerGroupArn: 'arn:aws:gamelift:us-east-1:123456789012:gameservergroup/g',
        },
      }),
      DescribeGameServerGroupCommand: seq(
        failsLate,
        { GameServerGroup: { Status: 'DELETE_SCHEDULED' } },
        named('NotFoundException')
      ),
    }),
    create: () =>
      new GameLiftGameServerGroupProvider().create('G', 'AWS::GameLift::GameServerGroup', {
        GameServerGroupName: 'g',
        RoleArn: 'arn:aws:iam::123456789012:role/r',
        InstanceDefinitions: [{ InstanceType: 'c5.large' }, { InstanceType: 'c5.xlarge' }],
        MinSize: 0,
        MaxSize: 1,
        LaunchTemplate: { LaunchTemplateId: 'lt-1' },
      }),
    cleanup: 'DeleteGameServerGroupCommand',
    times: 1,
  },
  {
    name: 'Lambda web function revision: delete of the revision',
    answers: () => ({
      CreateWebFunctionRevisionCommand: seq({
        revisionArn:
          'arn:aws:lambda:us-east-1:123456789012:web-function/fn/revision/rev-abc12',
        revisionId: 'rev-abc12',
      }),
      GetWebFunctionRevisionCommand: seq(failsLate, named('ResourceNotFoundException')),
    }),
    create: () =>
      new LambdaWebFunctionRevisionProvider().create('R', 'AWS::Lambda::WebFunctionRevision', {
        FunctionName: 'arn:aws:lambda:us-east-1:123456789012:web-function/fn',
        BuildConfig: {
          CodeConfig: { S3Object: { Bucket: 'b', Key: 'k' } },
          RuntimeConfig: { Runtime: 'nodejs24.x' },
        },
        ServiceConfig: { ExecutionRoleArn: 'arn:aws:iam::123456789012:role/r' },
      }),
    cleanup: 'DeleteWebFunctionRevisionCommand',
    times: 1,
  },
  {
    name: 'Cloud Control: copied nested tags reconcile retires the resource',
    answers: () => ({
      DeleteResourceCommand: seq({ ProgressEvent: { RequestToken: 't' } }),
      GetResourceRequestStatusCommand: seq(
        { ProgressEvent: { Operation: 'DELETE', OperationStatus: 'IN_PROGRESS' } },
        { ProgressEvent: { Operation: 'DELETE', OperationStatus: 'SUCCESS' } }
      ),
    }),
    create: async () => {
      const cause = await failsLate().catch((e: unknown) => e);
      throw await failCopiedTagReconcile.call(
        new CloudControlProvider(),
        cause,
        'Gw',
        'AWS::BedrockAgentCore::Gateway',
        'gw-1',
        {},
        'us-east-1',
        (text: string) => text
      );
    },
    cleanup: 'DeleteResourceCommand',
    times: 1,
  },
  {
    name: 'IAM role: detach, inline delete and DeleteRole',
    answers: () => ({
      CreateRoleCommand: seq({ Role: { Arn: 'arn:r', RoleId: 'AROA1' } }),
      AttachRolePolicyCommand: seq(failsLate),
      ListAttachedRolePoliciesCommand: seq({
        AttachedPolicies: [{ PolicyArn: 'arn:aws:iam::aws:policy/ReadOnlyAccess' }],
      }),
      ListRolePoliciesCommand: seq({ PolicyNames: ['inline'] }),
    }),
    create: () =>
      new IAMRoleProvider().create('R', 'AWS::IAM::Role', {
        RoleName: 'r',
        AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] },
        ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'],
      }),
    cleanup: 'DeleteRoleCommand',
    times: 1,
  },
  {
    name: 'Route 53 hosted zone: delete of the new zone',
    answers: () => ({
      CreateHostedZoneCommand: seq({
        HostedZone: { Id: '/hostedzone/Z1', Name: 'example.test.' },
        DelegationSet: { NameServers: ['ns-1'] },
      }),
      UpdateHostedZoneFeaturesCommand: seq(failsLate),
      ListQueryLoggingConfigsCommand: seq({ QueryLoggingConfigs: [] }),
    }),
    create: () =>
      new Route53Provider().create('Z', 'AWS::Route53::HostedZone', {
        Name: 'example.test',
        HostedZoneFeatures: { EnableAcceleratedRecovery: true },
      }),
    cleanup: 'DeleteHostedZoneCommand',
    times: 1,
  },
];

describe("a failed create's cleanup past --resource-timeout (#8837)", () => {
  beforeEach(() => {
    fired = false;
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    for (const client of [
      AutoScalingClient,
      BedrockAgentCoreControlClient,
      ConnectClient,
      DynamoDBClient,
      GameLiftClient,
      LambdaWebClient,
      PipesClient,
      Route53Client,
    ]) {
      vi.spyOn(client.prototype, 'send').mockImplementation(send as never);
    }
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(rows)('$name', async (row) => {
    const answers = row.answers();
    const log: Array<{ name: string; afterDeadline: boolean }> = [];
    send.mockImplementation(async (cmd: object) => {
      const name = cmd.constructor.name;
      log.push({ name, afterDeadline: fired });
      return answers[name]?.() ?? {};
    });
    let inner!: Promise<unknown>;
    const outer = withResourceDeadline(
      () => {
        inner = row.create();
        return inner;
      },
      {
        warnAfterMs: 1,
        timeoutMs: TIMEOUT_MS,
        onTimeout: () => {
          fired = true;
          return new Error('deadline fired');
        },
      }
    );
    const settled = Promise.allSettled([outer, Promise.resolve().then(() => inner)]);
    await vi.advanceTimersByTimeAsync(3_600_000);
    await settled;
    await expect(outer).rejects.toThrow('deadline fired');
    await expect(inner).rejects.toThrow();
    const cleanups = log.filter((entry) => entry.name === row.cleanup);
    expect(
      cleanups,
      `${log.map((e) => e.name).join(', ')} :: ${String(await inner.catch((e: unknown) => e))}`
    ).toHaveLength(row.times);
    expect(cleanups.every((entry) => entry.afterDeadline)).toBe(true);
  });
});
