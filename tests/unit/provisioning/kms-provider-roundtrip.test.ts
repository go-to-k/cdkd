import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  EnableKeyRotationCommand,
  DisableKeyRotationCommand,
  UpdateKeyDescriptionCommand,
  PutKeyPolicyCommand,
  EnableKeyCommand,
  DisableKeyCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateAliasCommand,
} from '@aws-sdk/client-kms';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return {
    ...orig,
    KMSClient: vi.fn(() => ({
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

import { KMSProvider } from '../../../src/provisioning/providers/kms-provider.js';

const KEY_ID = 'abcd-1234';
const ALIAS_NAME = 'alias/my-key';

const MUTATING_COMMANDS = [
  EnableKeyRotationCommand,
  DisableKeyRotationCommand,
  UpdateKeyDescriptionCommand,
  PutKeyPolicyCommand,
  EnableKeyCommand,
  DisableKeyCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateAliasCommand,
];

function mutatingCalls(): unknown[] {
  return mockSend.mock.calls.filter((c: unknown[]) =>
    MUTATING_COMMANDS.some((Cmd) => c[0] instanceof Cmd)
  );
}

describe('KMSProvider read-update round-trip', () => {
  let provider: KMSProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
    provider = new KMSProvider();
  });

  it('symmetric key no-drift round-trip is a logical no-op (zero mutating SDK calls)', async () => {
    const observed = {
      Description: 'my key',
      KeySpec: 'SYMMETRIC_DEFAULT',
      KeyUsage: 'ENCRYPT_DECRYPT',
      Enabled: true,
      MultiRegion: false,
      Origin: 'AWS_KMS',
      Tags: [{ Key: 'Foo', Value: 'Bar' }],
    };

    await provider.update('K', KEY_ID, 'AWS::KMS::Key', observed, observed);

    expect(mutatingCalls()).toHaveLength(0);
  });

  it('symmetric key with empty description and no tags round-trips with zero mutating calls', async () => {
    const observed = {
      Description: '',
      KeySpec: 'SYMMETRIC_DEFAULT',
      KeyUsage: 'ENCRYPT_DECRYPT',
      Enabled: true,
      MultiRegion: false,
      Origin: 'AWS_KMS',
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    await provider.update('K', KEY_ID, 'AWS::KMS::Key', observed, observed);

    expect(mutatingCalls()).toHaveLength(0);
  });

  it('asymmetric key round-trip does NOT push EnableKeyRotation (Class 1 — invalid for non-SYMMETRIC_DEFAULT)', async () => {
    const observed = {
      Description: 'asymmetric signing key',
      KeySpec: 'RSA_2048',
      KeyUsage: 'SIGN_VERIFY',
      Enabled: true,
      MultiRegion: false,
      Origin: 'AWS_KMS',
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    await provider.update('K', KEY_ID, 'AWS::KMS::Key', observed, observed);

    const rotationCalls = mockSend.mock.calls.filter(
      (c: unknown[]) =>
        c[0] instanceof EnableKeyRotationCommand || c[0] instanceof DisableKeyRotationCommand
    );
    expect(rotationCalls).toHaveLength(0);
    expect(mutatingCalls()).toHaveLength(0);
  });

  it('alias no-drift round-trip on identical TargetKeyId still performs UpdateAlias (no diff path in updateAlias)', async () => {
    const observed = {
      AliasName: ALIAS_NAME,
      TargetKeyId: KEY_ID,
    };

    await provider.update('A', ALIAS_NAME, 'AWS::KMS::Alias', observed, observed);

    const updateAliasCalls = mockSend.mock.calls.filter(
      (c: unknown[]) => c[0] instanceof UpdateAliasCommand
    );
    expect(updateAliasCalls).toHaveLength(1);
    const firstCall = updateAliasCalls[0] as unknown[];
    expect((firstCall[0] as UpdateAliasCommand).input).toEqual({
      AliasName: ALIAS_NAME,
      TargetKeyId: KEY_ID,
    });
  });
});

describe('KMSProvider.getDriftUnknownPaths', () => {
  it('declares only create/delete-time-only AWS::KMS::Key paths as drift-unknown', () => {
    const provider = new KMSProvider();
    expect(provider.getDriftUnknownPaths('AWS::KMS::Key')).toEqual([
      'BypassPolicyLockoutSafetyCheck',
      'PendingWindowInDays',
    ]);
  });

  it('returns no unknown paths for AWS::KMS::Alias (every templatable field is read back)', () => {
    const provider = new KMSProvider();
    expect(provider.getDriftUnknownPaths('AWS::KMS::Alias')).toEqual([]);
  });
});
