/**
 * go-to-k/cdkd#7977: `readResourceAbsence` for the Glue, CloudWatch, Logs
 * delivery, Firehose, CloudTrail, CodeBuild and CodeCommit SDK providers. A
 * journaled orphan is settled as gone only on the service's own not-found
 * (or an exact-key empty answer) for exactly the recorded id, read through the
 * client `delete()` uses, in the stack's region.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetCrawlerCommand,
  GetJobCommand,
  GetSecurityConfigurationCommand,
  GetTriggerCommand,
  GetWorkflowCommand,
} from '@aws-sdk/client-glue';
import { DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import {
  GetDeliveryCommand,
  GetDeliveryDestinationCommand,
  GetDeliverySourceCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import { DescribeDeliveryStreamCommand } from '@aws-sdk/client-firehose';
import { GetTrailCommand } from '@aws-sdk/client-cloudtrail';
import { BatchGetProjectsCommand } from '@aws-sdk/client-codebuild';
import { GetRepositoryCommand } from '@aws-sdk/client-codecommit';

const send = vi.fn();
let clientRegion = 'us-east-1';
const fakeClient = {
  send: (...args: unknown[]) => send(...args),
  config: { region: () => Promise.resolve(clientRegion) },
};

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => new Proxy({}, { get: () => fakeClient }),
}));

import {
  GlueProvider,
  GlueConnectionProvider,
  GlueCrawlerProvider,
  GlueJobProvider,
  GlueSecurityConfigurationProvider,
  GlueTriggerProvider,
  GlueWorkflowProvider,
} from '../../../src/provisioning/providers/glue-provider.js';
import { CloudWatchAlarmProvider } from '../../../src/provisioning/providers/cloudwatch-alarm-provider.js';
import { CloudWatchAnomalyDetectorProvider } from '../../../src/provisioning/providers/cloudwatch-anomaly-detector-provider.js';
import { LogsDeliveryProvider } from '../../../src/provisioning/providers/logs-delivery-provider.js';
import { LogsDeliveryDestinationProvider } from '../../../src/provisioning/providers/logs-delivery-destination-provider.js';
import { LogsDeliverySourceProvider } from '../../../src/provisioning/providers/logs-delivery-source-provider.js';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';
import { CloudTrailProvider } from '../../../src/provisioning/providers/cloudtrail-provider.js';
import { CodeBuildProvider } from '../../../src/provisioning/providers/codebuild-provider.js';
import { CodeCommitRepositoryProvider } from '../../../src/provisioning/providers/codecommit-repository-provider.js';

type Absence = (
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
) => Promise<boolean | undefined>;

interface AbsenceProvider {
  readResourceAbsence?: Absence;
}

/** A provider whose `getClient()` (the client `delete()` sends through) is the fake. */
function viaGetClient<T extends object>(provider: T): T {
  vi.spyOn(provider as { getClient(): unknown }, 'getClient').mockReturnValue(fakeClient);
  return provider;
}

function awsError(name: string): Error {
  return Object.assign(new Error(`${name} message`), { name });
}

const TRAIL_ARN = 'arn:aws:cloudtrail:us-east-1:123456789012:trail/my-trail';

interface Case {
  type: string;
  make: () => AbsenceProvider;
  id: string;
  command: new (input: never) => { input: unknown };
  input: unknown;
  /** How AWS answers "no such resource" for this id. */
  absent: { reject: string } | { resolve: unknown };
  found: unknown;
  /** A found item that names another resource. */
  other: unknown;
  malformed: string[];
}

const CASES: Case[] = [
  {
    type: 'AWS::Glue::Workflow',
    make: () => viaGetClient(new GlueWorkflowProvider()),
    id: 'wf',
    command: GetWorkflowCommand,
    input: { Name: 'wf', IncludeGraph: false },
    absent: { reject: 'EntityNotFoundException' },
    found: { Workflow: { Name: 'wf' } },
    other: { Workflow: { Name: 'wf2' } },
    malformed: ['', 'arn:aws:glue:us-east-1:123456789012:workflow/wf'],
  },
  {
    type: 'AWS::Glue::Crawler',
    make: () => viaGetClient(new GlueCrawlerProvider()),
    id: 'cr',
    command: GetCrawlerCommand,
    input: { Name: 'cr' },
    absent: { reject: 'EntityNotFoundException' },
    found: { Crawler: { Name: 'cr' } },
    other: { Crawler: {} },
    malformed: [''],
  },
  {
    type: 'AWS::Glue::Job',
    make: () => viaGetClient(new GlueJobProvider()),
    id: 'job',
    command: GetJobCommand,
    input: { JobName: 'job' },
    absent: { reject: 'EntityNotFoundException' },
    found: { Job: { Name: 'job' } },
    other: { Job: { Name: 'JOB' } },
    malformed: [''],
  },
  {
    type: 'AWS::Glue::SecurityConfiguration',
    make: () => viaGetClient(new GlueSecurityConfigurationProvider()),
    id: 'sc',
    command: GetSecurityConfigurationCommand,
    input: { Name: 'sc' },
    absent: { reject: 'EntityNotFoundException' },
    found: { SecurityConfiguration: { Name: 'sc' } },
    other: {},
    malformed: [''],
  },
  {
    type: 'AWS::Glue::Trigger',
    make: () => viaGetClient(new GlueTriggerProvider()),
    id: 'tr',
    command: GetTriggerCommand,
    input: { Name: 'tr' },
    absent: { reject: 'EntityNotFoundException' },
    found: { Trigger: { Name: 'tr', State: 'DELETING' } },
    other: { Trigger: { Name: 'tr2' } },
    malformed: [''],
  },
  {
    type: 'AWS::CloudWatch::Alarm',
    make: () => new CloudWatchAlarmProvider(),
    id: 'alarm',
    command: DescribeAlarmsCommand,
    input: { AlarmNames: ['alarm'], AlarmTypes: ['MetricAlarm', 'CompositeAlarm'] },
    absent: { resolve: { MetricAlarms: [], CompositeAlarms: [] } },
    found: { MetricAlarms: [], CompositeAlarms: [{ AlarmName: 'alarm' }] },
    other: { MetricAlarms: [{ AlarmName: 'alarm-2' }] },
    malformed: ['', 'arn:aws:cloudwatch:us-east-1:123456789012:alarm:alarm'],
  },
  {
    type: 'AWS::Logs::Delivery',
    make: () => new LogsDeliveryProvider(),
    id: 'abcDeliveryId',
    command: GetDeliveryCommand,
    input: { id: 'abcDeliveryId' },
    absent: { reject: 'ResourceNotFoundException' },
    found: { delivery: { id: 'abcDeliveryId' } },
    other: { delivery: { id: 'other' } },
    malformed: [''],
  },
  {
    type: 'AWS::Logs::DeliveryDestination',
    make: () => new LogsDeliveryDestinationProvider(),
    id: 'dest',
    command: GetDeliveryDestinationCommand,
    input: { name: 'dest' },
    absent: { reject: 'ResourceNotFoundException' },
    found: { deliveryDestination: { name: 'dest' } },
    other: { deliveryDestination: { name: 'dest2' } },
    malformed: ['', 'arn:aws:logs:us-east-1:123456789012:delivery-destination:dest'],
  },
  {
    type: 'AWS::Logs::DeliverySource',
    make: () => new LogsDeliverySourceProvider(),
    id: 'src',
    command: GetDeliverySourceCommand,
    input: { name: 'src' },
    absent: { reject: 'ResourceNotFoundException' },
    found: { deliverySource: { name: 'src' } },
    other: { deliverySource: { name: 'src2' } },
    malformed: ['', 'arn:aws:logs:us-east-1:123456789012:delivery-source:src'],
  },
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    make: () => viaGetClient(new FirehoseProvider()),
    id: 'stream',
    command: DescribeDeliveryStreamCommand,
    input: { DeliveryStreamName: 'stream' },
    absent: { reject: 'ResourceNotFoundException' },
    found: {
      DeliveryStreamDescription: { DeliveryStreamName: 'stream', DeliveryStreamStatus: 'DELETING' },
    },
    other: { DeliveryStreamDescription: { DeliveryStreamName: 'stream2' } },
    malformed: ['', 'arn:aws:firehose:us-east-1:123456789012:deliverystream/stream'],
  },
  {
    type: 'AWS::CloudTrail::Trail',
    make: () => viaGetClient(new CloudTrailProvider()),
    id: TRAIL_ARN,
    command: GetTrailCommand,
    input: { Name: TRAIL_ARN },
    absent: { reject: 'TrailNotFoundException' },
    found: { Trail: { TrailARN: TRAIL_ARN, IsMultiRegionTrail: true } },
    other: { Trail: { TrailARN: `${TRAIL_ARN}-2` } },
    // A bare name, another region's ARN, a non-trail ARN.
    malformed: [
      'my-trail',
      'arn:aws:cloudtrail:us-west-2:123456789012:trail/my-trail',
      'arn:aws:cloudtrail:us-east-1:123456789012:eventdatastore/x',
      '',
    ],
  },
  {
    type: 'AWS::CodeBuild::Project',
    make: () => viaGetClient(new CodeBuildProvider()),
    id: 'proj',
    command: BatchGetProjectsCommand,
    input: { names: ['proj'] },
    absent: { resolve: { projects: [], projectsNotFound: ['proj'] } },
    found: { projects: [{ name: 'proj' }], projectsNotFound: [] },
    other: { projects: [{ name: 'proj2' }] },
    malformed: ['', 'arn:aws:codebuild:us-east-1:123456789012:project/proj'],
  },
  {
    type: 'AWS::CodeCommit::Repository',
    make: () => viaGetClient(new CodeCommitRepositoryProvider()),
    id: 'repo',
    command: GetRepositoryCommand,
    input: { repositoryName: 'repo' },
    absent: { reject: 'RepositoryDoesNotExistException' },
    found: { repositoryMetadata: { repositoryName: 'repo' } },
    other: { repositoryMetadata: { repositoryName: 'repo2' } },
    malformed: [''],
  },
];

function read(c: Case, id = c.id, type = c.type, expectedRegion = 'us-east-1') {
  const provider = c.make();
  expect(typeof provider.readResourceAbsence).toBe('function');
  return provider.readResourceAbsence!.call(provider, id, type, { expectedRegion });
}

beforeEach(() => {
  send.mockReset();
  clientRegion = 'us-east-1';
});

describe.each(CASES)('$type readResourceAbsence (go-to-k/cdkd#7977)', (c) => {
  it('answers true on the not-found for exactly the recorded id', async () => {
    if ('reject' in c.absent) send.mockRejectedValueOnce(awsError(c.absent.reject));
    else send.mockResolvedValueOnce(c.absent.resolve);
    await expect(read(c)).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]![0] as { input: unknown };
    expect(command).toBeInstanceOf(c.command);
    expect(command.input).toEqual(c.input);
  });

  it('answers false when AWS returns the resource (a transitional state included)', async () => {
    send.mockResolvedValueOnce(c.found);
    await expect(read(c)).resolves.toBe(false);
  });

  it('answers undefined when the item names another resource', async () => {
    send.mockResolvedValueOnce(c.other);
    await expect(read(c)).resolves.toBeUndefined();
  });

  it.each(['InternalFailure', 'ValidationException', 'AccessDeniedException', 'ThrottlingException'])(
    'never answers true on %s',
    async (name) => {
      send.mockRejectedValueOnce(awsError(name));
      const answer = await read(c).catch(() => 'rejected');
      expect(answer).not.toBe(true);
    }
  );

  it('answers undefined with no call when the client is in another region', async () => {
    clientRegion = 'us-west-2';
    await expect(read(c)).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('answers undefined with no call for an empty expectedRegion', async () => {
    await expect(read(c, c.id, c.type, '')).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('answers undefined with no call for another id form', async () => {
    for (const id of c.malformed) {
      await expect(read(c, id)).resolves.toBeUndefined();
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('answers undefined with no call for another resource type', async () => {
    await expect(read(c, c.id, 'AWS::S3::Bucket')).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('exact-key reads that throw no not-found (go-to-k/cdkd#7977)', () => {
  it('CloudWatch Alarm: a thrown ResourceNotFound is not absence', async () => {
    send.mockRejectedValueOnce(awsError('ResourceNotFound'));
    const answer = await read(CASES.find((c) => c.type === 'AWS::CloudWatch::Alarm')!).catch(
      () => 'rejected'
    );
    expect(answer).toBe('rejected');
  });

  it('CloudWatch Alarm: an empty page with a NextToken is not absence', async () => {
    send.mockResolvedValueOnce({ MetricAlarms: [], CompositeAlarms: [], NextToken: 't' });
    await expect(
      read(CASES.find((c) => c.type === 'AWS::CloudWatch::Alarm')!)
    ).resolves.toBeUndefined();
  });

  it('CodeBuild: an empty answer that does not list the name as not found is not absence', async () => {
    const c = CASES.find((x) => x.type === 'AWS::CodeBuild::Project')!;
    send.mockResolvedValueOnce({ projects: [], projectsNotFound: ['other'] });
    await expect(read(c)).resolves.toBeUndefined();
    send.mockRejectedValueOnce(awsError('ResourceNotFoundException'));
    await expect(read(c).catch(() => 'rejected')).resolves.toBe('rejected');
  });
});

describe('types read as none (go-to-k/cdkd#7977)', () => {
  // Database / Table / Connection ids omit the `CatalogId` the read needs; the
  // anomaly detector's id is a lossy descriptor DeleteAnomalyDetector cannot address.
  it.each([
    ['GlueProvider (Database, Table)', () => new GlueProvider()],
    ['GlueConnectionProvider', () => new GlueConnectionProvider()],
    ['CloudWatchAnomalyDetectorProvider', () => new CloudWatchAnomalyDetectorProvider()],
  ])('%s declares no readResourceAbsence', (_name, make) => {
    expect((make() as AbsenceProvider).readResourceAbsence).toBeUndefined();
  });
});
