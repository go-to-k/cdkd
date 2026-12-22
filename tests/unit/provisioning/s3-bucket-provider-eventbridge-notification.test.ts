import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetBucketNotificationConfigurationCommand,
  PutBucketNotificationConfigurationCommand,
} from '@aws-sdk/client-s3';

const { mockSend, childLogger } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  },
}));

vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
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

import { NoSuchBucket } from '@aws-sdk/client-s3';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';

/**
 * The us-east-1 pre-flight must find no bucket: an existing one under an explicit BucketName is
 * refused.
 */
function sendAnsweringNoBucket(cmd: unknown): Promise<unknown> {
  if ((cmd as { constructor: { name: string } }).constructor.name === 'GetBucketLocationCommand') {
    return Promise.reject(
      new NoSuchBucket({
        message: 'The specified bucket does not exist',
        $metadata: { httpStatusCode: 404 },
      })
    );
  }
  return Promise.resolve({});
}

const BUCKET_NAME = 'my-bucket';
const RESOURCE_TYPE = 'AWS::S3::Bucket';

describe('S3 NotificationConfiguration.EventBridgeConfiguration (issue #1430)', () => {
  let provider: S3BucketProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    childLogger.child.mockReturnValue(childLogger);
    provider = new S3BucketProvider();
    mockSend.mockImplementation(sendAnsweringNoBucket);
  });

  describe('write side: EventBridgeEnabled -> SDK block presence', () => {
    const putNotification = async (
      eventBridgeConfiguration: unknown
    ): Promise<Record<string, unknown>> => {
      await provider.update(
        'L',
        BUCKET_NAME,
        RESOURCE_TYPE,
        {
          BucketName: BUCKET_NAME,
          NotificationConfiguration: { EventBridgeConfiguration: eventBridgeConfiguration },
        },
        { BucketName: BUCKET_NAME }
      );
      const call = mockSend.mock.calls
        .map((c) => c[0])
        .find((c) => c instanceof PutBucketNotificationConfigurationCommand);
      expect(call).toBeDefined();
      return (call as PutBucketNotificationConfigurationCommand).input
        .NotificationConfiguration as Record<string, unknown>;
    };

    it('emits the empty SDK block for EventBridgeEnabled: true', async () => {
      const cfg = await putNotification({ EventBridgeEnabled: true });
      expect(cfg.EventBridgeConfiguration).toEqual({});
    });

    it('OMITS the block for EventBridgeEnabled: false (pre-fix it enabled delivery)', async () => {
      const cfg = await putNotification({ EventBridgeEnabled: false });
      expect(cfg.EventBridgeConfiguration).toBeUndefined();
    });

    it('OMITS the block for the stringly-typed CFn "false"', async () => {
      const cfg = await putNotification({ EventBridgeEnabled: 'false' });
      expect(cfg.EventBridgeConfiguration).toBeUndefined();
    });

    it.each(['True', 'TRUE'])('emits the block for the case-variant "%s"', async (value) => {
      const cfg = await putNotification({ EventBridgeEnabled: value });
      expect(cfg.EventBridgeConfiguration).toEqual({});
    });

    it.each(['False', 'FALSE'])('OMITS the block for the case-variant "%s"', async (value) => {
      const cfg = await putNotification({ EventBridgeEnabled: value });
      expect(cfg.EventBridgeConfiguration).toBeUndefined();
    });

    it('reads a null block as OMITTED rather than enabling delivery', async () => {
      const cfg = await putNotification(null);
      expect(cfg.EventBridgeConfiguration).toBeUndefined();
    });

    it('leaves sibling Topic configurations untouched when EventBridge is false', async () => {
      await provider.update(
        'L',
        BUCKET_NAME,
        RESOURCE_TYPE,
        {
          BucketName: BUCKET_NAME,
          NotificationConfiguration: {
            EventBridgeConfiguration: { EventBridgeEnabled: false },
            TopicConfigurations: [{ Topic: 'arn:aws:sns:us-east-1:1:t', Event: 's3:ObjectCreated:*' }],
          },
        },
        { BucketName: BUCKET_NAME }
      );
      const call = mockSend.mock.calls
        .map((c) => c[0])
        .find((c) => c instanceof PutBucketNotificationConfigurationCommand);
      const cfg = (call as PutBucketNotificationConfigurationCommand).input
        .NotificationConfiguration as Record<string, unknown>;
      expect(cfg.EventBridgeConfiguration).toBeUndefined();
      expect(cfg.TopicConfigurations).toHaveLength(1);
    });

    it('turns delivery OFF on a true -> false UPDATE flip', async () => {
      await provider.update(
        'L',
        BUCKET_NAME,
        RESOURCE_TYPE,
        {
          BucketName: BUCKET_NAME,
          NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: false } },
        },
        {
          BucketName: BUCKET_NAME,
          NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: true } },
        }
      );
      const call = mockSend.mock.calls
        .map((c) => c[0])
        .find((c) => c instanceof PutBucketNotificationConfigurationCommand);
      expect(call, 'the flip must actually issue a Put').toBeDefined();
      const cfg = (call as PutBucketNotificationConfigurationCommand).input
        .NotificationConfiguration as Record<string, unknown>;
      expect(cfg.EventBridgeConfiguration).toBeUndefined();
    });

    it('emits the block for the stringly-typed CFn "true"', async () => {
      const cfg = await putNotification({ EventBridgeEnabled: 'true' });
      expect(cfg.EventBridgeConfiguration).toEqual({});
    });

    it('keeps enable-on-presence when the boolean key is ABSENT from a declared block', async () => {
      expect((await putNotification({})).EventBridgeConfiguration).toEqual({});
    });

    it('REFUSES an unresolved intrinsic instead of enabling delivery (issue #1759)', async () => {
      await provider.update(
        'L',
        BUCKET_NAME,
        RESOURCE_TYPE,
        {
          BucketName: BUCKET_NAME,
          NotificationConfiguration: {
            EventBridgeConfiguration: { EventBridgeEnabled: { Ref: 'SomeParam' } },
            TopicConfigurations: [
              { Topic: 'arn:aws:sns:us-east-1:1:t', Event: 's3:ObjectCreated:*' },
            ],
          },
        },
        { BucketName: BUCKET_NAME },
        { replayingState: true }
      );
      expect(
        mockSend.mock.calls
          .map((c) => c[0])
          .filter((c) => c instanceof PutBucketNotificationConfigurationCommand)
      ).toHaveLength(0);
      expect(childLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('EventBridgeEnabled must be a boolean')
      );
    });

    it('THROWS the same value on a template-path create', async () => {
      await expect(
        provider.create('L', RESOURCE_TYPE, {
          BucketName: BUCKET_NAME,
          NotificationConfiguration: {
            EventBridgeConfiguration: { EventBridgeEnabled: 'yes' },
          },
        })
      ).rejects.toThrow(/EventBridgeEnabled must be a boolean/);
    });

    it('leaves the block out entirely when the CFn block is absent', async () => {
      await provider.update(
        'L',
        BUCKET_NAME,
        RESOURCE_TYPE,
        {
          BucketName: BUCKET_NAME,
          NotificationConfiguration: { TopicConfigurations: [] },
        },
        { BucketName: BUCKET_NAME }
      );
      const call = mockSend.mock.calls
        .map((c) => c[0])
        .find((c) => c instanceof PutBucketNotificationConfigurationCommand);
      const cfg = (call as PutBucketNotificationConfigurationCommand).input
        .NotificationConfiguration as Record<string, unknown>;
      expect(cfg.EventBridgeConfiguration).toBeUndefined();
    });
  });

  describe('read side: readCurrentState returns the CFn shape', () => {
    /**
     * Reads fan out through `Promise.all`, so dispatch on the command; positional
     * `mockResolvedValueOnce` cannot work.
     */
    const readNotification = async (
      eventBridgeConfiguration: Record<string, never> | undefined
    ): Promise<Record<string, unknown>> => {
      mockSend.mockImplementation((command: unknown) => {
        if (command instanceof GetBucketNotificationConfigurationCommand) {
          return Promise.resolve(
            eventBridgeConfiguration === undefined
              ? {}
              : { EventBridgeConfiguration: eventBridgeConfiguration }
          );
        }
        return Promise.resolve({});
      });
      const state = await provider.readCurrentState(BUCKET_NAME, 'L', RESOURCE_TYPE);
      return (state as Record<string, unknown>)['NotificationConfiguration'] as Record<
        string,
        unknown
      >;
    };

    it('maps the SDK empty block back to EventBridgeEnabled: true', async () => {
      const notification = await readNotification({});
      expect(notification['EventBridgeConfiguration']).toEqual({ EventBridgeEnabled: true });
    });

    it('emits EventBridgeEnabled: false when the response omits the block', async () => {
      const notification = await readNotification(undefined);
      expect(notification['EventBridgeConfiguration']).toEqual({ EventBridgeEnabled: false });
    });

    const roundTrip = async (
      notification: Record<string, unknown>
    ): Promise<Record<string, unknown>> => {
      vi.clearAllMocks();
      mockSend.mockImplementation(sendAnsweringNoBucket);
      await provider.update(
        'L',
        BUCKET_NAME,
        RESOURCE_TYPE,
        { BucketName: BUCKET_NAME, NotificationConfiguration: notification },
        { BucketName: BUCKET_NAME }
      );
      const call = mockSend.mock.calls
        .map((c) => c[0])
        .find((c) => c instanceof PutBucketNotificationConfigurationCommand);
      expect(call).toBeDefined();
      return (call as PutBucketNotificationConfigurationCommand).input
        .NotificationConfiguration as Record<string, unknown>;
    };

    it('round-trips the ENABLED shape: read output re-sends as enabled', async () => {
      const notification = await readNotification({});
      expect(await roundTrip(notification)).toMatchObject({ EventBridgeConfiguration: {} });
    });

    it('round-trips the DISABLED shape: read output must NOT re-enable delivery', async () => {
      const notification = await readNotification(undefined);
      expect(notification['EventBridgeConfiguration']).toEqual({ EventBridgeEnabled: false });
      expect((await roundTrip(notification)).EventBridgeConfiguration).toBeUndefined();
    });
  });
});
