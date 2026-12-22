import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  PutBucketVersioningCommand,
  PutBucketLoggingCommand,
  PutBucketInventoryConfigurationCommand,
} from '@aws-sdk/client-s3';

const mockSend = vi.fn();

// CreateBucket uses its own S3Client; forward it to the shared double.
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

import { NoSuchBucket } from '@aws-sdk/client-s3';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { getLogger } from '../../../src/utils/logger.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

/**
 * GetBucketLocation must find no bucket: an explicit BucketName found there is refused as already
 * held.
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

const childLogger = (
  getLogger() as unknown as { child: () => { warn: ReturnType<typeof vi.fn> } }
).child();

const BUCKET_NAME = 'my-bucket';

describe('S3 FIELD-level reads downgrade on a state replay (issue #1605)', () => {
  let provider: S3BucketProvider;

  beforeEach(() => {
    // mockReset, not just clearAllMocks, which leaves queued mockResolvedValueOnce values.
    mockSend.mockReset();
    vi.clearAllMocks();
    mockSend.mockImplementation(sendAnsweringNoBucket);
    provider = new S3BucketProvider();
  });

  function callsOf(cmdClass: new (...args: never[]) => unknown): { input: unknown }[] {
    return mockSend.mock.calls
      .filter((c) => c[0] instanceof cmdClass)
      .map((c) => c[0] as { input: unknown });
  }

  function warnings(): string {
    return childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
  }

  const base = { BucketName: BUCKET_NAME };
  // replayingState is required: the template path refuses these values instead of warning.
  const update = (next: Record<string, unknown>, prev: Record<string, unknown>) =>
    provider.update('L', BUCKET_NAME, 'AWS::S3::Bucket', next, prev, { replayingState: true });
  const templateUpdate = (
    next: Record<string, unknown>,
    prev: Record<string, unknown>,
    context?: Record<string, unknown>
  ) => provider.update('L', BUCKET_NAME, 'AWS::S3::Bucket', next, prev, context);
  const revertUpdate = (next: Record<string, unknown>, prev: Record<string, unknown>) =>
    provider.update('L', BUCKET_NAME, 'AWS::S3::Bucket', next, prev, {
      desiredFromAwsReadback: true,
    });
  const replayCreate = (props: Record<string, unknown>) =>
    provider.create('L', 'AWS::S3::Bucket', { BucketName: BUCKET_NAME, ...props }, {
      replayingState: true,
    });
  const templateCreate = (props: Record<string, unknown>) =>
    provider.create('L', 'AWS::S3::Bucket', { BucketName: BUCKET_NAME, ...props });

  describe('a TEMPLATE-path update refuses before any call; the state-borne callers warn', () => {
    const enabled = { ...base, VersioningConfiguration: { Status: 'Enabled' } };
    const logging = { ...base, LoggingConfiguration: { DestinationBucketName: 'logs' } };

    it.each([
      ['no context', undefined],
      ['both flags false', { replayingState: false, desiredFromAwsReadback: false }],
    ])('versioning: a malformed Status is REFUSED (%s), with NO call issued', async (_l, ctx) => {
      const error = await templateUpdate(
        { ...base, VersioningConfiguration: 42 as never },
        enabled,
        ctx
      ).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ProvisioningError);
      expect((error as Error).message).toMatch(
        /^AWS::S3::Bucket VersioningConfiguration must be an object/
      );
      expect((error as Error).message).toContain('Nothing was applied to bucket');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each([
      ['an unresolved Fn::If', { 'Fn::If': ['C', { Status: 'Enabled' }, { Status: 'Suspended' }] }],
      ['the string container', 'Enabled'],
    ])('versioning: %s is REFUSED on the template path, with NO call issued', async (_l, v) => {
      const error = await templateUpdate(
        { ...base, VersioningConfiguration: v as never },
        enabled
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProvisioningError);
      expect((error as Error).message).toMatch(/VersioningConfiguration must be an object/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each([
      ['destination', { DestinationBucketName: 7 }, /DestinationBucketName must be a non-empty/],
      ['prefix', { DestinationBucketName: 'logs', LogFilePrefix: {} }, /LogFilePrefix must be a/],
    ])('logging: a malformed %s is REFUSED, with NO call issued', async (_l, block, pattern) => {
      const error = await templateUpdate(
        { ...base, LoggingConfiguration: block as never },
        logging
      ).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ProvisioningError);
      expect((error as Error).message).toMatch(pattern);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('versioning: `cdkd drift --revert` keeps the warn-and-skip', async () => {
      await revertUpdate({ ...base, VersioningConfiguration: 42 as never }, enabled);
      expect(callsOf(PutBucketVersioningCommand)).toHaveLength(0);
      expect(warnings()).toMatch(/neither enabling nor suspending it/);
    });

    it('logging: `cdkd drift --revert` keeps the warn-and-skip', async () => {
      await revertUpdate(
        { ...base, LoggingConfiguration: { DestinationBucketName: 7 } as never },
        logging
      );
      expect(callsOf(PutBucketLoggingCommand)).toHaveLength(0);
      expect(warnings()).toMatch(/rather than clearing access logging/);
    });

    it('does NOT refuse an UNCHANGED malformed value — nothing is pending for it', async () => {
      const malformed = {
        ...base,
        VersioningConfiguration: 42 as never,
        LoggingConfiguration: { DestinationBucketName: 7 } as never,
      };
      await expect(templateUpdate(malformed, malformed)).resolves.toBeDefined();
      expect(callsOf(PutBucketVersioningCommand)).toHaveLength(0);
      expect(callsOf(PutBucketLoggingCommand)).toHaveLength(0);
    });

    it('does NOT refuse a BLANK LogFilePrefix on the template path', async () => {
      await templateUpdate(
        { ...base, LoggingConfiguration: { DestinationBucketName: 'logs', LogFilePrefix: '' } },
        base
      );
      const calls = callsOf(PutBucketLoggingCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input).toMatchObject({
        BucketLoggingStatus: { LoggingEnabled: { TargetBucket: 'logs', TargetPrefix: '' } },
      });
    });

    it('does NOT refuse an unrecognized Status on the template path — AWS answers it', async () => {
      await templateUpdate({ ...base, VersioningConfiguration: { Status: 'Enabling' } }, base);
      expect(callsOf(PutBucketVersioningCommand)).toHaveLength(1);
    });

    it('REFUSES a present-but-blank Status on the template path (the Suspended fallback)', async () => {
      const error = await templateUpdate(
        { ...base, VersioningConfiguration: { Status: '' } },
        enabled
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProvisioningError);
      expect((error as Error).message).toMatch(/VersioningConfiguration\.Status must be a non-empty/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('still checks logging when versioning ALSO changed, validly, in the same deploy', async () => {
      const error = await templateUpdate(
        {
          ...base,
          VersioningConfiguration: { Status: 'Suspended' },
          LoggingConfiguration: { DestinationBucketName: 7 } as never,
        },
        { ...enabled, LoggingConfiguration: { DestinationBucketName: 'logs' } }
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProvisioningError);
      expect((error as Error).message).toMatch(/DestinationBucketName must be a non-empty/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('does NOT refuse a logging REMOVAL, which is the legitimate clear', async () => {
      await templateUpdate(base, logging);
      const calls = callsOf(PutBucketLoggingCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input).toMatchObject({ BucketLoggingStatus: {} });
    });
  });

  describe('versioning Status', () => {
    it('a REPLAY create warns and issues no PutBucketVersioning instead of throwing', async () => {
      await replayCreate({ VersioningConfiguration: 'Enabled' as never });
      expect(callsOf(PutBucketVersioningCommand)).toHaveLength(0);
      expect(warnings()).toMatch(/VersioningConfiguration must be an object/);
      expect(warnings()).toMatch(/replayed create it means the bucket is left unversioned/);
    });

    it('names the Suspended default as the thing it is REFUSING to apply', async () => {
      await replayCreate({ VersioningConfiguration: { Status: null } as never });
      expect(warnings()).toMatch(/would turn object versioning OFF/);
    });

    it('a TEMPLATE create still REFUSES — the value is actionable there', async () => {
      await expect(templateCreate({ VersioningConfiguration: 'Enabled' as never })).rejects.toThrow(
        /VersioningConfiguration must be an object/
      );
      expect(callsOf(PutBucketVersioningCommand)).toHaveLength(0);
    });

    it('an UPDATE skips BOTH arms, so a malformed record cannot reach the SUSPEND branch', async () => {
      await update({ ...base, VersioningConfiguration: 42 as never }, {
        ...base,
        VersioningConfiguration: { Status: 'Enabled' },
      });
      expect(callsOf(PutBucketVersioningCommand)).toHaveLength(0);
      expect(warnings()).toMatch(/neither enabling nor suspending it/);
    });

    it('a WELL-FORMED value is unaffected on both paths', async () => {
      await replayCreate({ VersioningConfiguration: { Status: 'Enabled' } });
      expect(callsOf(PutBucketVersioningCommand)).toHaveLength(1);
      expect(warnings()).not.toMatch(/VersioningConfiguration/);
    });

    it('an UNRECOGNIZED status still reaches AWS rather than being skipped', async () => {
      await update({ ...base, VersioningConfiguration: { Status: 'Enabling' } }, base);
      const calls = callsOf(PutBucketVersioningCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input).toMatchObject({
        VersioningConfiguration: { Status: 'Enabling' },
      });
    });
  });

  describe('logging destination + prefix', () => {
    it('a REPLAY create warns and skips the block instead of throwing', async () => {
      await replayCreate({ LoggingConfiguration: 'my-log-bucket' as never });
      expect(callsOf(PutBucketLoggingCommand)).toHaveLength(0);
      expect(warnings()).toMatch(/LoggingConfiguration must be an object/);
      expect(warnings()).toMatch(/Skipping the logging configuration/);
    });

    it('does NOT take the CLEARING branch, which is what the default would do', async () => {
      await update(
        { ...base, LoggingConfiguration: { DestinationBucketName: 7 } as never },
        { ...base, LoggingConfiguration: { DestinationBucketName: 'logs' } }
      );
      expect(callsOf(PutBucketLoggingCommand)).toHaveLength(0);
      expect(warnings()).toMatch(/rather than clearing access logging/);
    });

    it('refuses a malformed LogFilePrefix too, not only the destination', async () => {
      await update(
        {
          ...base,
          LoggingConfiguration: { DestinationBucketName: 'logs', LogFilePrefix: {} } as never,
        },
        { ...base, LoggingConfiguration: { DestinationBucketName: 'logs' } }
      );
      expect(callsOf(PutBucketLoggingCommand)).toHaveLength(0);
      expect(warnings()).toMatch(/LogFilePrefix must be a non-empty string/);
    });

    it('keeps a BLANK LogFilePrefix, which legitimately means "no prefix"', async () => {
      await update(
        { ...base, LoggingConfiguration: { DestinationBucketName: 'logs', LogFilePrefix: '' } },
        base
      );
      const calls = callsOf(PutBucketLoggingCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input).toMatchObject({
        BucketLoggingStatus: { LoggingEnabled: { TargetBucket: 'logs', TargetPrefix: '' } },
      });
    });

    it('a TEMPLATE create still REFUSES', async () => {
      await expect(templateCreate({ LoggingConfiguration: 'my-log-bucket' as never })).rejects
        .toThrow(/LoggingConfiguration must be an object/);
    });

    it('a REPLAY create refuses a malformed LogFilePrefix INSIDE the applier', async () => {
      await replayCreate({
        LoggingConfiguration: { DestinationBucketName: 'logs', LogFilePrefix: 7 } as never,
      });
      expect(callsOf(PutBucketLoggingCommand)).toHaveLength(0);
      expect(warnings()).toMatch(/LogFilePrefix must be a non-empty string/);
    });

    it('a REPLAY create with a WELL-FORMED config still issues its Put', async () => {
      await replayCreate({
        LoggingConfiguration: { DestinationBucketName: 'logs', LogFilePrefix: 'access/' },
      });
      const calls = callsOf(PutBucketLoggingCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input).toMatchObject({
        BucketLoggingStatus: { LoggingEnabled: { TargetBucket: 'logs', TargetPrefix: 'access/' } },
      });
    });

    it('an ABSENT config still CLEARS — the legitimate removal is untouched', async () => {
      await update(base, { ...base, LoggingConfiguration: { DestinationBucketName: 'logs' } });
      const calls = callsOf(PutBucketLoggingCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input).toMatchObject({ BucketLoggingStatus: {} });
    });
  });

  // Warn rows need replayingState: the template path refuses these values before any call.
  describe('inventory ScheduleFrequency / Schedule.Frequency', () => {
    const inventoryItem = (extra: Record<string, unknown>) => ({
      Id: 'inv1',
      Enabled: true,
      IncludedObjectVersions: 'All',
      Destination: { BucketArn: 'arn:aws:s3:::dest', Format: 'CSV' },
      ...extra,
    });

    it('falls through to Schedule.Frequency when the FIRST source is malformed', async () => {
      await update(
        {
          ...base,
          InventoryConfigurations: [
            inventoryItem({ ScheduleFrequency: {}, Schedule: { Frequency: 'Daily' } }),
          ],
        },
        base
      );
      const calls = callsOf(PutBucketInventoryConfigurationCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input).toMatchObject({
        InventoryConfiguration: { Schedule: { Frequency: 'Daily' } },
      });
      expect(warnings()).toMatch(/Falling back to Schedule\.Frequency/);
    });

    it('SKIPS the item when the second source is ABSENT — the shape real records have', async () => {
      await update(
        { ...base, InventoryConfigurations: [inventoryItem({ ScheduleFrequency: {} })] },
        base
      );
      expect(callsOf(PutBucketInventoryConfigurationCommand)).toHaveLength(0);
      expect(warnings()).toMatch(/no Schedule\.Frequency to fall back to/);
      expect(warnings()).not.toMatch(/Falling back to Schedule\.Frequency/);
    });

    it('SKIPS the item when BOTH sources are unusable, rather than inventing Weekly', async () => {
      await update(
        {
          ...base,
          InventoryConfigurations: [inventoryItem({ ScheduleFrequency: {}, Schedule: 'Daily' })],
        },
        base
      );
      expect(callsOf(PutBucketInventoryConfigurationCommand)).toHaveLength(0);
      expect(warnings()).toMatch(/Skipping this inventory configuration/);
    });

    it('a TEMPLATE create still REFUSES a malformed ScheduleFrequency', async () => {
      await expect(
        templateCreate({
          InventoryConfigurations: [
            inventoryItem({ ScheduleFrequency: {}, Schedule: { Frequency: 'Daily' } }),
          ],
        })
      ).rejects.toThrow(/ScheduleFrequency must be a non-empty string/);
    });

    it('a well-formed ScheduleFrequency still WINS over Schedule.Frequency', async () => {
      await templateUpdate(
        {
          ...base,
          InventoryConfigurations: [
            inventoryItem({ ScheduleFrequency: 'Weekly', Schedule: { Frequency: 'Daily' } }),
          ],
        },
        base
      );
      const calls = callsOf(PutBucketInventoryConfigurationCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input).toMatchObject({
        InventoryConfiguration: { Schedule: { Frequency: 'Weekly' } },
      });
    });
  });
});
