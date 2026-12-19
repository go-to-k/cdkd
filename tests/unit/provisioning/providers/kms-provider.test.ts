import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());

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

import { KMSProvider } from '../../../../src/provisioning/providers/kms-provider.js';
import {
  CreateKeyCommand,
  EnableKeyRotationCommand,
  DisableKeyRotationCommand,
  UpdateKeyDescriptionCommand,
  PutKeyPolicyCommand,
  ScheduleKeyDeletionCommand,
  CreateAliasCommand,
  UpdateAliasCommand,
  DeleteAliasCommand,
  NotFoundException,
} from '@aws-sdk/client-kms';

describe('KMSProvider', () => {
  let provider: KMSProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new KMSProvider();
  });

  // ─── AWS::KMS::Key ──────────────────────────────────────────────────

  describe('Key', () => {
    describe('create', () => {
      it('should create a KMS key and return keyId and Arn', async () => {
        mockSend.mockResolvedValue({
          KeyMetadata: { KeyId: 'key-123', Arn: 'arn:aws:kms:us-east-1:123456789012:key/key-123' },
        });

        const result = await provider.create('MyKey', 'AWS::KMS::Key', {
          Description: 'Test key',
        });

        expect(result.physicalId).toBe('key-123');
        expect(result.attributes).toEqual({
          Arn: 'arn:aws:kms:us-east-1:123456789012:key/key-123',
          KeyId: 'key-123',
        });
        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(mockSend.mock.calls[0][0]).toBeInstanceOf(CreateKeyCommand);
      });

      it('should enable key rotation when EnableKeyRotation is true', async () => {
        mockSend.mockResolvedValue({
          KeyMetadata: { KeyId: 'key-123', Arn: 'arn:aws:kms:us-east-1:123456789012:key/key-123' },
        });

        await provider.create('MyKey', 'AWS::KMS::Key', {
          Description: 'Test key',
          EnableKeyRotation: true,
        });

        expect(mockSend).toHaveBeenCalledTimes(2);
        expect(mockSend.mock.calls[0][0]).toBeInstanceOf(CreateKeyCommand);
        expect(mockSend.mock.calls[1][0]).toBeInstanceOf(EnableKeyRotationCommand);
        expect(mockSend.mock.calls[1][0].input).toEqual({ KeyId: 'key-123' });
      });

      // go-to-k/cdkd#5349: a String parameter's Ref arrives as 'true' / 'false'.
      it.each([
        [true, true],
        [false, false],
        ['true', true],
        ['false', false],
        ['TRUE', true],
      ])(
        'sends MultiRegion / BypassPolicyLockoutSafetyCheck %j to CreateKey as boolean %j',
        async (given, expected) => {
          mockSend.mockResolvedValue({
            KeyMetadata: { KeyId: 'key-123', Arn: 'arn:aws:kms:us-east-1:123456789012:key/key-123' },
          });

          await provider.create('MyKey', 'AWS::KMS::Key', {
            MultiRegion: given,
            BypassPolicyLockoutSafetyCheck: given,
          });

          const input = mockSend.mock.calls[0][0].input;
          expect(input.MultiRegion).toBe(expected);
          expect(input.BypassPolicyLockoutSafetyCheck).toBe(expected);
        }
      );

      it('leaves MultiRegion / BypassPolicyLockoutSafetyCheck absent when the template omits them', async () => {
        mockSend.mockResolvedValue({
          KeyMetadata: { KeyId: 'key-123', Arn: 'arn:aws:kms:us-east-1:123456789012:key/key-123' },
        });

        await provider.create('MyKey', 'AWS::KMS::Key', { Description: 'Test key' });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.MultiRegion).toBeUndefined();
        expect(input.BypassPolicyLockoutSafetyCheck).toBeUndefined();
      });

      it('should JSON.stringify KeyPolicy when it is an object', async () => {
        mockSend.mockResolvedValue({
          KeyMetadata: { KeyId: 'key-123', Arn: 'arn:aws:kms:us-east-1:123456789012:key/key-123' },
        });

        const keyPolicy = {
          Version: '2012-10-17',
          Statement: [{ Effect: 'Allow', Principal: '*', Action: 'kms:*', Resource: '*' }],
        };

        await provider.create('MyKey', 'AWS::KMS::Key', {
          KeyPolicy: keyPolicy,
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        const command = mockSend.mock.calls[0][0];
        expect(command).toBeInstanceOf(CreateKeyCommand);
        expect(command.input.Policy).toBe(JSON.stringify(keyPolicy));
      });
    });

    describe('update', () => {
      it('should update description when changed', async () => {
        mockSend.mockResolvedValue({});

        await provider.update('MyKey', 'key-123', 'AWS::KMS::Key', {
          Description: 'New description',
        }, {
          Description: 'Old description',
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        const command = mockSend.mock.calls[0][0];
        expect(command).toBeInstanceOf(UpdateKeyDescriptionCommand);
        expect(command.input).toEqual({
          KeyId: 'key-123',
          Description: 'New description',
        });
      });

      it('should enable key rotation when changed to true', async () => {
        mockSend.mockResolvedValue({});

        await provider.update('MyKey', 'key-123', 'AWS::KMS::Key', {
          EnableKeyRotation: true,
        }, {
          EnableKeyRotation: false,
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        const command = mockSend.mock.calls[0][0];
        expect(command).toBeInstanceOf(EnableKeyRotationCommand);
        expect(command.input).toEqual({ KeyId: 'key-123' });
      });

      it('should disable key rotation when changed to false', async () => {
        mockSend.mockResolvedValue({});

        await provider.update('MyKey', 'key-123', 'AWS::KMS::Key', {
          EnableKeyRotation: false,
        }, {
          EnableKeyRotation: true,
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        const command = mockSend.mock.calls[0][0];
        expect(command).toBeInstanceOf(DisableKeyRotationCommand);
        expect(command.input).toEqual({ KeyId: 'key-123' });
      });

      it('should update key policy when changed', async () => {
        mockSend.mockResolvedValue({});

        const newPolicy = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: '*', Action: 'kms:*', Resource: '*' }] };
        const oldPolicy = { Version: '2012-10-17', Statement: [{ Effect: 'Deny', Principal: '*', Action: 'kms:*', Resource: '*' }] };

        await provider.update('MyKey', 'key-123', 'AWS::KMS::Key', {
          KeyPolicy: newPolicy,
        }, {
          KeyPolicy: oldPolicy,
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        const command = mockSend.mock.calls[0][0];
        expect(command).toBeInstanceOf(PutKeyPolicyCommand);
        expect(command.input).toEqual({
          KeyId: 'key-123',
          PolicyName: 'default',
          Policy: JSON.stringify(newPolicy),
        });
      });
    });

    describe('delete', () => {
      it("should schedule key deletion with CloudFormation's 30-day default when no window is declared (#8651)", async () => {
        mockSend.mockResolvedValue({});

        await provider.delete('MyKey', 'key-123', 'AWS::KMS::Key');

        expect(mockSend).toHaveBeenCalledTimes(1);
        const command = mockSend.mock.calls[0][0];
        expect(command).toBeInstanceOf(ScheduleKeyDeletionCommand);
        expect(command.input).toEqual({
          KeyId: 'key-123',
          PendingWindowInDays: 30,
        });
      });

      it('should not throw when key is not found', async () => {
        mockSend.mockRejectedValueOnce(
          new NotFoundException({ $metadata: {}, message: 'not found' })
        );

        await expect(
          provider.delete('MyKey', 'key-123', 'AWS::KMS::Key')
        ).resolves.not.toThrow();

        expect(mockSend).toHaveBeenCalledTimes(1);
      });
    });
  });

  // ─── AWS::KMS::Alias ────────────────────────────────────────────────

  describe('Alias', () => {
    describe('create', () => {
      it('should create alias and return aliasName as physicalId', async () => {
        mockSend.mockResolvedValue({});

        const result = await provider.create('MyAlias', 'AWS::KMS::Alias', {
          AliasName: 'alias/my-key',
          TargetKeyId: 'key-123',
        });

        expect(result.physicalId).toBe('alias/my-key');
        expect(result.attributes).toEqual({});
        expect(mockSend).toHaveBeenCalledTimes(1);
        const command = mockSend.mock.calls[0][0];
        expect(command).toBeInstanceOf(CreateAliasCommand);
        expect(command.input).toEqual({
          AliasName: 'alias/my-key',
          TargetKeyId: 'key-123',
        });
      });
    });

    describe('update', () => {
      it('should update alias target key', async () => {
        mockSend.mockResolvedValue({});

        const result = await provider.update('MyAlias', 'alias/my-key', 'AWS::KMS::Alias', {
          AliasName: 'alias/my-key',
          TargetKeyId: 'key-456',
        }, {
          AliasName: 'alias/my-key',
          TargetKeyId: 'key-123',
        });

        expect(result.physicalId).toBe('alias/my-key');
        expect(result.wasReplaced).toBe(false);
        expect(mockSend).toHaveBeenCalledTimes(1);
        const command = mockSend.mock.calls[0][0];
        expect(command).toBeInstanceOf(UpdateAliasCommand);
        expect(command.input).toEqual({
          AliasName: 'alias/my-key',
          TargetKeyId: 'key-456',
        });
      });
    });

    describe('delete', () => {
      it('should delete alias', async () => {
        mockSend.mockResolvedValue({});

        await provider.delete('MyAlias', 'alias/my-key', 'AWS::KMS::Alias');

        expect(mockSend).toHaveBeenCalledTimes(1);
        const command = mockSend.mock.calls[0][0];
        expect(command).toBeInstanceOf(DeleteAliasCommand);
        expect(command.input).toEqual({
          AliasName: 'alias/my-key',
        });
      });

      it('should not throw when alias is not found', async () => {
        mockSend.mockRejectedValueOnce(
          new NotFoundException({ $metadata: {}, message: 'not found' })
        );

        await expect(
          provider.delete('MyAlias', 'alias/my-key', 'AWS::KMS::Alias')
        ).resolves.not.toThrow();

        expect(mockSend).toHaveBeenCalledTimes(1);
      });
    });
  });
});

describe('KMSProvider update region guard (issue #2613)', () => {
  let provider: KMSProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new KMSProvider();
  });

  it('refuses a Key update from a wrong-region client before any call', async () => {
    await expect(
      provider.update(
        'MyKey',
        'key-1234',
        'AWS::KMS::Key',
        { Description: 'new', EnableKeyRotation: true },
        { Description: 'old', EnableKeyRotation: false },
        { expectedRegion: 'us-west-2' }
      )
    ).rejects.toThrow(/Refusing to update MyKey .*does not match stack state region us-west-2/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('refuses an Alias update from a wrong-region client before any call', async () => {
    await expect(
      provider.update(
        'MyAlias',
        'alias/my-key',
        'AWS::KMS::Alias',
        { AliasName: 'alias/my-key', TargetKeyId: 'key-new' },
        { AliasName: 'alias/my-key', TargetKeyId: 'key-old' },
        { expectedRegion: 'us-west-2' }
      )
    ).rejects.toThrow(/Refusing to update MyAlias .*does not match stack state region us-west-2/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('updates the Key when the client region matches the recorded one', async () => {
    mockSend.mockResolvedValueOnce({});
    await provider.update(
      'MyKey',
      'key-1234',
      'AWS::KMS::Key',
      { Description: 'new' },
      { Description: 'old' },
      { expectedRegion: 'us-east-1' }
    );
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0]![0]).toBeInstanceOf(UpdateKeyDescriptionCommand);
  });

  it('updates the Alias when the client region matches the recorded one', async () => {
    mockSend.mockResolvedValueOnce({});
    await provider.update(
      'MyAlias',
      'alias/my-key',
      'AWS::KMS::Alias',
      { AliasName: 'alias/my-key', TargetKeyId: 'key-new' },
      { AliasName: 'alias/my-key', TargetKeyId: 'key-old' },
      { expectedRegion: 'us-east-1' }
    );
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0]![0]).toBeInstanceOf(UpdateAliasCommand);
  });

  it('without a recorded region proceeds and never resolves the client region', async () => {
    const region = vi.fn(() => Promise.resolve('us-west-2'));
    (provider as unknown as { getClient: () => { config: { region: unknown } } })
      .getClient().config.region = region;
    mockSend.mockResolvedValueOnce({});
    await provider.update(
      'MyAlias',
      'alias/my-key',
      'AWS::KMS::Alias',
      { AliasName: 'alias/my-key', TargetKeyId: 'key-new' },
      { AliasName: 'alias/my-key', TargetKeyId: 'key-old' }
    );
    expect(region).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0]![0]).toBeInstanceOf(UpdateAliasCommand);
  });
});
