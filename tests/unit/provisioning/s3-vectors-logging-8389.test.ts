import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-s3vectors', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-s3vectors')>(
    '@aws-sdk/client-s3vectors'
  );
  class MockS3VectorsClient {
    config = { region: () => Promise.resolve('us-east-1') };
    send = mockSend;
  }
  return { ...actual, S3VectorsClient: MockS3VectorsClient };
});

const warn = vi.fn();
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

import {
  CreateVectorBucketCommand,
  GetVectorBucketCommand,
  GetVectorBucketLoggingCommand,
  ListTagsForResourceCommand,
  PutVectorBucketLoggingCommand,
} from '@aws-sdk/client-s3vectors';
import { S3VectorsProvider } from '../../../src/provisioning/providers/s3-vectors-provider.js';
import { resetVectorBucketLoggingWritesForTests } from '../../../src/provisioning/providers/s3-vectors/logging.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildRevertNewProperties } from '../../../src/cli/commands/drift/revert-payload.js';
import { unsetKeyRevertSplit } from '../../../src/cli/commands/drift/revert-unset-keys.js';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';
import type { ResourceState } from '../../../src/types/state.js';
import { createdBeforeFailure, isAuxiliaryFailure } from '../../../src/provisioning/auxiliary-failure.js';

/**
 * PR #8389: `AWS::S3Vectors::VectorBucket` `LoggingConfiguration`, added by
 * the 2026-12-16 schema refresh, is written by `PutVectorBucketLogging` and
 * read back by `GetVectorBucketLogging`. A removal turns logging off with the
 * empty status, as CloudFormation does (measured: after the removal update
 * `GetVectorBucketLogging` answered `{"vectorBucketLoggingStatus":{}}`).
 */

const TYPE = 'AWS::S3Vectors::VectorBucket';
const NAME = 'my-vb';
const ARN = `arn:aws:s3vectors:us-east-1:123456789012:bucket/${NAME}`;

const LOGGING = {
  TargetBucket: 'log-bucket',
  TargetPrefix: 'vlogs/',
  TargetObjectKeyFormat: { PartitionedPrefix: { PartitionDateSource: 'EventTime' } },
};
const SDK_LOGGING = {
  loggingEnabled: {
    targetBucket: 'log-bucket',
    targetPrefix: 'vlogs/',
    targetObjectKeyFormat: { partitionedPrefix: { partitionDateSource: 'EventTime' } },
  },
};
const SDK_LOGGING_2 = {
  loggingEnabled: {
    targetBucket: 'log-bucket',
    targetPrefix: 'other/',
    targetObjectKeyFormat: { partitionedPrefix: { partitionDateSource: 'DeliveryTime' } },
  },
};
const LOGGING_2 = {
  ...LOGGING,
  TargetPrefix: 'other/',
  TargetObjectKeyFormat: { PartitionedPrefix: { PartitionDateSource: 'DeliveryTime' } },
};

/** Every command the provider sent, by class name, with its input. */
function sent(): Array<[string, unknown]> {
  return mockSend.mock.calls.map(([c]) => [
    (c as object).constructor.name,
    (c as { input: unknown }).input,
  ]);
}

function putInputs(): unknown[] {
  return mockSend.mock.calls
    .map(([c]) => c)
    .filter((c) => c instanceof PutVectorBucketLoggingCommand)
    .map((c) => (c as PutVectorBucketLoggingCommand).input);
}

/** Answers per command; GetVectorBucketLogging answers `logging` (default: off). */
function arm(logging: unknown = {}): void {
  mockSend.mockImplementation(async (command: unknown) => {
    if (command instanceof CreateVectorBucketCommand) return { vectorBucketArn: ARN };
    if (command instanceof GetVectorBucketCommand) {
      return { vectorBucket: { vectorBucketName: NAME, vectorBucketArn: ARN } };
    }
    if (command instanceof ListTagsForResourceCommand) return { tags: {} };
    if (command instanceof GetVectorBucketLoggingCommand) {
      return { vectorBucketLoggingStatus: logging };
    }
    return {};
  });
}

describe('S3VectorsProvider LoggingConfiguration (PR #8389)', () => {
  let provider: S3VectorsProvider;

  beforeEach(() => {
    provider = new S3VectorsProvider();
    resetVectorBucketLoggingWritesForTests();
    arm();
  });

  describe('create', () => {
    it('sends PutVectorBucketLogging with the SDK shape after the bucket exists', async () => {
      const result = await provider.create('VB', TYPE, {
        VectorBucketName: NAME,
        LoggingConfiguration: LOGGING,
      });
      const names = sent().map(([n]) => n);
      expect(names.indexOf('PutVectorBucketLoggingCommand')).toBeGreaterThan(
        names.indexOf('CreateVectorBucketCommand')
      );
      expect(putInputs()).toEqual([{ vectorBucketName: NAME, vectorBucketLoggingStatus: SDK_LOGGING }]);
      expect(result.effectiveProperties).toBeUndefined();
    });

    it('sends no logging call when none is declared (logging is off on a new bucket)', async () => {
      await provider.create('VB', TYPE, { VectorBucketName: NAME });
      expect(putInputs()).toEqual([]);
    });

    it.each([
      ['a string', 'logs', /LoggingConfiguration must be an object/],
      [
        'no TargetBucket',
        { ...LOGGING, TargetBucket: undefined },
        /LoggingConfiguration\.TargetBucket must be a string/,
      ],
      [
        'no TargetPrefix',
        { ...LOGGING, TargetPrefix: undefined },
        /LoggingConfiguration\.TargetPrefix must be a string/,
      ],
      [
        'no PartitionDateSource',
        { ...LOGGING, TargetObjectKeyFormat: { PartitionedPrefix: {} } },
        /LoggingConfiguration\.TargetObjectKeyFormat\.PartitionedPrefix\.PartitionDateSource must be a string/,
      ],
    ])('refuses %s before any call', async (_name, logging, says) => {
      await expect(
        provider.create('VB', TYPE, { VectorBucketName: NAME, LoggingConfiguration: logging })
      ).rejects.toThrow(says);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('on a state replay warns, creates without logging, and records the key dropped', async () => {
      const result = await provider.create(
        'VB',
        TYPE,
        { VectorBucketName: NAME, LoggingConfiguration: 'logs' },
        { replayingState: true }
      );
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/creating the bucket without logging/));
      expect(putInputs()).toEqual([]);
      expect(result.effectiveProperties).toEqual({ VectorBucketName: NAME });
    });

    it('a failed logging write marks the bucket as created before the failure', async () => {
      mockSend.mockImplementation(async (command: unknown) => {
        if (command instanceof CreateVectorBucketCommand) return { vectorBucketArn: ARN };
        if (command instanceof GetVectorBucketCommand) return { vectorBucket: {} };
        if (command instanceof PutVectorBucketLoggingCommand) {
          throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
        }
        return {};
      });
      const error = await provider
        .create('VB', TYPE, { VectorBucketName: NAME, LoggingConfiguration: LOGGING })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/Failed to create S3 VectorBucket VB/);
      expect(createdBeforeFailure(error, 'VB', TYPE)).toBe(NAME);
      expect(isAuxiliaryFailure(error)).toBe(true);
    });

    it('a failed CreateVectorBucket marks nothing', async () => {
      mockSend.mockImplementation(async () => {
        throw Object.assign(new Error('boom'), { name: 'InternalServerException' });
      });
      const error = await provider
        .create('VB', TYPE, { VectorBucketName: NAME, LoggingConfiguration: LOGGING })
        .catch((e: unknown) => e);
      expect(createdBeforeFailure(error, 'VB', TYPE)).toBeUndefined();
      expect(isAuxiliaryFailure(error)).toBe(false);
    });
  });

  describe('update', () => {
    const base = { VectorBucketName: NAME };

    it('a changed configuration sends the new one', async () => {
      await provider.update(
        'VB',
        NAME,
        TYPE,
        { ...base, LoggingConfiguration: LOGGING_2 },
        { ...base, LoggingConfiguration: LOGGING }
      );
      expect(putInputs()).toEqual([
        {
          vectorBucketName: NAME,
          vectorBucketLoggingStatus: {
            loggingEnabled: {
              targetBucket: 'log-bucket',
              targetPrefix: 'other/',
              targetObjectKeyFormat: { partitionedPrefix: { partitionDateSource: 'DeliveryTime' } },
            },
          },
        },
      ]);
    });

    it('an added configuration sends it', async () => {
      await provider.update('VB', NAME, TYPE, { ...base, LoggingConfiguration: LOGGING }, base);
      expect(putInputs()).toEqual([{ vectorBucketName: NAME, vectorBucketLoggingStatus: SDK_LOGGING }]);
    });

    it('a removal sends the empty status, turning logging off as CloudFormation does', async () => {
      const result = await provider.update('VB', NAME, TYPE, base, {
        ...base,
        LoggingConfiguration: LOGGING,
      });
      expect(putInputs()).toEqual([{ vectorBucketName: NAME, vectorBucketLoggingStatus: {} }]);
      expect(result).toStrictEqual({ physicalId: NAME, wasReplaced: false });
    });

    it('an unchanged configuration sends nothing', async () => {
      await provider.update(
        'VB',
        NAME,
        TYPE,
        { ...base, LoggingConfiguration: LOGGING },
        { ...base, LoggingConfiguration: structuredClone(LOGGING) }
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a logging change beside a tag change sends both', async () => {
      await provider.update(
        'VB',
        NAME,
        TYPE,
        { ...base, LoggingConfiguration: LOGGING, Tags: [{ Key: 'k', Value: 'v' }] },
        base
      );
      const names = sent().map(([n]) => n);
      expect(names).toContain('PutVectorBucketLoggingCommand');
      expect(names).toContain('TagResourceCommand');
    });

    it('refuses an unusable configuration on a template path before any call', async () => {
      await expect(
        provider.update(
          'VB',
          NAME,
          TYPE,
          { ...base, LoggingConfiguration: { ...LOGGING, TargetBucket: 7 } },
          { ...base, LoggingConfiguration: LOGGING }
        )
      ).rejects.toThrow(/LoggingConfiguration\.TargetBucket must be a string.*refusing before any call/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each([
      ['replayingState', { replayingState: true }],
      ['desiredFromAwsReadback', { desiredFromAwsReadback: true }],
    ])(
      'on %s an unusable configuration warns, sends nothing and records the previous one',
      async (_name, context) => {
        const result = await provider.update(
          'VB',
          NAME,
          TYPE,
          { ...base, LoggingConfiguration: 'logs' },
          { ...base, LoggingConfiguration: LOGGING },
          context
        );
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/leaving the bucket's logging/));
        expect(putInputs()).toEqual([]);
        expect(result.effectiveProperties).toEqual({ ...base, LoggingConfiguration: LOGGING });
      }
    );

    it('a skipped write with an unusable previous value drops the key from the record', async () => {
      const result = await provider.update(
        'VB',
        NAME,
        TYPE,
        { ...base, LoggingConfiguration: 'logs' },
        { ...base, LoggingConfiguration: 'older' },
        { replayingState: true }
      );
      expect(putInputs()).toEqual([]);
      expect(result.effectiveProperties).toEqual(base);
    });

    it('drift --revert restoring "logging off" from a read-back without the key sends the empty status', async () => {
      await provider.update(
        'VB',
        NAME,
        TYPE,
        base,
        { ...base, LoggingConfiguration: LOGGING },
        { desiredFromAwsReadback: true }
      );
      expect(putInputs()).toEqual([{ vectorBucketName: NAME, vectorBucketLoggingStatus: {} }]);
    });

    it('a rollback replay re-sends the recorded configuration', async () => {
      await provider.update(
        'VB',
        NAME,
        TYPE,
        { ...base, LoggingConfiguration: LOGGING },
        { ...base, LoggingConfiguration: LOGGING_2 },
        { replayingState: true }
      );
      expect(putInputs()).toEqual([{ vectorBucketName: NAME, vectorBucketLoggingStatus: SDK_LOGGING }]);
    });
  });

  describe('readCurrentState', () => {
    it('reads logging back in the CFn shape the template declares (no drift on an unchanged template)', async () => {
      arm(SDK_LOGGING);
      const state = await provider.readCurrentState(NAME, 'VB', TYPE);
      expect((state as Record<string, unknown>)['LoggingConfiguration']).toEqual(LOGGING);
      const call = mockSend.mock.calls
        .map(([c]) => c)
        .find((c) => c instanceof GetVectorBucketLoggingCommand) as GetVectorBucketLoggingCommand;
      expect(call.input).toEqual({ vectorBucketName: NAME });
    });

    it('leaves the key out while logging is off', async () => {
      arm({});
      const state = await provider.readCurrentState(NAME, 'VB', TYPE);
      expect(state).not.toHaveProperty('LoggingConfiguration');
    });

    it('round-trips what create sent: the recorded bag equals the read-back', async () => {
      await provider.create('VB', TYPE, { VectorBucketName: NAME, LoggingConfiguration: LOGGING });
      const status = (putInputs()[0] as { vectorBucketLoggingStatus: unknown })
        .vectorBucketLoggingStatus;
      arm(status);
      const state = (await provider.readCurrentState(NAME, 'VB', TYPE)) as Record<string, unknown>;
      expect(state['LoggingConfiguration']).toEqual(LOGGING);
    });

    it('a bucket gone between the calls leaves the key out', async () => {
      mockSend.mockImplementation(async (command: unknown) => {
        if (command instanceof GetVectorBucketCommand) {
          return { vectorBucket: { vectorBucketName: NAME, vectorBucketArn: ARN } };
        }
        if (command instanceof ListTagsForResourceCommand) return { tags: {} };
        throw Object.assign(new Error('gone'), { name: 'NotFoundException' });
      });
      const state = await provider.readCurrentState(NAME, 'VB', TYPE);
      expect(state).not.toHaveProperty('LoggingConfiguration');
    });

    it('any other logging read failure throws, so drift reports the bucket not compared', async () => {
      mockSend.mockImplementation(async (command: unknown) => {
        if (command instanceof GetVectorBucketCommand) {
          return { vectorBucket: { vectorBucketName: NAME, vectorBucketArn: ARN } };
        }
        if (command instanceof ListTagsForResourceCommand) return { tags: {} };
        throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      });
      await expect(provider.readCurrentState(NAME, 'VB', TYPE)).rejects.toThrow(/denied/);
    });

    const loggingReads = () =>
      mockSend.mock.calls.filter(([c]) => c instanceof GetVectorBucketLoggingCommand).length;

    const capture = (properties: Record<string, unknown>) =>
      provider.readCurrentState(NAME, 'VB', TYPE, properties, {
        afterOwnWrite: true,
      }) as Promise<Record<string, unknown>>;

    it('after a create that sent logging, the capture takes it without a read', async () => {
      await provider.create('VB', TYPE, { VectorBucketName: NAME, LoggingConfiguration: LOGGING });
      arm({});
      const state = await capture({ VectorBucketName: NAME, LoggingConfiguration: LOGGING });
      expect(loggingReads()).toBe(0);
      expect(state['LoggingConfiguration']).toEqual(LOGGING);
    });

    it('after a create without logging (a new bucket starts off), no read and no key', async () => {
      await provider.create('VB', TYPE, { VectorBucketName: NAME });
      arm(SDK_LOGGING);
      const state = await capture({ VectorBucketName: NAME });
      expect(loggingReads()).toBe(0);
      expect(state).not.toHaveProperty('LoggingConfiguration');
    });

    it('after an update that sent logging (change, or the removal), no read', async () => {
      const base = { VectorBucketName: NAME };
      await provider.update('VB', NAME, TYPE, { ...base, LoggingConfiguration: LOGGING_2 }, {
        ...base,
        LoggingConfiguration: LOGGING,
      });
      arm({});
      expect((await capture({ ...base, LoggingConfiguration: LOGGING_2 }))['LoggingConfiguration']).toEqual(
        LOGGING_2
      );
      await provider.update('VB', NAME, TYPE, base, { ...base, LoggingConfiguration: LOGGING_2 });
      arm(SDK_LOGGING);
      expect(await capture(base)).not.toHaveProperty('LoggingConfiguration');
      expect(loggingReads()).toBe(0);
    });

    it('after an update that sent NO logging call (tags only), the capture reads AWS', async () => {
      const base = { VectorBucketName: NAME, LoggingConfiguration: LOGGING };
      await provider.update('VB', NAME, TYPE, { ...base, Tags: [{ Key: 'k', Value: 'v' }] }, base);
      expect(putInputs()).toEqual([]);
      // AWS holds another configuration (changed out of band): the baseline keeps it.
      arm(SDK_LOGGING_2);
      const state = await capture({ ...base, Tags: [{ Key: 'k', Value: 'v' }] });
      expect(loggingReads()).toBe(1);
      expect(state['LoggingConfiguration']).toEqual(LOGGING_2);
    });

    it("a note an earlier failed update left behind is cleared by the next update's own decision", async () => {
      const base = { VectorBucketName: NAME };
      // The logging Put lands, then the tag call fails: no capture runs.
      mockSend.mockImplementation(async (command: unknown) => {
        if (command instanceof GetVectorBucketCommand) {
          return { vectorBucket: { vectorBucketName: NAME, vectorBucketArn: ARN } };
        }
        if ((command as object).constructor.name === 'TagResourceCommand') throw new Error('denied');
        return {};
      });
      await expect(
        provider.update('VB', NAME, TYPE, { ...base, LoggingConfiguration: LOGGING, Tags: [{ Key: 'k', Value: 'v' }] }, base)
      ).rejects.toThrow();
      // The next update sends no logging call; its capture must read, not take the stale note.
      arm(SDK_LOGGING_2);
      await provider.update('VB', NAME, TYPE, { ...base, LoggingConfiguration: LOGGING }, { ...base, LoggingConfiguration: LOGGING });
      const state = await capture({ ...base, LoggingConfiguration: LOGGING });
      expect(loggingReads()).toBe(1);
      expect(state['LoggingConfiguration']).toEqual(LOGGING_2);
    });

    it('with no write noted at all, the own-write capture reads AWS', async () => {
      arm(SDK_LOGGING);
      const state = await capture({ VectorBucketName: NAME, LoggingConfiguration: LOGGING });
      expect(loggingReads()).toBe(1);
      expect(state['LoggingConfiguration']).toEqual(LOGGING);
    });

    it('every other read (drift, import) reads AWS, even right after a write', async () => {
      await provider.create('VB', TYPE, { VectorBucketName: NAME, LoggingConfiguration: LOGGING });
      arm({});
      const state = await provider.readCurrentState(NAME, 'VB', TYPE, {
        VectorBucketName: NAME,
        LoggingConfiguration: LOGGING,
      });
      expect(loggingReads()).toBe(1);
      expect(state).not.toHaveProperty('LoggingConfiguration');
    });

    it('names LoggingConfiguration among the drift read-back keys', () => {
      expect(provider.getDriftReadbackKeys(TYPE)).toContain('LoggingConfiguration');
    });
  });

  describe('cdkd drift --revert of logging enabled out of band (unset at capture)', () => {
    // Through the real capture stamp, comparison, unset-key split and payload:
    // without the SDK `reset-by-operation` verdict (unset-revert-verdicts.ts)
    // the split refuses the key and the revert never reaches update().
    async function revertPlan(observed: Record<string, unknown>, aws: Record<string, unknown>) {
      const resource: ResourceState = {
        physicalId: NAME,
        resourceType: TYPE,
        provisionedBy: 'sdk',
        properties: { VectorBucketName: NAME },
        observedProperties: observed,
      };
      stampCcUnsetKeysAtCapture(resource, provider);
      expect(resource.ccUnsetKeysAtCapture).toContain('LoggingConfiguration');
      const changes = await computeDriftChanges({
        resource,
        logicalId: 'VB',
        provider,
        comparisonBaseline: observed,
        aws,
        resolvePrincipalUniqueId: async () => undefined,
      });
      const split = unsetKeyRevertSplit(TYPE, resource, changes, aws, { ccRead: false, provider });
      const send = buildRevertNewProperties(changes, observed, aws, { absentMeansDefault: split.reset });
      return { changes, split, send };
    }

    it('an accepted out-of-band configuration survives a tags-only update: no drift, nothing reverted', async () => {
      // `drift --accept` put the live logging into the baseline; the template
      // declares none. A later deploy changes only the tags.
      const properties = { VectorBucketName: NAME };
      await provider.update('VB', NAME, TYPE, { ...properties, Tags: [{ Key: 'k', Value: 'v' }] }, properties);
      expect(putInputs()).toEqual([]);
      arm(SDK_LOGGING);
      const captured = (await provider.readCurrentState(
        NAME,
        'VB',
        TYPE,
        { ...properties, Tags: [{ Key: 'k', Value: 'v' }] },
        { afterOwnWrite: true }
      )) as Record<string, unknown>;
      expect(captured['LoggingConfiguration']).toEqual(LOGGING);
      // The next drift: AWS still holds the accepted configuration.
      const resource: ResourceState = {
        physicalId: NAME,
        resourceType: TYPE,
        provisionedBy: 'sdk',
        properties: { ...properties, Tags: [{ Key: 'k', Value: 'v' }] },
        observedProperties: captured,
      };
      stampCcUnsetKeysAtCapture(resource, provider);
      expect(resource.ccUnsetKeysAtCapture ?? []).not.toContain('LoggingConfiguration');
      const changes = await computeDriftChanges({
        resource,
        logicalId: 'VB',
        provider,
        comparisonBaseline: captured,
        aws: captured,
        resolvePrincipalUniqueId: async () => undefined,
      });
      expect(changes).toEqual([]);
      expect(unsetKeyRevertSplit(TYPE, resource, changes, captured, { ccRead: false, provider })).toEqual({
        reset: [],
        refused: [],
      });
    });

    it('reports the drift, resets the key, and update() turns logging off', async () => {
      const observed = { VectorBucketName: NAME, Tags: [] };
      const aws = { ...observed, LoggingConfiguration: LOGGING };
      const { changes, split, send } = await revertPlan(observed, aws);
      expect(changes.map((c) => c.path)).toContain('LoggingConfiguration');
      expect(split).toEqual({ reset: ['LoggingConfiguration'], refused: [] });
      expect(send).not.toHaveProperty('LoggingConfiguration');
      mockSend.mockClear();
      await provider.update('VB', NAME, TYPE, send, aws, { desiredFromAwsReadback: true });
      expect(putInputs()).toEqual([{ vectorBucketName: NAME, vectorBucketLoggingStatus: {} }]);
    });
  });

  it('import() verifies the bucket only, sending no logging call', async () => {
    const result = await provider.import({
      logicalId: 'VB',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: { VectorBucketName: NAME, LoggingConfiguration: LOGGING },
    });
    expect(result?.physicalId).toBe(NAME);
    expect(sent().map(([n]) => n)).toEqual(['GetVectorBucketCommand']);
  });
});
