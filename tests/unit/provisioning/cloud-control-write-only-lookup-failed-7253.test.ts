import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudControlConfigRegion = vi.fn();
const mockCloudFormationSend = vi.fn();
const mockWarn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: mockCloudControlConfigRegion },
    },
    // Every DescribeType: write-only, read-only and create-only resolution.
    cloudFormation: { send: mockCloudFormationSend },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockWarn,
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { ...child, child: () => child };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { describeTypeRetryDelays } from '../../../src/provisioning/describe-type.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

/**
 * go-to-k/cdkd#7253 (recurrence of #1236): `CloudControlProvider.update` read
 * a failed write-only lookup as "no write-only properties" and sent the
 * minimal patch. Cloud Control applies it to a read model holding no
 * write-only value, so a BASIC EventBridge connection's `Description`-only
 * update was refused for its missing `Password` (measured, #7240) and a
 * rotation schedule's `RotateImmediatelyOnUpdate` took the handler default
 * (#6498). Now a failed lookup answers from cdkd's committed registry
 * snapshot, and a type the snapshot lacks is refused before any Cloud Control
 * call. One case per lookup outcome.
 */

type PatchOp = { op: string; path: string; value?: unknown };

function wireUpdateSuccess(): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'UpdateResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-update' } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'id-1' } });
    }
    return Promise.resolve({});
  });
}

function sentPatch(): PatchOp[] {
  const call = mockCloudControlSend.mock.calls.find(
    (c) => c[0]?.constructor?.name === 'UpdateResourceCommand'
  );
  expect(call).toBeDefined();
  return JSON.parse(
    (call![0] as { input: { PatchDocument: string } }).input.PatchDocument
  ) as PatchOp[];
}

function throttled(): Error {
  return Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
}

const CONNECTION = 'AWS::Events::Connection';
const AUTH = { BasicAuthParameters: { Username: 'u', Password: 'pw-7253' } };
const previousConnection = { AuthorizationType: 'BASIC', Description: 'v1', AuthParameters: AUTH };
const desiredConnection = { ...previousConnection, Description: 'v2' };

describe('CloudControlProvider update when the write-only lookup fails (go-to-k/cdkd#7253)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCloudFormationSend.mockReset();
    clearWriteOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    describeTypeRetryDelays.sleep = async () => {};
    wireUpdateSuccess();
    provider = new CloudControlProvider();
  });
  afterEach(() => {
    delete describeTypeRetryDelays.sleep;
  });

  it('live ok: the live write-only names re-add AuthParameters', async () => {
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        writeOnlyProperties: ['/properties/AuthParameters/BasicAuthParameters/Password'],
      }),
    });
    await provider.update('Conn', 'conn-1', CONNECTION, desiredConnection, previousConnection);
    expect(sentPatch()).toContainEqual({ op: 'add', path: '/AuthParameters', value: AUTH });
  });

  it('failed + in the snapshot: a throttled-out lookup still re-adds AuthParameters', async () => {
    mockCloudFormationSend.mockRejectedValue(throttled());
    await provider.update('Conn', 'conn-1', CONNECTION, desiredConnection, previousConnection);
    const patch = sentPatch();
    expect(patch).toContainEqual({ op: 'add', path: '/AuthParameters', value: AUTH });
    expect(patch).toContainEqual({ op: 'replace', path: '/Description', value: 'v2' });
    expect(
      mockWarn.mock.calls.some((c) =>
        String(c[0]).includes("Using cdkd's committed registry schema snapshot instead")
      )
    ).toBe(true);
  });

  it('failed + in the snapshot: a wholly write-only key keeps its template value (#6498)', async () => {
    mockCloudFormationSend.mockRejectedValue(
      Object.assign(new Error('not authorized to perform cloudformation:DescribeType'), {
        name: 'AccessDeniedException',
      })
    );
    const previous = {
      SecretId: 'arn:secret',
      RotateImmediatelyOnUpdate: false,
      RotationRules: { ScheduleExpression: 'rate(10 days)' },
    };
    const desired = { ...previous, RotationRules: { ScheduleExpression: 'rate(20 days)' } };
    await provider.update(
      'Schedule',
      'arn:secret',
      'AWS::SecretsManager::RotationSchedule',
      desired,
      previous
    );
    expect(sentPatch()).toContainEqual({
      op: 'add',
      path: '/RotateImmediatelyOnUpdate',
      value: false,
    });
  });

  it('failed + in the snapshot: an unchanged Kinesis-source SourceParameters is not re-added (#4416)', async () => {
    mockCloudFormationSend.mockRejectedValue(throttled());
    const source = { KinesisStreamParameters: { StartingPosition: 'LATEST' } };
    const previous = { Source: 'arn:stream', Target: 'arn:q', SourceParameters: source, Description: 'a' };
    await provider.update('Pipe', 'pipe-1', 'AWS::Pipes::Pipe', { ...previous, Description: 'b' }, previous);
    expect(sentPatch().map((op) => op.path)).not.toContain('/SourceParameters');
  });

  it('failed + absent from the snapshot: refused, non-retryable, before any Cloud Control call', async () => {
    mockCloudFormationSend.mockRejectedValue(throttled());
    const refused = await provider
      .update('Thing', 'thing-1', 'AWS::NoSnapshot::Thing', { A: 'v2' }, { A: 'v1' })
      .then(
        () => undefined,
        (error: unknown) => error
      );
    expect(refused).toBeInstanceOf(ProvisioningError);
    expect(isMarkedNonRetryable(refused)).toBe(true);
    const message = (refused as Error).message;
    expect(message).toContain('Refusing to update Thing (AWS::NoSnapshot::Thing)');
    expect(message).toContain('Rate exceeded');
    expect(message).toContain("committed registry schema snapshot does not carry the type");
    expect(message).toContain('Grant cloudformation:DescribeType');
    expect(mockCloudControlSend).not.toHaveBeenCalled();
  });

  it('an --aws-emulator registry miss is not refused (kept from #6249)', async () => {
    const { setAwsEndpointOverrideSource } = await import(
      '../../../src/utils/aws-client-defaults.js'
    );
    setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9497' }));
    try {
      mockCloudFormationSend.mockRejectedValue(
        Object.assign(new Error("The type 'AWS::NoSnapshot::Thing' cannot be found."), {
          name: 'TypeNotFoundException',
        })
      );
      await provider.update('Thing', 'thing-1', 'AWS::NoSnapshot::Thing', { A: 'v2' }, { A: 'v1' });
      expect(sentPatch()).toEqual([{ op: 'replace', path: '/A', value: 'v2' }]);
    } finally {
      setAwsEndpointOverrideSource(undefined);
    }
  });
});
