/**
 * A delete by name that compares a recorded identity first must send nothing when AWS denies the
 * read of the live one. Every case drives the provider the registry returns, or Cloud Control.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: (): unknown => child };
  return { getLogger: () => child };
});

import { CodeCommitClient } from '@aws-sdk/client-codecommit';
import { DELETE_IDENTITY_ATTRIBUTES } from '../../../src/deployment/recorded-identity-attributes.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CC_DELETE_IDENTITY_CHECKED_TYPES,
  CC_DELETE_RECORDED_IDENTITY_ATTRIBUTES,
} from '../../../src/provisioning/cloud-control/delete-guards.js';
import type { DeleteContext } from '../../../src/provisioning/region-check.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const { realAws } = loadProviderRegistries();
const arn = (rest: string): string => `arn:aws:${rest.replace('ACCT', 'us-east-1:123456789012')}`;

/** Types whose provider compares an attribute of its own, outside DELETE_IDENTITY_ATTRIBUTES. */
const OWN_COMPARES: Record<string, string> = {
  'AWS::CodeCommit::Repository': 'RepositoryId',
  'AWS::AutoScaling::AutoScalingGroup': 'Arn',
};

/**
 * A check that goes on with the delete when its read is denied. A bucket's region is compared, not
 * an id AWS assigned, and a role may lack `s3:GetBucketLocation`; the run records the skipped check.
 */
const GOES_ON = ['AWS::S3::Bucket'];

/** Every file that touches the recorded attributes, and what a delete does with them. */
const READERS: Record<string, string> = {
  'recorded-identity.ts': 'the shared compare over DELETE_IDENTITY_ATTRIBUTES',
  'region-check.ts': 'declares the field',
  'providers/codecommit-repository/delete.ts': 'OWN_COMPARES',
  'providers/asg/delete.ts': 'OWN_COMPARES',
  'providers/iam-policy/principal-identity.ts': 'feeds the shared compare; a denied read throws',
  'providers/scheduler-schedule/delete.ts': 'a masked group: finds the schedule by a list, and a denied list stops it',
  'providers/rds/cluster-delete.ts': 'the express writer: a denied read stops the delete before the writer',
  'providers/frauddetector-detector-provider.ts': 'feeds the shared compare; a denied read throws',
  'providers/gamelift-game-server-group-provider.ts': 'reuses the recorded value for a group already deleting; the read has answered',
  'providers/ec2/sg-ingress-update.ts': 'revokes by the id AWS assigned; there is nothing to read first',
  'providers/ec2/dispatch.ts': 'passes them on',
  'providers/ec2/igw-eip.ts': 'releases by the id AWS assigned; there is nothing to read first',
  'providers/sqs-queue-policy-provider.ts': 'names the queues the policy was written to; compares no identity',
  'providers/lakeformation-data-lake-settings-provider.ts': 'names the entries this resource added; a denied read of the settings throws',
  'providers/sns-topic-policy-provider.ts': 'update only',
  'providers/agentcore-evaluator-provider.ts': 'update only',
  'providers/codecommit-repository/update.ts': 'update only',
  'providers/iam-instance-profile-provider.ts': 'update only',
  'providers/iam-managed-policy/update.ts': 'update only',
  'providers/iam-role/update.ts': 'update only',
  'providers/iam-user-group-provider.ts': 'update only',
  'providers/iam-user-group/core.ts': 'update only',
  'providers/iam-user-group/group.ts': 'update only',
  'providers/iam-user-group/user-update.ts': 'update only',
  'providers/rds/cluster-update.ts': 'update only',
  'providers/s3-tables-provider.ts': 'update only',
  'providers/s3-tables/core.ts': 'update only',
  'providers/s3-tables/table.ts': 'update only',
  'providers/scheduler-schedule/update.ts': 'update only',
};

/** Physical ids that are not a plain name. */
const IDS: Record<string, string> = {
  'AWS::IAM::ManagedPolicy': 'arn:aws:iam::123456789012:policy/p',
  'AWS::StepFunctions::StateMachine': arn('states:ACCT:stateMachine:sm'),
  'AWS::S3Tables::Table': `${arn('s3tables:ACCT:bucket/tb')}|ns1|t1`,
  'AWS::FraudDetector::Detector': arn('frauddetector:ACCT:detector/d'),
  'AWS::GameLift::GameServerGroup': arn('gamelift:ACCT:gameservergroup/g'),
  'AWS::Lambda::MicrovmImage': arn('lambda:ACCT:microvm-image:img'),
  'AWS::Lambda::WebFunctionEndpoint': arn('lambda:ACCT:web-function/web/endpoint/prod'),
};

const TYPES = { ...DELETE_IDENTITY_ATTRIBUTES, ...OWN_COMPARES };

interface Case {
  type: string;
  route: string;
  provider: () => ResourceProvider;
  properties?: Record<string, unknown>;
  context?: Partial<DeleteContext>;
}
const cloudControl = (): ResourceProvider => new CloudControlProvider() as ResourceProvider;

const CASES: Case[] = [
  ...Object.keys(TYPES).flatMap((type) => {
    const rows: Case[] = [];
    const own = realAws.getProvider(type) as ResourceProvider;
    if (!(own instanceof CloudControlProvider)) rows.push({ type, route: 'its SDK provider', provider: () => own });
    if (CC_DELETE_RECORDED_IDENTITY_ATTRIBUTES.has(type)) rows.push({ type, route: 'Cloud Control', provider: cloudControl });
    return rows;
  }),
  // Its Cloud Control model omits the identity, and these deletes compare it another way.
  {
    type: 'AWS::ECR::Repository',
    route: 'Cloud Control, emptied',
    provider: cloudControl,
    properties: { EmptyOnDelete: true },
  },
  {
    type: 'AWS::IAM::Group',
    route: 'Cloud Control, holders attached',
    provider: cloudControl,
    context: { stackHoldersStillAttached: true },
  },
  ...['AWS::AutoScaling::AutoScalingGroup', 'AWS::DynamoDB::Table', 'AWS::Logs::LogGroup'].map(
    (type): Case => ({
      type,
      route: 'Cloud Control, protection removed',
      provider: cloudControl,
      context: { removeProtection: true },
    })
  ),
];

/** The read an SDK provider identifies the resource with; Cloud Control uses GetResource. */
const IDENTITY_READ: Record<string, string> = {
  'AWS::AutoScaling::AutoScalingGroup': 'DescribeAutoScalingGroups',
  'AWS::CodeCommit::Repository': 'GetRepository',
  'AWS::DocDB::DBCluster': 'DescribeDBClusters',
  'AWS::DynamoDB::GlobalTable': 'DescribeTable',
  'AWS::DynamoDB::Table': 'DescribeTable',
  'AWS::ECR::Repository': 'DescribeRepositories',
  'AWS::FraudDetector::Detector': 'GetDetectors',
  'AWS::GameLift::GameServerGroup': 'DescribeGameServerGroup',
  'AWS::IAM::Group': 'GetGroup',
  'AWS::IAM::InstanceProfile': 'GetInstanceProfile',
  'AWS::IAM::ManagedPolicy': 'GetPolicy',
  'AWS::IAM::Role': 'GetRole',
  'AWS::IAM::User': 'GetUser',
  'AWS::Lambda::MicrovmImage': 'GetMicrovmImage',
  'AWS::Lambda::WebFunctionEndpoint': 'GetWebFunctionEndpoint',
  'AWS::Logs::LogGroup': 'DescribeLogGroups',
  'AWS::Neptune::DBCluster': 'DescribeDBClusters',
  'AWS::Pipes::Pipe': 'DescribePipe',
  'AWS::RDS::DBCluster': 'DescribeDBClusters',
  'AWS::RDS::DBInstance': 'DescribeDBInstances',
  'AWS::RDS::DBProxy': 'DescribeDBProxies',
  'AWS::RDS::DBProxyEndpoint': 'DescribeDBProxyEndpoints',
  'AWS::S3Tables::Table': 'GetTable',
  'AWS::S3Vectors::VectorBucket': 'GetVectorBucket',
  'AWS::Scheduler::Schedule': 'GetSchedule',
  'AWS::StepFunctions::StateMachine': 'DescribeStateMachine',
};

const sent: string[] = [];

beforeEach(() => {
  sent.length = 0;
  vi.stubEnv('AWS_REGION', 'us-east-1');
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  const shared = Object.getPrototypeOf(CodeCommitClient.prototype) as {
    send: (command: object) => Promise<unknown>;
  };
  vi.spyOn(shared, 'send').mockImplementation(async (command: object) => {
    const name = command.constructor.name;
    sent.push(name);
    // Only the first read is denied: a delete that went on past it would show here.
    if (name !== sent[0]) return {};
    throw Object.assign(new Error('User is not authorized to perform this'), {
      name: 'AccessDeniedException',
      $metadata: { httpStatusCode: 400 },
    });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function destroy(c: Case, removeProtection: boolean): Promise<unknown> {
  let done = false;
  const result = c
    .provider()
    .delete('Res', IDS[c.type] ?? 'name', c.type, c.properties ?? {}, {
      expectedRegion: 'us-east-1',
      ...(removeProtection && { removeProtection }),
      ...c.context,
      recordedAttributes: { [TYPES[c.type]!]: '2026-12-22T18:15:15Z' },
    })
    .then(
      () => 'deleted',
      (error: unknown) => error
    )
    .finally(() => {
      done = true;
    });
  while (!done) await vi.advanceTimersByTimeAsync(1000);
  return result;
}

describe.each(CASES)('$type through $route', (c) => {
  it.each([false, true])('sends nothing after a denied read (--remove-protection: %s)', async (removeProtection) => {
    const outcome = await destroy(c, removeProtection);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/Allow [a-z0-9-]+:[A-Z]\w+|AccessDeniedException/);
    const own = `${IDENTITY_READ[c.type]}Command`;
    expect(c.route === 'Cloud Control' ? ['GetResourceCommand', own] : [own]).toContain(sent[0]);
    expect([...new Set(sent)]).toEqual([sent[0]]);
  });
});

it('every type compared has a case', () => {
  expect(Object.keys(TYPES).filter((type) => !CASES.some((c) => c.type === type))).toEqual([]);
});

it('the checks that go on with the delete are the listed ones', () => {
  expect([...CC_DELETE_IDENTITY_CHECKED_TYPES]).toEqual(GOES_ON);
});

it('every provisioning file that touches the recorded attributes has a decision', () => {
  const root = join(__dirname, '../../../src/provisioning');
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && readFileSync(join(root, file), 'utf8').includes('recordedAttributes'))
    .map((file) => relative(root, join(root, file)).replaceAll('\\', '/'));
  expect(files.sort()).toEqual(Object.keys(READERS).sort());
});
