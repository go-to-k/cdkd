import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const region = vi.hoisted(() => ({ value: 'us-east-1' }));

vi.mock('@aws-sdk/client-codecommit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-codecommit')>();
  return {
    ...actual,
    CodeCommitClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve(region.value) },
    })),
  };
});

import {
  CreateRepositoryCommand,
  GetRepositoryCommand,
  RepositoryDoesNotExistException,
} from '@aws-sdk/client-codecommit';
import { CodeCommitRepositoryProvider } from '../../../../src/provisioning/providers/codecommit-repository-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';

const TYPE = 'AWS::CodeCommit::Repository';
const repositoryMetadata = {
  repositoryName: 'repo-1',
  repositoryId: '11111111-2222-4333-8444-555555555555',
  Arn: 'arn:aws:codecommit:us-east-1:123456789012:repo-1',
  cloneUrlHttp: 'https://example.invalid/repo-1',
  cloneUrlSsh: 'ssh://example.invalid/repo-1',
};

function sentNames(): string[] {
  return mockSend.mock.calls.map(([command]) => (command as object).constructor.name);
}

describe('CodeCommit repository copy identity (#9741)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    region.value = 'us-east-1';
  });

  it('create returns the repositoryId CreateRepository answered, with no added call', async () => {
    mockSend.mockResolvedValueOnce({ repositoryMetadata });
    const result = await new CodeCommitRepositoryProvider().create('R', TYPE, {
      RepositoryName: 'repo-1',
    });
    expect(result.copyIdentity).toBe(repositoryMetadata.repositoryId);
    expect(result.attributes).not.toHaveProperty('repositoryId');
    expect(sentNames()).toEqual([CreateRepositoryCommand.name]);
  });

  it('recreatedCopyIdentity reads the same value back', async () => {
    mockSend.mockResolvedValueOnce({ repositoryMetadata });
    const live = await new CodeCommitRepositoryProvider().recreatedCopyIdentity('repo-1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe(repositoryMetadata.repositoryId);
    expect(sentNames()).toEqual([GetRepositoryCommand.name]);
  });

  it('recreatedCopyIdentity answers not-found when the repository is gone', async () => {
    mockSend.mockRejectedValueOnce(
      new RepositoryDoesNotExistException({ message: 'gone', $metadata: {} })
    );
    const live = await new CodeCommitRepositoryProvider().recreatedCopyIdentity('repo-1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe(RESOURCE_NOT_FOUND);
  });

  it('recreatedCopyIdentity cannot tell through a client in another region', async () => {
    region.value = 'eu-west-1';
    const live = await new CodeCommitRepositoryProvider().recreatedCopyIdentity('repo-1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});
