import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockCloudFormationSend = vi.fn();
const mockLoggerWarn = vi.fn();
const mockLoggerInfo = vi.fn();
const mockLoggerError = vi.fn();
const mockLoggerDebug = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => ({
      debug: mockLoggerDebug,
      info: mockLoggerInfo,
      warn: mockLoggerWarn,
      error: mockLoggerError,
    }),
  }),
}));

import {
  getTopLevelWriteOnlyProperties,
  tryGetTopLevelWriteOnlyProperties,
  tryGetLiveTopLevelWriteOnlyProperties,
  clearWriteOnlyPropertiesCache,
  getSnapshotTopLevelWriteOnlyProperties,
  WriteOnlyLookupUnresolvedError,
} from '../../../src/provisioning/write-only-properties.js';
import {
  LEAK_BODY,
  LEAK_TOKEN,
  expectLeakTokenOnlyAtDebug,
  expectV8QuotesLeakToken,
  loggedText,
} from '../_json-parse-leak.js';
import {
  getSettledWriteOnlyPropertyPaths,
  getTopLevelKeysHoldingUnreadableCreateOnly,
} from '../../../src/provisioning/write-only-properties.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import {
  describeTypeRetryDelays,
  hasNoRegistrySchema,
  resetAwsEmulatorRegistryMissReportForTests,
} from '../../../src/provisioning/describe-type.js';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';

function throttlingError(): Error {
  const error = new Error('Rate exceeded');
  error.name = 'Throttling';
  return error;
}

const ECS_SCHEMA = JSON.stringify({
  writeOnlyProperties: ['/properties/VolumeConfigurations', '/properties/ForceNewDeployment'],
});

describe('getTopLevelWriteOnlyProperties + throttle retry (issue #1236)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    describeTypeRetryDelays.sleep = async () => {};
  });

  afterEach(() => {
    delete describeTypeRetryDelays.sleep;
  });

  it('rides out a transient DescribeType throttle and resolves the real set — no fallback warning', async () => {
    mockCloudFormationSend
      .mockRejectedValueOnce(throttlingError())
      .mockResolvedValueOnce({ Schema: ECS_SCHEMA });

    const result = await getTopLevelWriteOnlyProperties('AWS::ECS::Service');

    expect([...result].sort()).toEqual(['ForceNewDeployment', 'VolumeConfigurations']);
    expect(mockCloudFormationSend).toHaveBeenCalledTimes(2);
    // The whole point of the retry: the graceful fallback (which drops
    // write-only properties from the patch) must NOT fire on a transient
    // throttle.
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it('answers from the committed snapshot with a warning when the throttle persists past the budget (#7253)', async () => {
    mockCloudFormationSend.mockRejectedValue(throttlingError());

    const result = await getTopLevelWriteOnlyProperties('AWS::ECS::Service');

    // Never "none": that dropped VolumeConfigurations from the patch (#1236).
    expect(result.has('VolumeConfigurations')).toBe(true);
    expect([...result]).toEqual([
      ...getSnapshotTopLevelWriteOnlyProperties('AWS::ECS::Service')!,
    ]);
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    expect(String(mockLoggerWarn.mock.calls[0]![0])).toContain(
      "Using cdkd's committed registry schema snapshot instead"
    );
    // 1 initial attempt + 4 throttle retries, then the resolver's fallback.
    expect(mockCloudFormationSend).toHaveBeenCalledTimes(5);
  });
  it.each([
    'AWS::CDK::Metadata',
    'AWS::CloudFormation::CustomResource',
    'Custom::MyThing',
  ])('skips DescribeType entirely for the schema-less type %s', async (type) => {
    // Shares `hasNoRegistrySchema` with the sibling create-only resolver, so
    // the two cannot disagree about which types have no registry entry.
    const result = await getTopLevelWriteOnlyProperties(type);

    expect(result.size).toBe(0);
    expect(mockCloudFormationSend).not.toHaveBeenCalled();
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });
});

describe('tryGetTopLevelWriteOnlyProperties (go-to-k/cdkd#3803)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    describeTypeRetryDelays.sleep = async () => {};
  });

  afterEach(() => {
    delete describeTypeRetryDelays.sleep;
  });

  it('answers a failed lookup from the snapshot (#8015), warns nothing, and caches nothing', async () => {
    const denied = Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });
    mockCloudFormationSend.mockRejectedValueOnce(denied).mockResolvedValueOnce({ Schema: ECS_SCHEMA });

    const snapshot = getSnapshotTopLevelWriteOnlyProperties('AWS::ECS::Service');
    expect(snapshot).toBeDefined();
    expect(await tryGetTopLevelWriteOnlyProperties('AWS::ECS::Service')).toEqual(snapshot);
    expect(mockLoggerWarn).not.toHaveBeenCalled();
    const retried = await tryGetTopLevelWriteOnlyProperties('AWS::ECS::Service');
    expect([...(retried ?? [])].sort()).toEqual(['ForceNewDeployment', 'VolumeConfigurations']);
  });

  it('reuses a settled success from either variant without a second DescribeType call', async () => {
    mockCloudFormationSend.mockResolvedValue({ Schema: ECS_SCHEMA });

    await tryGetTopLevelWriteOnlyProperties('AWS::ECS::Service');
    await tryGetTopLevelWriteOnlyProperties('AWS::ECS::Service');
    expect(mockCloudFormationSend).toHaveBeenCalledTimes(1);

    await getTopLevelWriteOnlyProperties('AWS::SNS::Topic');
    await tryGetTopLevelWriteOnlyProperties('AWS::SNS::Topic');
    expect(mockCloudFormationSend).toHaveBeenCalledTimes(2);
  });
});

describe('an unparseable DescribeType schema (issue #5254)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
  });

  it('refuses a type the snapshot lacks with the size only, never a window of the schema', async () => {
    expectV8QuotesLeakToken();
    mockCloudFormationSend.mockResolvedValueOnce({ Schema: LEAK_BODY });

    const refused = await getTopLevelWriteOnlyProperties('AWS::NoSnapshot::Type').then(
      () => undefined,
      (error: unknown) => error
    );

    expect(refused).toBeInstanceOf(WriteOnlyLookupUnresolvedError);
    const message = (refused as Error).message;
    expect(message).toContain(
      `the DescribeType schema is not valid JSON: invalid JSON; ${Buffer.byteLength(LEAK_BODY, 'utf8')} byte(s) read`
    );
    expect(message).not.toContain(LEAK_TOKEN);
    expectLeakTokenOnlyAtDebug({
      debug: mockLoggerDebug,
      info: mockLoggerInfo,
      warn: mockLoggerWarn,
      error: mockLoggerError,
    });
  });

  it('warns with the size only on a type the snapshot carries', async () => {
    expectV8QuotesLeakToken();
    mockCloudFormationSend.mockResolvedValueOnce({ Schema: LEAK_BODY });

    await getTopLevelWriteOnlyProperties('AWS::ECS::Service');

    const warned = loggedText(mockLoggerWarn);
    expect(warned).toContain(
      `the DescribeType schema is not valid JSON: invalid JSON; ${Buffer.byteLength(LEAK_BODY, 'utf8')} byte(s) read`
    );
    expectLeakTokenOnlyAtDebug({
      debug: mockLoggerDebug,
      info: mockLoggerInfo,
      warn: mockLoggerWarn,
      error: mockLoggerError,
    });
  });
});

// go-to-k/cdkd#6249: under --aws-emulator a TypeNotFoundException is the
// emulator's registry lacking the type, not a missing permission.
describe('getTopLevelWriteOnlyProperties under --aws-emulator (#6249)', () => {
  function typeNotFound(): Error {
    const error = new Error("The type 'AWS::Lambda::Url' cannot be found.");
    error.name = 'TypeNotFoundException';
    return error;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockCloudFormationSend.mockReset();
    clearWriteOnlyPropertiesCache();
    resetAwsEmulatorRegistryMissReportForTests();
  });
  afterEach(() => {
    setAwsEndpointOverrideSource(undefined);
  });

  it('a registry miss falls back to an empty set with no Grant warning', async () => {
    setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9497' }));
    mockCloudFormationSend.mockRejectedValue(typeNotFound());
    expect([...(await getTopLevelWriteOnlyProperties('AWS::Lambda::Url'))]).toEqual([]);
    expect([...(await getTopLevelWriteOnlyProperties('AWS::SNS::Subscription'))]).toEqual([]);
    expect(mockLoggerWarn).not.toHaveBeenCalled();
    expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
  });

  it('against real AWS the same failure still warns, without the Grant remedy', async () => {
    mockCloudFormationSend.mockRejectedValue(typeNotFound());
    await getTopLevelWriteOnlyProperties('AWS::Lambda::Url');
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    expect(String(mockLoggerWarn.mock.calls[0]![0])).toContain('committed registry schema snapshot');
    expect(String(mockLoggerWarn.mock.calls[0]![0])).not.toContain('Grant');
  });
});

// go-to-k/cdkd#7253 (recurrence of #1236): a failed lookup never reads as
// "none". It answers from cdkd's committed registry snapshot, which is never
// cached as a live success, or refuses a type the snapshot does not carry.
describe('getTopLevelWriteOnlyProperties on a failed lookup (#7253)', () => {
  const denied = (): Error =>
    Object.assign(new Error('User is not authorized to perform cloudformation:DescribeType'), {
      name: 'AccessDeniedException',
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mockCloudFormationSend.mockReset();
    clearWriteOnlyPropertiesCache();
    describeTypeRetryDelays.sleep = async () => {};
  });
  afterEach(() => {
    delete describeTypeRetryDelays.sleep;
  });

  it('live ok: the live schema answers and the snapshot is not read', async () => {
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({ writeOnlyProperties: ['/properties/OnlyLive'] }),
    });
    expect([...(await getTopLevelWriteOnlyProperties('AWS::Events::Connection'))]).toEqual([
      'OnlyLive',
    ]);
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it('failed + in the snapshot: a denied DescribeType answers the snapshot names', async () => {
    mockCloudFormationSend.mockRejectedValue(denied());
    const names = await getTopLevelWriteOnlyProperties('AWS::Events::Connection');
    expect([...names]).toEqual(['AuthParameters']);
    const warned = String(mockLoggerWarn.mock.calls[0]![0]);
    expect(warned).toContain('AWS::Events::Connection');
    expect(warned).toContain('not authorized');
    expect(warned).toContain('(AuthParameters)');
  });

  it('failed + in the snapshot: a wholly write-only key is named (#6498)', async () => {
    mockCloudFormationSend.mockRejectedValue(throttlingError());
    const names = await getTopLevelWriteOnlyProperties('AWS::SecretsManager::RotationSchedule');
    expect(names.has('RotateImmediatelyOnUpdate')).toBe(true);
    expect(names.has('HostedRotationLambda')).toBe(true);
  });

  it('failed + in the snapshot with no write-only path: none, still warned', async () => {
    mockCloudFormationSend.mockRejectedValue(denied());
    expect((await getTopLevelWriteOnlyProperties('AWS::Lambda::Url')).size).toBe(0);
    expect(String(mockLoggerWarn.mock.calls[0]![0])).toContain('(none)');
  });

  it('failed + absent from the snapshot: rejects naming the type and the cause', async () => {
    mockCloudFormationSend.mockRejectedValue(denied());
    const lookup = getTopLevelWriteOnlyProperties('AWS::NoSnapshot::Type');
    await expect(lookup).rejects.toBeInstanceOf(WriteOnlyLookupUnresolvedError);
    await expect(lookup).rejects.toThrow(
      /AWS::NoSnapshot::Type: cloudformation:DescribeType failed \(.*not authorized.*\), and cdkd's committed registry schema snapshot does not carry the type/
    );
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  it('masks the caller identity a denial quotes, in the refusal and the warning (#2319)', async () => {
    const arn = 'arn:aws:sts::123456789012:assumed-role/Deployer/session-7253';
    mockCloudFormationSend.mockRejectedValue(
      Object.assign(
        new Error(`User: ${arn} is not authorized to perform: cloudformation:DescribeType`),
        { name: 'AccessDeniedException' }
      )
    );
    const refused = await getTopLevelWriteOnlyProperties('AWS::NoSnapshot::Type').then(
      () => undefined,
      (error: unknown) => error as Error
    );
    expect(refused?.message).toContain('is not authorized');
    expect(refused?.message).not.toContain('123456789012');
    expect(refused?.message).not.toContain('session-7253');
    await getTopLevelWriteOnlyProperties('AWS::Events::Connection');
    const warned = String(mockLoggerWarn.mock.calls[0]![0]);
    expect(warned).toContain('is not authorized');
    expect(warned).not.toContain('123456789012');
  });

  it('the snapshot answer is never cached: the live answer wins once it returns', async () => {
    mockCloudFormationSend.mockRejectedValueOnce(denied()).mockResolvedValue({
      Schema: JSON.stringify({ writeOnlyProperties: ['/properties/LiveOnly'] }),
    });
    expect([...(await getTopLevelWriteOnlyProperties('AWS::Events::Connection'))]).toEqual([
      'AuthParameters',
    ]);
    // Neither variant reads the snapshot answer as a settled success.
    expect([...((await tryGetTopLevelWriteOnlyProperties('AWS::Events::Connection')) ?? [])]).toEqual([
      'LiveOnly',
    ]);
    expect([...(await getTopLevelWriteOnlyProperties('AWS::Events::Connection'))]).toEqual([
      'LiveOnly',
    ]);
    expect(mockCloudFormationSend).toHaveBeenCalledTimes(2);
  });

  it('tryGetTopLevelWriteOnlyProperties answers a failure from the snapshot too (#8015)', async () => {
    mockCloudFormationSend.mockRejectedValue(throttlingError());
    expect([...((await tryGetTopLevelWriteOnlyProperties('AWS::Events::Connection')) ?? [])]).toEqual([
      'AuthParameters',
    ]);
    // Only a type the snapshot lacks stays unknown.
    expect(await tryGetTopLevelWriteOnlyProperties('AWS::NoSnapshot::Type')).toBeUndefined();
  });

  it('the live-only variant answers undefined on a failure, for drift --revert to re-ask (#7240)', async () => {
    mockCloudFormationSend.mockRejectedValue(denied());
    expect(await tryGetLiveTopLevelWriteOnlyProperties('AWS::Events::Connection')).toBeUndefined();
  });

  it('getSettledWriteOnlyPropertyPaths and the unreadable create-only keys read the snapshot until a lookup settles', async () => {
    mockCloudFormationSend.mockRejectedValue(throttlingError());
    await getTopLevelWriteOnlyProperties('AWS::Pipes::Pipe');
    expect(getSettledWriteOnlyPropertyPaths('AWS::Events::Connection')).toContainEqual([
      'AuthParameters',
      'BasicAuthParameters',
      'Password',
    ]);
    // A Kinesis-source pipe's SourceParameters holds a create-only path
    // overlapping a write-only one: the update must not re-add it (#4416).
    expect([
      ...getTopLevelKeysHoldingUnreadableCreateOnly('AWS::Pipes::Pipe', {
        SourceParameters: { KinesisStreamParameters: { StartingPosition: 'LATEST' } },
      }),
    ]).toEqual(['SourceParameters']);
    expect([
      ...getTopLevelKeysHoldingUnreadableCreateOnly('AWS::Pipes::Pipe', {
        SourceParameters: { SqsQueueParameters: { BatchSize: 1 } },
      }),
    ]).toEqual([]);
  });

  it('every snapshot type with a write-only path answers a failed lookup with exactly its top-level names', async () => {
    // The class over the snapshot's whole input space, not two known types.
    // A type cdkd never provisions answers none without any lookup
    // (`hasNoRegistrySchema`: `AWS::CDK::Metadata`, now in the registry too).
    const withWriteOnly = [...WRITE_ONLY_PATHS_SNAPSHOT].filter(
      ([type, paths]) => paths.length > 0 && !hasNoRegistrySchema(type)
    );
    expect(withWriteOnly.length).toBeGreaterThan(400);
    mockCloudFormationSend.mockRejectedValue(denied());
    const wrong: string[] = [];
    for (const [type, paths] of withWriteOnly) {
      const names = await getTopLevelWriteOnlyProperties(type);
      const want = [...new Set(paths.map((p) => p[0]!))].sort();
      if (JSON.stringify([...names].sort()) !== JSON.stringify(want)) wrong.push(type);
    }
    expect(wrong).toEqual([]);
  });
});
