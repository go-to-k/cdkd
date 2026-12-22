import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DeleteLifecyclePolicyCommand,
  DeleteRepositoryPolicyCommand,
  DescribeRepositoriesCommand,
  PutImageScanningConfigurationCommand,
  PutImageTagMutabilityCommand,
  PutLifecyclePolicyCommand,
  SetRepositoryPolicyCommand,
  TagResourceCommand,
} from '@aws-sdk/client-ecr';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-ecr', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    ECRClient: vi.fn(() => ({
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

import { ECRProvider } from '../../../src/provisioning/providers/ecr-provider.js';

const REPO = 'my-repo';
const REPO_ARN = 'arn:aws:ecr:us-east-1:123:repository/my-repo';
const REPO_URI = '123.dkr.ecr.us-east-1.amazonaws.com/my-repo';

const MUTATING_COMMANDS = [
  PutImageScanningConfigurationCommand,
  PutImageTagMutabilityCommand,
  PutLifecyclePolicyCommand,
  DeleteLifecyclePolicyCommand,
  SetRepositoryPolicyCommand,
  DeleteRepositoryPolicyCommand,
  TagResourceCommand,
];

function countMutatingCalls(): number {
  return mockSend.mock.calls.filter((c) =>
    MUTATING_COMMANDS.some((cmd) => c[0] instanceof cmd)
  ).length;
}

describe('ECRProvider read-update round-trip', () => {
  let provider: ECRProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ECRProvider();
    mockSend.mockResolvedValue({
      repositories: [
        {
          repositoryName: REPO,
          repositoryArn: REPO_ARN,
          repositoryUri: REPO_URI,
        },
      ],
    });
  });

  // The real API throws `RepositoryNotFoundException` for a missing repo; `[]` is only to reach
  // `repo === undefined`.
  it('records an empty attribute map when the post-update describe returns no repository (issue #3077)', async () => {
    mockSend.mockResolvedValue({ repositories: [] });
    const observed = {
      RepositoryName: REPO,
      ImageTagMutability: 'MUTABLE',
      ImageScanningConfiguration: { ScanOnPush: false },
      EncryptionConfiguration: { EncryptionType: 'AES256' },
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    const result = await provider.update('L', REPO, 'AWS::ECR::Repository', observed, observed);

    expect(result.attributes).toStrictEqual({});
  });

  it('records both attributes verbatim when the post-update describe carries them (the control)', async () => {
    const observed = {
      RepositoryName: REPO,
      ImageTagMutability: 'MUTABLE',
      ImageScanningConfiguration: { ScanOnPush: false },
      EncryptionConfiguration: { EncryptionType: 'AES256' },
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    const result = await provider.update('L', REPO, 'AWS::ECR::Repository', observed, observed);

    expect(result.attributes).toStrictEqual({ Arn: REPO_ARN, RepositoryUri: REPO_URI });
  });

  it('AES256 (default) repository: no-drift round-trip is a no-op (zero mutating SDK calls; KmsKey not pushed)', async () => {
    const observed = {
      RepositoryName: REPO,
      ImageTagMutability: 'MUTABLE',
      ImageScanningConfiguration: { ScanOnPush: false },
      EncryptionConfiguration: { EncryptionType: 'AES256' },
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    await provider.update('L', REPO, 'AWS::ECR::Repository', observed, observed);

    expect(countMutatingCalls()).toBe(0);

    expect(JSON.stringify(observed)).not.toContain('KmsKey');
  });

  it('KMS-encrypted repository: no-drift round-trip preserves KmsKey (no SDK calls)', async () => {
    const observed = {
      RepositoryName: REPO,
      ImageTagMutability: 'MUTABLE',
      ImageScanningConfiguration: { ScanOnPush: true },
      EncryptionConfiguration: {
        EncryptionType: 'KMS',
        KmsKey: 'arn:aws:kms:us-east-1:123:key/abcd',
      },
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    await provider.update('L', REPO, 'AWS::ECR::Repository', observed, observed);

    expect(countMutatingCalls()).toBe(0);
    expect((observed.EncryptionConfiguration as Record<string, unknown>)['KmsKey']).toBe(
      'arn:aws:kms:us-east-1:123:key/abcd'
    );
  });

  it('repository without lifecycle policy: no-drift round-trip does NOT leak `LifecyclePolicy: {}` placeholder', async () => {
    const observed = {
      RepositoryName: REPO,
      ImageTagMutability: 'MUTABLE',
      ImageScanningConfiguration: { ScanOnPush: false },
      EncryptionConfiguration: { EncryptionType: 'AES256' },
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    await provider.update('L', REPO, 'AWS::ECR::Repository', observed, observed);

    expect(countMutatingCalls()).toBe(0);
    const putLifecycleCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof PutLifecyclePolicyCommand
    );
    expect(putLifecycleCalls).toHaveLength(0);
  });

  it('repository with lifecycle policy: no-drift round-trip is a no-op', async () => {
    const observed = {
      RepositoryName: REPO,
      ImageTagMutability: 'MUTABLE',
      ImageScanningConfiguration: { ScanOnPush: false },
      EncryptionConfiguration: { EncryptionType: 'AES256' },
      LifecyclePolicy: { LifecyclePolicyText: '{"rules":[]}' },
      Tags: [{ Key: 'k', Value: 'v' }],
    };

    await provider.update('L', REPO, 'AWS::ECR::Repository', observed, observed);

    expect(countMutatingCalls()).toBe(0);
  });

  it('truthy-gate guard: clearing a lifecycle policy issues DeleteLifecyclePolicy (not a silent no-op)', async () => {
    const oldProps = {
      RepositoryName: REPO,
      LifecyclePolicy: { LifecyclePolicyText: '{"rules":[]}' },
    };
    const newProps = {
      RepositoryName: REPO,
    };

    await provider.update('L', REPO, 'AWS::ECR::Repository', newProps, oldProps);

    const deleteLifecycleCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof DeleteLifecyclePolicyCommand
    );
    expect(deleteLifecycleCalls).toHaveLength(1);
    expect((deleteLifecycleCalls[0]?.[0] as DeleteLifecyclePolicyCommand).input).toEqual({
      repositoryName: REPO,
    });
  });

  it('truthy-gate guard: clearing the repository policy issues DeleteRepositoryPolicy (not a silent no-op)', async () => {
    const oldProps = {
      RepositoryName: REPO,
      RepositoryPolicyText: '{"Version":"2012-10-17","Statement":[]}',
    };
    const newProps = {
      RepositoryName: REPO,
    };

    await provider.update('L', REPO, 'AWS::ECR::Repository', newProps, oldProps);

    const deleteRepoPolicyCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof DeleteRepositoryPolicyCommand
    );
    expect(deleteRepoPolicyCalls).toHaveLength(1);
  });
});
