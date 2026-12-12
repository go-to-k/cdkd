/**
 * Issue [#7594](https://github.com/go-to-k/cdkd/issues/7594): a key
 * CloudFormation ignores on `AWS::Logs::LogGroup` / `AWS::EC2::SecurityGroup`
 * (#7587), on a resource that routes through Cloud Control for ANOTHER reason
 * (a log group's SDK-unwired `ResourcePolicyDocument`, a sticky `cc-api`
 * record), was sent to Cloud Control, which refuses it. The create leaves it
 * out of the desired state and the update out of both sides of the patch,
 * warning that it will NOT reach AWS; the record keeps the template's bag.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudFormationSend = vi.fn();
const mockLiveSchema = vi.fn();
const warn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: vi.fn(async () => 'us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
    cloudWatchLogs: { send: vi.fn(async () => ({})) },
    ec2: { send: vi.fn(async () => ({})) },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: () => child,
  };
  return { getLogger: () => child };
});

// The live registry schema read is the one AWS input this fix decides on.
vi.mock('../../../src/provisioning/undeclared-properties.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  liveRegistrySchemaProperties: (type: string) => mockLiveSchema(type),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  isCfnIgnoredProperty,
  recordCfnIgnoredProperties,
  resetCfnIgnoredPropertiesForTest,
} from '../../../src/provisioning/cfn-ignored-registry.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { cfnIgnoredKeysOf } from '../../../src/provisioning/cloud-control/cfn-ignored-keys.js';
import { runInStackAwsScope } from '../../../src/utils/stack-aws-scope.js';

const LG = 'AWS::Logs::LogGroup';
const SG = 'AWS::EC2::SecurityGroup';
const TOPIC = 'AWS::SNS::Topic';
const BOGUS = 'CdkdBogus7594';
const POLICY = JSON.stringify({
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: { Service: 'delivery.logs.amazonaws.com' },
      Action: 'logs:PutLogEvents',
      Resource: '*',
    },
  ],
});
// The live log group schema's top-level keys, minus the bogus one.
const LG_LIVE = new Set([
  'LogGroupName',
  'KmsKeyId',
  'DataProtectionPolicy',
  'FieldIndexPolicies',
  'LogGroupClass',
  'RetentionInDays',
  'Tags',
  'Arn',
  'ResourcePolicyDocument',
  'DeletionProtectionEnabled',
  'BearerTokenAuthenticationEnabled',
]);

type PatchOp = { op: string; path: string; value?: unknown };

function sent(name: string): Array<{ input: Record<string, string> }> {
  return mockCloudControlSend.mock.calls
    .map((c) => c[0] as { constructor: { name: string }; input: Record<string, string> })
    .filter((cmd) => cmd.constructor.name === name);
}

function desiredState(): Record<string, unknown> {
  const creates = sent('CreateResourceCommand');
  expect(creates).toHaveLength(1);
  return JSON.parse(creates[0]!.input['DesiredState']!) as Record<string, unknown>;
}

function patchSent(): PatchOp[] {
  const updates = sent('UpdateResourceCommand');
  expect(updates).toHaveLength(1);
  return JSON.parse(updates[0]!.input['PatchDocument']!) as PatchOp[];
}

function ignoredWarns(): string[] {
  return warn.mock.calls
    .map((c) => String(c[0]))
    .filter((line) => line.includes('will NOT reach AWS'));
}

function wireCloudControl(identifier: string): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'CreateResourceCommand':
      case 'UpdateResourceCommand':
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: identifier },
        });
      case 'GetResourceCommand':
        return Promise.resolve({
          ResourceDescription: {
            Identifier: identifier,
            Properties: JSON.stringify({ LogGroupName: identifier, RetentionInDays: 3 }),
          },
        });
      default:
        return Promise.resolve({});
    }
  });
}

let provider: CloudControlProvider;

beforeEach(() => {
  vi.clearAllMocks();
  resetCfnIgnoredPropertiesForTest();
  clearWriteOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  // DescribeType for the write-only / attribute lookups: none of either.
  mockCloudFormationSend.mockResolvedValue({
    Schema: JSON.stringify({ properties: {}, writeOnlyProperties: [], readOnlyProperties: [] }),
  });
  mockLiveSchema.mockResolvedValue(LG_LIVE);
  wireCloudControl('lg-1');
  provider = new CloudControlProvider();
});

describe('Cloud Control CREATE leaves a CloudFormation-ignored key out (go-to-k/cdkd#7594)', () => {
  it('a log group routed by ResourcePolicyDocument: the pre-flight-confirmed key is not sent, and warned', async () => {
    recordCfnIgnoredProperties(LG, [BOGUS]); // what the deploy pre-flight records
    const properties = {
      LogGroupName: 'lg-1',
      RetentionInDays: 1,
      ResourcePolicyDocument: POLICY,
      [BOGUS]: 'v1',
    };

    const result = await provider.create('Lg', LG, properties);

    const state = desiredState();
    expect(Object.keys(state).sort()).toEqual([
      'LogGroupName',
      'ResourcePolicyDocument',
      'RetentionInDays',
    ]);
    // The pre-flight already confirmed it: no second live read.
    expect(mockLiveSchema).not.toHaveBeenCalled();
    const warns = ignoredWarns();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(`Lg (${LG}):`);
    expect(warns[0]).toContain(`${BOGUS} is in neither cdkd's CFn schema snapshot`);
    expect(warns[0]).toContain("this type's live CloudFormation registry schema");
    // The caller's bag (what the record is written from) keeps the key.
    expect(properties[BOGUS]).toBe('v1');
    expect(result.effectiveProperties).toBeUndefined();
    // go-to-k/cdkd#8171: the result reports what the DesiredState carried.
    expect([...(result.sentTopLevelKeys ?? [])].sort()).toEqual(Object.keys(state).sort());
  });

  it('reports no null-valued or ignored key as sent (#8171)', async () => {
    recordCfnIgnoredProperties(LG, [BOGUS]);
    const result = await provider.create('Lg', LG, {
      LogGroupName: 'lg-1',
      RetentionInDays: null,
      [BOGUS]: 'v1',
    });
    expect(result.sentTopLevelKeys).toEqual(['LogGroupName']);
    expect(Object.keys(desiredState())).toEqual(['LogGroupName']);
  });

  it('confirms an unconfirmed key against the live schema itself, once', async () => {
    await provider.create('Lg', LG, { LogGroupName: 'lg-1', [BOGUS]: 'v1' });

    expect(mockLiveSchema).toHaveBeenCalledTimes(1);
    expect(mockLiveSchema).toHaveBeenCalledWith(LG);
    expect(desiredState()).toEqual({ LogGroupName: 'lg-1' });
    expect(ignoredWarns()).toHaveLength(1);
  });

  it('sends a key the live schema HAS (published since the snapshot), with no warn', async () => {
    mockLiveSchema.mockResolvedValue(new Set([...LG_LIVE, BOGUS]));

    await provider.create('Lg', LG, { LogGroupName: 'lg-1', [BOGUS]: 'v1' });

    expect(desiredState()).toEqual({ LogGroupName: 'lg-1', [BOGUS]: 'v1' });
    expect(ignoredWarns()).toEqual([]);
  });

  it('sends the key when the live schema cannot be read (a doubt confirms nothing)', async () => {
    mockLiveSchema.mockResolvedValue(undefined);

    await provider.create('Lg', LG, { LogGroupName: 'lg-1', [BOGUS]: 'v1' });

    expect(desiredState()).toEqual({ LogGroupName: 'lg-1', [BOGUS]: 'v1' });
    expect(ignoredWarns()).toEqual([]);
  });

  it('drops it on a security group too', async () => {
    wireCloudControl('sg-1');
    mockLiveSchema.mockResolvedValue(new Set(['GroupDescription', 'GroupName', 'VpcId']));

    await provider.create('Sg', SG, { GroupDescription: 'd', [BOGUS]: 'v1' });

    expect(desiredState()).toEqual({ GroupDescription: 'd' });
    expect(ignoredWarns()).toHaveLength(1);
  });

  it('leaves every other type alone, with no live read', async () => {
    wireCloudControl('arn:aws:sns:us-east-1:123456789012:t');

    await provider.create('Topic', TOPIC, { TopicName: 't', [BOGUS]: 'v1' });

    expect(desiredState()).toEqual({ TopicName: 't', [BOGUS]: 'v1' });
    expect(mockLiveSchema).not.toHaveBeenCalled();
    expect(ignoredWarns()).toEqual([]);
  });

  it('makes no live read for a bag with no unrecognized key', async () => {
    await provider.create('Lg', LG, { LogGroupName: 'lg-1', ResourcePolicyDocument: POLICY });

    expect(mockLiveSchema).not.toHaveBeenCalled();
    expect(desiredState()).toEqual({ LogGroupName: 'lg-1', ResourcePolicyDocument: POLICY });
  });
});

describe('Cloud Control UPDATE leaves it out of both patch sides (go-to-k/cdkd#7594)', () => {
  it('an ADDED key beside a real change: only the real change is patched, warned', async () => {
    recordCfnIgnoredProperties(LG, [BOGUS]);

    const result = await provider.update(
      'Lg',
      'lg-1',
      LG,
      { LogGroupName: 'lg-1', RetentionInDays: 3, [BOGUS]: 'v1' },
      { LogGroupName: 'lg-1', RetentionInDays: 1 }
    );

    expect(patchSent()).toEqual([{ op: 'add', path: '/RetentionInDays', value: 3 }]);
    expect(ignoredWarns()).toHaveLength(1);
    expect(result.effectiveProperties).toBeUndefined();
    // go-to-k/cdkd#8171: only the patch's written keys count as sent.
    expect(result.sentTopLevelKeys).toEqual(['RetentionInDays']);
  });

  it('a CHANGED key alone sends no update at all', async () => {
    recordCfnIgnoredProperties(LG, [BOGUS]);

    const result = await provider.update(
      'Lg',
      'lg-1',
      LG,
      { LogGroupName: 'lg-1', [BOGUS]: 'v2' },
      { LogGroupName: 'lg-1', [BOGUS]: 'v1' }
    );

    expect(sent('UpdateResourceCommand')).toEqual([]);
    expect(result.sentNothing).toBe(true);
  });

  it('a REMOVED key (only the record holds it) is confirmed live and never patched', async () => {
    // A key absent from the template never reaches the pre-flight.
    const result = await provider.update(
      'Lg',
      'lg-1',
      LG,
      { LogGroupName: 'lg-1', RetentionInDays: 3 },
      { LogGroupName: 'lg-1', RetentionInDays: 1, [BOGUS]: 'v1' }
    );

    expect(mockLiveSchema).toHaveBeenCalledTimes(1);
    expect(patchSent()).toEqual([{ op: 'add', path: '/RetentionInDays', value: 3 }]);
    // Nothing of the template's reaches AWS unsent: no warn.
    expect(ignoredWarns()).toEqual([]);
    expect(result.effectiveProperties).toBeUndefined();
  });

  it('a sticky cc-api record holding the key UNCHANGED, beside a real change', async () => {
    // Unchanged, so the pre-flight never confirmed it.
    await provider.update(
      'Lg',
      'lg-1',
      LG,
      { LogGroupName: 'lg-1', RetentionInDays: 3, [BOGUS]: 'v1' },
      { LogGroupName: 'lg-1', RetentionInDays: 1, [BOGUS]: 'v1' }
    );

    expect(patchSent()).toEqual([{ op: 'add', path: '/RetentionInDays', value: 3 }]);
    expect(ignoredWarns()).toHaveLength(1);
  });

  it('patches a key the live schema HAS like any other', async () => {
    mockLiveSchema.mockResolvedValue(new Set([...LG_LIVE, BOGUS]));

    await provider.update(
      'Lg',
      'lg-1',
      LG,
      { LogGroupName: 'lg-1', [BOGUS]: 'v2' },
      { LogGroupName: 'lg-1', [BOGUS]: 'v1' }
    );

    expect(patchSent()).toEqual([{ op: 'add', path: `/${BOGUS}`, value: 'v2' }]);
    expect(ignoredWarns()).toEqual([]);
  });
});

describe('cfnIgnoredKeysOf (go-to-k/cdkd#7594)', () => {
  it('skips read-only keys (the live schema lists them) without a read', async () => {
    const keys = await cfnIgnoredKeysOf(LG, [{ LogGroupName: 'x', Arn: 'arn' }]);
    expect([...keys]).toEqual([]);
    expect(mockLiveSchema).not.toHaveBeenCalled();
  });

  it('asks no more about a key the live schema already answered it HAS', async () => {
    mockLiveSchema.mockResolvedValue(new Set([...LG_LIVE, BOGUS]));
    expect([...(await cfnIgnoredKeysOf(LG, [{ [BOGUS]: 'v1' }]))]).toEqual([]);
    expect([...(await cfnIgnoredKeysOf(LG, [{ [BOGUS]: 'v2' }]))]).toEqual([]);
    expect(mockLiveSchema).toHaveBeenCalledTimes(1);
  });

  it('reads the live schema once for several unconfirmed keys across both bags', async () => {
    const keys = await cfnIgnoredKeysOf(LG, [{ A1: 1 }, { B1: 2 }]);
    expect([...keys].sort()).toEqual(['A1', 'B1']);
    expect(mockLiveSchema).toHaveBeenCalledTimes(1);
  });

  it('a key confirmed in another region is re-checked in this one', async () => {
    const inRegion = <T>(region: string, fn: () => T): T =>
      runInStackAwsScope({ region } as Parameters<typeof runInStackAwsScope>[0], fn);
    await inRegion('eu-west-1', async () => {
      recordCfnIgnoredProperties(LG, [BOGUS]);
    });
    mockLiveSchema.mockResolvedValue(new Set([...LG_LIVE, BOGUS]));
    const keys = await inRegion('us-east-1', () =>
      cfnIgnoredKeysOf(LG, [{ [BOGUS]: 'v1' }])
    );
    expect([...keys]).toEqual([]);
    expect(mockLiveSchema).toHaveBeenCalledTimes(1);
    expect(
      await inRegion('eu-west-1', async () => isCfnIgnoredProperty(LG, BOGUS))
    ).toBe(true);
  });
});
