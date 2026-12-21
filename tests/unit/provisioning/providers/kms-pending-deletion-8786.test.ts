/**
 * go-to-k/cdkd#8786: a KMS key whose deletion is scheduled (out of band, or by
 * an earlier interrupted run) is gone to CloudFormation: drift reports it
 * `DELETED` and its delete succeeds. cdkd read it as a live key with
 * `Enabled: false` (so `drift --accept` hid it) and its destroy failed on
 * `KMSInvalidStateException` forever.
 *
 * The class is every key state: driven over the SDK's own `KeyState` enum, so
 * a state KMS adds later is classified here rather than defaulting silently.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-kms')>();
  return {
    ...actual,
    KMSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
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

import { KMSProvider } from '../../../../src/provisioning/providers/kms-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';
import {
  DescribeKeyCommand,
  GetKeyPolicyCommand,
  GetKeyRotationStatusCommand,
  KeyState,
  KMSInvalidStateException,
  ListResourceTagsCommand,
  ScheduleKeyDeletionCommand,
} from '@aws-sdk/client-kms';

/** The states in which KMS has scheduled the key's deletion. Literal, not read from src. */
const PENDING = new Set(['PendingDeletion', 'PendingReplicaDeletion']);
const ALL_STATES = Object.values(KeyState) as string[];

const KEY_ID = '11111111-2222-3333-4444-555555555555';
const DELETION_DATE = new Date('2027-01-01T00:00:00Z');

function invalidState(): KMSInvalidStateException {
  return new KMSInvalidStateException({
    message: `${KEY_ID} is pending deletion.`,
    $metadata: {},
  });
}

/** A KMS fake answering every read the key's `readCurrentState` makes. */
function fakeKey(state: string): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeKeyCommand) {
      return Promise.resolve({
        KeyMetadata: {
          KeyId: KEY_ID,
          KeyState: state,
          Enabled: state === 'Enabled',
          KeySpec: 'SYMMETRIC_DEFAULT',
          KeyUsage: 'ENCRYPT_DECRYPT',
          Origin: 'AWS_KMS',
          MultiRegion: false,
          Description: 'd',
          // AWS sets no DeletionDate while a primary waits on its replicas.
          ...(state === 'PendingDeletion' && { DeletionDate: DELETION_DATE }),
        },
      });
    }
    if (command instanceof GetKeyPolicyCommand) {
      return Promise.resolve({ Policy: '{"Version":"2012-10-17","Statement":[]}' });
    }
    if (command instanceof GetKeyRotationStatusCommand) {
      return Promise.resolve({ KeyRotationEnabled: false });
    }
    if (command instanceof ListResourceTagsCommand) return Promise.resolve({ Tags: [] });
    if (command instanceof ScheduleKeyDeletionCommand) {
      return PENDING.has(state) ? Promise.reject(invalidState()) : Promise.resolve({});
    }
    return Promise.reject(new Error(`unexpected ${String(command)}`));
  });
}

describe('KMS key pending deletion (go-to-k/cdkd#8786)', () => {
  let provider: KMSProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new KMSProvider();
  });

  it('covers every KeyState the SDK knows, pending ones included', () => {
    expect(ALL_STATES.length).toBeGreaterThanOrEqual(8);
    for (const state of PENDING) expect(ALL_STATES).toContain(state);
  });

  describe.each(ALL_STATES)('KeyState %s', (state) => {
    const pending = PENDING.has(state);

    it(`readCurrentState ${pending ? 'reads the key as gone' : 'reads the key'}`, async () => {
      fakeKey(state);
      const read = await provider.readCurrentState(KEY_ID, 'MyKey', 'AWS::KMS::Key', {});
      if (pending) {
        expect(read).toBe(RESOURCE_NOT_FOUND);
        // Nothing past DescribeKey: the other reads would fail on such a key.
        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledTimes(1);
        const line = String(warn.mock.calls[0]![0]);
        expect(line).toContain('MyKey');
        expect(line).toContain(
          state === 'PendingDeletion'
            ? 'scheduled for deletion on 2027-01-01T00:00:00.000Z, so cdkd'
            : 'scheduled for deletion, so cdkd'
        );
        expect(line).toContain('CancelKeyDeletion');
      } else {
        expect(read).not.toBe(RESOURCE_NOT_FOUND);
        expect(read).toMatchObject({ Enabled: state === 'Enabled' });
        expect(warn).not.toHaveBeenCalled();
      }
    });

    it(`import ${pending ? 'declines' : 'adopts'} the key`, async () => {
      fakeKey(state);
      const result = await provider.import({
        logicalId: 'MyKey',
        resourceType: 'AWS::KMS::Key',
        stackName: 'Stack',
        region: 'us-east-1',
        properties: {},
        knownPhysicalId: KEY_ID,
      });
      expect(result === null).toBe(pending);
    });

    it(`delete ${pending ? 'treats the key as already deleted' : 'schedules the deletion'}`, async () => {
      fakeKey(state);
      await expect(
        provider.delete('MyKey', KEY_ID, 'AWS::KMS::Key', {}, { expectedRegion: 'us-east-1' })
      ).resolves.toBeUndefined();
      const sent = mockSend.mock.calls.map((c) => c[0]);
      expect(sent.some((c) => c instanceof ScheduleKeyDeletionCommand)).toBe(true);
      // DescribeKey only after the refusal: an ordinary delete makes no extra call.
      expect(sent.some((c) => c instanceof DescribeKeyCommand)).toBe(pending);
    });
  });

  it('delete still fails on KMSInvalidStateException for a key not pending deletion', async () => {
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof ScheduleKeyDeletionCommand) return Promise.reject(invalidState());
      if (command instanceof DescribeKeyCommand) {
        return Promise.resolve({ KeyMetadata: { KeyId: KEY_ID, KeyState: 'Unavailable' } });
      }
      return Promise.resolve({});
    });
    await expect(
      provider.delete('MyKey', KEY_ID, 'AWS::KMS::Key', {}, { expectedRegion: 'us-east-1' })
    ).rejects.toThrow(/Failed to schedule deletion for KMS Key MyKey/);
  });

  it('delete still fails when the state read after the refusal fails', async () => {
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof ScheduleKeyDeletionCommand) return Promise.reject(invalidState());
      if (command instanceof DescribeKeyCommand) return Promise.reject(new Error('AccessDenied'));
      return Promise.resolve({});
    });
    await expect(
      provider.delete('MyKey', KEY_ID, 'AWS::KMS::Key', {}, { expectedRegion: 'us-east-1' })
    ).rejects.toThrow(/Failed to schedule deletion for KMS Key MyKey/);
  });

  it.each(['Enabled', 'PendingDeletion'])(
    'delete refuses a %s key whose client is in another region than recorded, before any AWS call',
    async (state) => {
      // A multi-Region key keeps one id in every Region: a call from the wrong
      // Region would schedule the deletion of a replica.
      fakeKey(state);
      await expect(
        provider.delete('MyKey', KEY_ID, 'AWS::KMS::Key', {}, { expectedRegion: 'eu-west-1' })
      ).rejects.toThrow(/region/i);
      expect(mockSend).not.toHaveBeenCalled();
    }
  );
});
