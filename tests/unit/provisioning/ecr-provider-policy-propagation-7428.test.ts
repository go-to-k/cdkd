import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { CreateRepositoryCommand, SetRepositoryPolicyCommand } from '@aws-sdk/client-ecr';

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
import {
  isMarkedNonRetryable,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';

// go-to-k/cdkd#7428: ECR refuses a repository policy naming a role IAM has not
// propagated yet. The provider retries SetRepositoryPolicy itself, so the
// repository CreateRepository made is not created a second time.
const TYPE = 'AWS::ECR::Repository';
const REPO = 'my-repo';
const PRINCIPAL_NOT_FOUND = Object.assign(
  new Error(
    "Invalid parameter at 'PolicyText' failed to satisfy constraint: 'Principal not found'"
  ),
  { name: 'InvalidParameterException' }
);

describe('ECRProvider.create repository policy on a fresh principal (#7428)', () => {
  let provider: ECRProvider;

  beforeEach(() => {
    provider = new ECRProvider();
  });

  it('retries SetRepositoryPolicy until the principal propagates, creating the repository once', async () => {
    let policyCalls = 0;
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof CreateRepositoryCommand) {
        return { repository: { repositoryName: REPO, repositoryArn: 'arn', repositoryUri: 'uri' } };
      }
      if (cmd instanceof SetRepositoryPolicyCommand) {
        policyCalls += 1;
        if (policyCalls === 1) throw PRINCIPAL_NOT_FOUND;
      }
      return {};
    });

    const result = await provider.create('Repo', TYPE, {
      RepositoryName: REPO,
      RepositoryPolicyText: { Version: '2012-10-17', Statement: [] },
    });

    expect(result.physicalId).toBe(REPO);
    expect(policyCalls).toBe(2);
    const creates = mockSend.mock.calls.filter(([c]) => c instanceof CreateRepositoryCommand);
    expect(creates).toHaveLength(1);
  });

  it('when the principal never propagates, fails with AWS refusal, the repository created once', async () => {
    vi.useFakeTimers();
    try {
      mockSend.mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof CreateRepositoryCommand) return { repository: { repositoryName: REPO } };
        if (cmd instanceof SetRepositoryPolicyCommand) throw PRINCIPAL_NOT_FOUND;
        return {};
      });

      const pending = provider
        .create('Repo', TYPE, { RepositoryName: REPO, RepositoryPolicyText: { a: 1 } })
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(120_000);
      const err = (await pending) as Error;

      expect(err.message).toMatch(/Failed to create ECR Repository Repo/);
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect(retryClassificationText(err)).toContain("'Principal not found'");
      const creates = mockSend.mock.calls.filter(([c]) => c instanceof CreateRepositoryCommand);
      expect(creates).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry an access denial on the policy write', async () => {
    let policyCalls = 0;
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof CreateRepositoryCommand) return { repository: { repositoryName: REPO } };
      if (cmd instanceof SetRepositoryPolicyCommand) {
        policyCalls += 1;
        throw Object.assign(
          new Error('User: arn:aws:iam::1:user/x is not authorized to perform: ecr:SetRepositoryPolicy'),
          { name: 'AccessDeniedException' }
        );
      }
      return {};
    });

    await expect(
      provider.create('Repo', TYPE, { RepositoryName: REPO, RepositoryPolicyText: { a: 1 } })
    ).rejects.toThrow(/Failed to create ECR Repository Repo/);
    expect(policyCalls).toBe(1);
  });

  it('does not retry a policy refusal that is not the propagation race', async () => {
    let policyCalls = 0;
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof CreateRepositoryCommand) return { repository: { repositoryName: REPO } };
      if (cmd instanceof SetRepositoryPolicyCommand) {
        policyCalls += 1;
        throw Object.assign(new Error('Invalid repository policy provided'), {
          name: 'InvalidParameterException',
        });
      }
      return {};
    });

    await expect(
      provider.create('Repo', TYPE, { RepositoryName: REPO, RepositoryPolicyText: { a: 1 } })
    ).rejects.toThrow(/Failed to create ECR Repository Repo/);
    expect(policyCalls).toBe(1);
  });
});
