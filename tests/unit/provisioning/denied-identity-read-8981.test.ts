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

/** Every file that reads a recorded attribute by itself, and what the delete does with it. */
const READERS: Record<string, string> = {
  'recorded-identity.ts': 'the shared compare over DELETE_IDENTITY_ATTRIBUTES',
  'providers/codecommit-repository/delete.ts': 'OWN_COMPARES',
  'providers/asg/delete.ts': 'OWN_COMPARES',
  'providers/scheduler-schedule/delete.ts': 'a masked group: finds the schedule by a list, and a denied list stops it',
  'providers/rds/cluster-delete.ts': 'the express writer: a denied read stops the delete before the writer',
  'providers/gamelift-game-server-group-provider.ts': 'reuses the recorded value for a group already deleting; the read has answered',
  'providers/ec2/sg-ingress-update.ts': 'revokes by the id AWS assigned; there is nothing to read first',
  'providers/agentcore-evaluator-provider.ts': 'update only',
  'providers/codecommit-repository/update.ts': 'update only',
  'providers/iam-managed-policy/update.ts': 'update only',
  'providers/rds/cluster-update.ts': 'update only',
  'providers/s3-tables/table.ts': 'update only',
  'providers/scheduler-schedule/update.ts': 'update only',
};

/** Physical ids that are not a plain name. */
const IDS: Record<string, string> = {
  'AWS::IAM::ManagedPolicy': 'arn:aws:iam::123456789012:policy/p',
  'AWS::StepFunctions::StateMachine': arn('states:ACCT:stateMachine:sm'),
  'AWS::S3Tables::Table': `${arn('s3tables:ACCT:bucket/tb')}|ns1|t1`,
  'AWS::GameLift::GameServerGroup': arn('gamelift:ACCT:gameservergroup/g'),
  'AWS::Lambda::MicrovmImage': arn('lambda:ACCT:microvm-image:img'),
  'AWS::Lambda::WebFunctionEndpoint': arn('lambda:ACCT:web-function/web/endpoint/prod'),
};

const TYPES = { ...DELETE_IDENTITY_ATTRIBUTES, ...OWN_COMPARES };
const CASES: Array<[type: string, route: string, provider: () => ResourceProvider]> = Object.keys(
  TYPES
).flatMap((type) => {
  const rows: Array<[string, string, () => ResourceProvider]> = [];
  const own = realAws.getProvider(type) as ResourceProvider;
  if (!(own instanceof CloudControlProvider)) rows.push([type, 'its SDK provider', () => own]);
  if (CC_DELETE_RECORDED_IDENTITY_ATTRIBUTES.has(type)) {
    rows.push([type, 'Cloud Control', () => new CloudControlProvider() as ResourceProvider]);
  }
  return rows;
});

const READ = /^(Get|Describe|List|BatchGet|Head)/;
const sent: string[] = [];

beforeEach(() => {
  sent.length = 0;
  vi.stubEnv('AWS_REGION', 'us-east-1');
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  const shared = Object.getPrototypeOf(CodeCommitClient.prototype) as {
    send: (command: object) => Promise<unknown>;
  };
  vi.spyOn(shared, 'send').mockImplementation(async (command: object) => {
    sent.push(command.constructor.name);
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

async function destroy(type: string, provider: ResourceProvider, removeProtection: boolean): Promise<unknown> {
  let done = false;
  const result = provider
    .delete('Res', IDS[type] ?? 'name', type, {}, {
      expectedRegion: 'us-east-1',
      removeProtection,
      recordedAttributes: { [TYPES[type]!]: '2026-12-22T18:15:15Z' },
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

describe.each(CASES)('%s through %s', (type, _route, provider) => {
  it.each([false, true])('sends no write when the read is denied (--remove-protection: %s)', async (removeProtection) => {
    const outcome = await destroy(type, provider(), removeProtection);
    expect(outcome).toBeInstanceOf(Error);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.filter((name) => !READ.test(name))).toEqual([]);
  });
});

it('every type compared has a case', () => {
  expect(Object.keys(TYPES).filter((type) => !CASES.some(([t]) => t === type))).toEqual([]);
});

it('the checks that go on with the delete are the listed ones', () => {
  expect([...CC_DELETE_IDENTITY_CHECKED_TYPES]).toEqual(GOES_ON);
});

it('every file that reads a recorded attribute by itself has a decision', () => {
  const root = join(__dirname, '../../../src/provisioning');
  const reads =
    /recordedAttributes(\?\.)?\[|\w\(\s*context\??\.recordedAttributes|=\s*context\??\.recordedAttributes/;
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && reads.test(readFileSync(join(root, file), 'utf8')))
    .map((file) => relative(root, join(root, file)).replaceAll('\\', '/'));
  expect(files.sort()).toEqual(Object.keys(READERS).sort());
});
