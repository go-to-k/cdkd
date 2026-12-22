import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { UpdateProjectCommand, CreateProjectCommand } from '@aws-sdk/client-codebuild';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-codebuild', async () => {
  const actual = await vi.importActual('@aws-sdk/client-codebuild');
  return {
    ...actual,
    CodeBuildClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { CodeBuildProvider } from '../../../src/provisioning/providers/codebuild-provider.js';

const PROJECT = 'my-project';
const TYPE = 'AWS::CodeBuild::Project';

const BASE = {
  ServiceRole: 'arn:aws:iam::0:role/build',
  Artifacts: { Type: 'NO_ARTIFACTS' },
  Environment: {
    Type: 'LINUX_CONTAINER',
    ComputeType: 'BUILD_GENERAL1_SMALL',
    Image: 'aws/codebuild/standard:7.0',
  },
  Source: { Type: 'NO_SOURCE', BuildSpec: 'version: 0.2' },
};

const BATCH_CONFIG = {
  ServiceRole: 'arn:aws:iam::0:role/batch',
  TimeoutInMins: 120,
  CombineArtifacts: true,
};

/**
 * The length check keeps the `toBeUndefined()` retention pins from passing when no `UpdateProject`
 * is sent.
 */
function updateProjectInput(): Record<string, unknown> {
  const calls = mockSend.mock.calls.filter((c) => c[0] instanceof UpdateProjectCommand);
  expect(calls).toHaveLength(1);
  return calls[0]![0].input as Record<string, unknown>;
}

function createProjectInput(): Record<string, unknown> | undefined {
  const call = mockSend.mock.calls.find((c) => c[0] instanceof CreateProjectCommand);
  return call?.[0].input as Record<string, unknown> | undefined;
}

describe('CodeBuildProvider BuildBatchConfig removal reset (issue #1160)', () => {
  let provider: CodeBuildProvider;

  beforeEach(() => {
    // clearAllMocks, not resetAllMocks: reset wipes the mocked client constructor's
    // implementation.
    vi.clearAllMocks();
    mockSend.mockResolvedValue({ project: { name: PROJECT, arn: `arn:aws:codebuild:::${PROJECT}` } });
    provider = new CodeBuildProvider();
  });

  it('removed: dropping BuildBatchConfig sends an EMPTY object, the only shape that clears it', async () => {
    const previous = { ...BASE, BuildBatchConfig: BATCH_CONFIG };
    const desired = { ...BASE };

    await provider.update('P', PROJECT, TYPE, desired, previous);

    // CodeBuild merges omitted fields, so only `{}`, not `undefined`, clears `buildBatchConfig`
    // (what CFn removal does).
    const batch = updateProjectInput()['buildBatchConfig'] as Record<string, unknown> | undefined;
    expect(batch).toBeDefined();
    expect(batch?.['serviceRole']).toBeUndefined();
    expect(batch?.['timeoutInMins']).toBeUndefined();
    expect(batch?.['combineArtifacts']).toBeUndefined();
    expect(batch?.['batchReportMode']).toBeUndefined();
    expect(batch?.['restrictions']).toBeUndefined();
  });

  it('never-present: no BuildBatchConfig on either side sends undefined (no reset)', async () => {
    const props = { ...BASE };

    await provider.update('P', PROJECT, TYPE, props, props);

    expect(updateProjectInput()['buildBatchConfig']).toBeUndefined();
  });

  it('kept: a desired BuildBatchConfig passes through with its members mapped', async () => {
    // CodeBuild accepts BatchReportMode only on a source that reports build status.
    const source = { Type: 'GITHUB', Location: 'https://github.com/o/r', ReportBuildStatus: true };
    const previous = { ...BASE, Source: source, BuildBatchConfig: BATCH_CONFIG };
    const desired = {
      ...BASE,
      Source: source,
      BuildBatchConfig: { ...BATCH_CONFIG, TimeoutInMins: 240, BatchReportMode: 'REPORT_INDIVIDUAL_BUILDS' },
    };

    await provider.update('P', PROJECT, TYPE, desired, previous);

    expect(updateProjectInput()['buildBatchConfig']).toMatchObject({
      serviceRole: 'arn:aws:iam::0:role/batch',
      timeoutInMins: 240,
      combineArtifacts: true,
      batchReportMode: 'REPORT_INDIVIDUAL_BUILDS',
    });
  });

  it('create: an absent BuildBatchConfig stays absent (the reset is update-only)', async () => {
    await provider.create('P', TYPE, { ...BASE });

    expect(createProjectInput()?.['buildBatchConfig']).toBeUndefined();
  });

  // CFn retains these seven fields on removal, though each has a working clear value; do not reset
  // them without a fresh CFn A/B test.
  it('parity: removing the OTHER seven optional fields sends undefined (CFn retains them)', async () => {
    const previous = {
      ...BASE,
      Description: 'a description',
      TimeoutInMinutes: 25,
      QueuedTimeoutInMinutes: 100,
      ConcurrentBuildLimit: 2,
      AutoRetryLimit: 3,
      Cache: { Type: 'LOCAL', Modes: ['LOCAL_CUSTOM_CACHE'] },
      LogsConfig: { CloudWatchLogs: { Status: 'DISABLED' } },
    };
    const desired = { ...BASE };

    await provider.update('P', PROJECT, TYPE, desired, previous);

    const input = updateProjectInput();
    expect(input['description']).toBeUndefined();
    expect(input['timeoutInMinutes']).toBeUndefined();
    expect(input['queuedTimeoutInMinutes']).toBeUndefined();
    expect(input['concurrentBuildLimit']).toBeUndefined();
    expect(input['autoRetryLimit']).toBeUndefined();
    expect(input['cache']).toBeUndefined();
    expect(input['logsConfig']).toBeUndefined();
  });

  it('positive polarity: the seven retained fields DO map through when present', async () => {
    const previous = { ...BASE };
    const desired = {
      ...BASE,
      Description: 'a description',
      TimeoutInMinutes: 25,
      QueuedTimeoutInMinutes: 100,
      ConcurrentBuildLimit: 2,
      AutoRetryLimit: 3,
      Cache: { Type: 'LOCAL', Modes: ['LOCAL_CUSTOM_CACHE'] },
      LogsConfig: { CloudWatchLogs: { Status: 'DISABLED' } },
      BuildBatchConfig: { ...BATCH_CONFIG, Restrictions: { MaximumBuildsAllowed: 7 } },
    };

    await provider.update('P', PROJECT, TYPE, desired, previous);

    const input = updateProjectInput();
    expect(input['description']).toBe('a description');
    expect(input['timeoutInMinutes']).toBe(25);
    expect(input['queuedTimeoutInMinutes']).toBe(100);
    expect(input['concurrentBuildLimit']).toBe(2);
    expect(input['autoRetryLimit']).toBe(3);
    expect(input['cache']).toMatchObject({ type: 'LOCAL', modes: ['LOCAL_CUSTOM_CACHE'] });
    expect(input['logsConfig']).toMatchObject({ cloudWatchLogs: { status: 'DISABLED' } });
    expect(input['buildBatchConfig']).toMatchObject({
      restrictions: { maximumBuildsAllowed: 7 },
    });
  });

  it('rollback replay: reverting to a state without the block clears it', async () => {
    const historical = { ...BASE };
    const attempted = { ...BASE, BuildBatchConfig: BATCH_CONFIG };

    await provider.update('P', PROJECT, TYPE, historical, attempted);

    // `toEqual({})`, not `toMatchObject({})`, which matches any object.
    expect(updateProjectInput()['buildBatchConfig']).toEqual({});
  });

  it('the update still targets the existing project by physical id', async () => {
    const previous = { ...BASE, BuildBatchConfig: BATCH_CONFIG };

    await provider.update('P', PROJECT, TYPE, { ...BASE }, previous);

    expect(updateProjectInput()['name']).toBe(PROJECT);
  });
});
