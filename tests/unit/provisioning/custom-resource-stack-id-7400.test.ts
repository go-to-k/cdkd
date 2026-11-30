import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#7400, provider half: the request `StackId` the caller hands
// (`CreateContext.customResourceStackId`, `UpdateContext` /
// `DeleteContext.recordedCustomResourceStackId`) is what the handler receives
// on every operation. Only its ABSENCE — a record an earlier cdkd created —
// falls back to the legacy per-logical-id value, which two stacks sharing a
// logical id share (CDK's S3 notifications handler deletes every
// configuration under `<StackId>-`).
const mockLambdaSend = vi.fn();
const mockS3Send = vi.fn();
const mockStsSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockLambdaSend },
    sns: { send: vi.fn() },
    s3: { send: mockS3Send },
    sts: { send: mockStsSend },
    configuredRegion: 'us-east-1',
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: () => Promise.resolve('https://s3.example.com/presigned-url'),
}));

import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { disarmInterruptWatchForTests } from '../../../src/provisioning/interrupt-watch.js';

const SERVICE_TOKEN = 'arn:aws:lambda:us-east-1:111122223333:function:Handler';
const LEGACY = 'arn:aws:cloudformation:us-east-1:111122223333:stack/cdkd-Ext/cdkd';
const STACK_A = 'arn:aws:cloudformation:us-east-1:111122223333:stack/StackA/0a1b2c3d';
const STACK_B = 'arn:aws:cloudformation:us-east-1:111122223333:stack/StackB/4e5f6a7b';

function sentStackIds(): unknown[] {
  return mockLambdaSend.mock.calls
    .map((call) => call[0] as { constructor: { name: string }; input?: { Payload?: string } })
    .filter((cmd) => cmd.constructor.name === 'InvokeCommand')
    .map((cmd) => (JSON.parse(String(cmd.input?.Payload)) as Record<string, unknown>)['StackId']);
}

describe('CustomResourceProvider request StackId (#7400)', () => {
  const originalRegion = process.env['AWS_REGION'];

  beforeEach(() => {
    resetAccountInfoCache();
    process.env['AWS_REGION'] = 'us-east-1';
    mockStsSend.mockImplementation(() => Promise.resolve({ Account: '111122223333' }));
    mockS3Send.mockImplementation(() => Promise.resolve({}));
    mockLambdaSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      Promise.resolve(
        cmd.constructor.name === 'InvokeCommand'
          ? {
              Payload: Buffer.from(
                JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'phys', Data: {} })
              ),
            }
          : { Configuration: { State: 'Active', LastUpdateStatus: 'Successful' } }
      )
    );
  });

  afterEach(() => {
    disarmInterruptWatchForTests();
    if (originalRegion === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = originalRegion;
  });

  it('two stacks creating the same logical id send their OWN StackIds', async () => {
    const provider = new CustomResourceProvider({ responseBucket: 'b' });
    const props = { ServiceToken: SERVICE_TOKEN };
    await provider.create('Ext', 'Custom::S3BucketNotifications', props, {
      customResourceStackId: STACK_A,
    });
    await provider.create('Ext', 'Custom::S3BucketNotifications', props, {
      customResourceStackId: STACK_B,
    });
    expect(sentStackIds()).toEqual([STACK_A, STACK_B]);
  });

  it('update and delete send the RECORDED value', async () => {
    const provider = new CustomResourceProvider({ responseBucket: 'b' });
    const props = { ServiceToken: SERVICE_TOKEN };
    await provider.update('Ext', 'phys', 'Custom::S3BucketNotifications', props, props, {
      recordedCustomResourceStackId: STACK_A,
    });
    await provider.delete('Ext', 'phys', 'Custom::S3BucketNotifications', props, {
      recordedCustomResourceStackId: STACK_A,
    });
    expect(sentStackIds()).toEqual([STACK_A, STACK_A]);
  });

  it('a record an earlier cdkd wrote (no value, or a malformed one) keeps the legacy StackId', async () => {
    const provider = new CustomResourceProvider({ responseBucket: 'b' });
    const props = { ServiceToken: SERVICE_TOKEN };
    await provider.update('Ext', 'phys', 'Custom::S3BucketNotifications', props, props, {});
    await provider.delete('Ext', 'phys', 'Custom::S3BucketNotifications', props, {
      recordedCustomResourceStackId: 42 as never,
    });
    await provider.create('Ext', 'Custom::S3BucketNotifications', props, {
      customResourceStackId: '',
    });
    expect(sentStackIds()).toEqual([LEGACY, LEGACY, LEGACY]);
  });
});
