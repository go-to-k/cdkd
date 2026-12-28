import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const mockS3Send = vi.hoisted(() => vi.fn());
// Mutable holder for the entries the mocked AdmZip instance returns per test.
const admZipState = vi.hoisted(() => ({
  entries: [] as Array<{ entryName: string; isDirectory: boolean; getData: () => Buffer }>,
}));

vi.mock('@aws-sdk/client-codecommit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-codecommit')>();
  return {
    ...actual,
    CodeCommitClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return {
    ...actual,
    S3Client: vi.fn(() => ({ send: mockS3Send })),
  };
});

vi.mock('adm-zip', () => ({
  default: vi.fn(() => ({
    getEntries: () => admZipState.entries,
  })),
}));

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

import { CodeCommitRepositoryProvider } from '../../../../src/provisioning/providers/codecommit-repository-provider.js';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../../src/types/resource.js';

/** Narrow a `readCurrentState` result to its property bag; fails on `RESOURCE_NOT_FOUND`. */
function bagOf(
  r: Record<string, unknown> | ResourceNotFound | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}
import {
  CreateCommitCommand,
  CreateRepositoryCommand,
  DeleteRepositoryCommand,
  GetRepositoryCommand,
  GetRepositoryTriggersCommand,
  ListTagsForResourceCommand,
  PutRepositoryTriggersCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateRepositoryDescriptionCommand,
  UpdateRepositoryEncryptionKeyCommand,
  UpdateRepositoryNameCommand,
  RepositoryDoesNotExistException,
} from '@aws-sdk/client-codecommit';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { ProvisioningError } from '../../../../src/utils/error-handler.js';
import { settleUnsettledPrevious } from '../../../../src/deployment/unsettled-convergence.js';
import { settleUnsettled } from '../../../../src/cli/commands/drift/report-json.js';
import { calculateResourceDrift } from '../../../../src/analyzer/drift-calculator.js';

const REPO_ARN = 'arn:aws:codecommit:us-east-1:123456789012:my-repo';
const REPO_ID = '12a345b6-bbb7-4bb6-90b0-8c9577a2d2b9';

function metadata(overrides: Record<string, unknown> = {}) {
  return {
    repositoryName: 'my-repo',
    repositoryId: REPO_ID,
    Arn: REPO_ARN,
    cloneUrlHttp: 'https://git-codecommit.us-east-1.amazonaws.com/v1/repos/my-repo',
    cloneUrlSsh: 'ssh://git-codecommit.us-east-1.amazonaws.com/v1/repos/my-repo',
    ...overrides,
  };
}

function notFound() {
  return new RepositoryDoesNotExistException({
    message: 'repository does not exist',
    $metadata: {},
  });
}

describe('CodeCommitRepositoryProvider', () => {
  let provider: CodeCommitRepositoryProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    // Restores vi.fn()'s default answer explicitly; `mockReset: true` in
    // vite.config.ts already resets every mock before each test.
    mockSend.mockImplementation(() => undefined);
    admZipState.entries = [];
    provider = new CodeCommitRepositoryProvider();
  });

  describe('create', () => {
    it('creates a repository with description, kms key, and tags (CFn Tag[] -> SDK map)', async () => {
      mockSend.mockResolvedValueOnce({
        repositoryMetadata: metadata({ kmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/k1' }),
      });

      const result = await provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
        RepositoryName: 'my-repo',
        RepositoryDescription: 'a description',
        KmsKeyId: 'alias/my-key',
        Tags: [
          { Key: 'env', Value: 'test' },
          { Key: 'team', Value: 'dev' },
        ],
      });

      expect(mockSend).toHaveBeenCalledTimes(1);
      const cmd = mockSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(CreateRepositoryCommand);
      expect(cmd.input).toEqual({
        repositoryName: 'my-repo',
        repositoryDescription: 'a description',
        kmsKeyId: 'alias/my-key',
        tags: { env: 'test', team: 'dev' },
      });
      expect(result.physicalId).toBe('my-repo');
      expect(result.attributes).toEqual({
        Arn: REPO_ARN,
        CloneUrlHttp: 'https://git-codecommit.us-east-1.amazonaws.com/v1/repos/my-repo',
        CloneUrlSsh: 'ssh://git-codecommit.us-east-1.amazonaws.com/v1/repos/my-repo',
        Name: 'my-repo',
        KmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/k1',
        RepositoryId: REPO_ID,
      });
    });

    it('omits optional fields when absent and generates a name when RepositoryName is missing', async () => {
      mockSend.mockResolvedValueOnce({
        repositoryMetadata: metadata({ repositoryName: 'generated-name' }),
      });

      const result = await provider.create('MyRepo', 'AWS::CodeCommit::Repository', {});

      const cmd = mockSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(CreateRepositoryCommand);
      expect(Object.keys(cmd.input)).toEqual(['repositoryName']);
      expect(typeof cmd.input.repositoryName).toBe('string');
      expect(cmd.input.repositoryName.length).toBeGreaterThan(0);
      expect(result.physicalId).toBe('generated-name');
    });

    it('wraps SDK errors in ProvisioningError', async () => {
      mockSend.mockRejectedValueOnce(new Error('boom'));

      await expect(
        provider.create('MyRepo', 'AWS::CodeCommit::Repository', { RepositoryName: 'my-repo' })
      ).rejects.toBeInstanceOf(ProvisioningError);
    });

    // Issue #3077: a metadata member CreateRepository did not return (no KMS
    // key on an AWS-managed-key repository) is ABSENT from the cached map,
    // never `''` and never a present-but-`undefined` key -- the `toAttributes`
    // helper used to spell every member `?? ''`.
    it('omits a metadata member the response lacks from the attribute map', async () => {
      mockSend.mockResolvedValueOnce({
        repositoryMetadata: {
          repositoryName: 'my-repo',
          repositoryId: REPO_ID,
          Arn: REPO_ARN,
        },
      });

      const result = await provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
        RepositoryName: 'my-repo',
      });

      expect(result.attributes).toStrictEqual({
        Arn: REPO_ARN,
        Name: 'my-repo',
        RepositoryId: REPO_ID,
      });
    });

    it('wraps a metadata-less CreateRepository response in ProvisioningError', async () => {
      mockSend.mockResolvedValueOnce({});

      await expect(
        provider.create('MyRepo', 'AWS::CodeCommit::Repository', { RepositoryName: 'my-repo' })
      ).rejects.toBeInstanceOf(ProvisioningError);
    });

    it('coerces tag-value edge shapes: number/boolean stringified, nullish / object value -> empty string', async () => {
      mockSend.mockResolvedValueOnce({ repositoryMetadata: metadata() });

      await provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
        RepositoryName: 'my-repo',
        Tags: [
          { Key: 'num', Value: 42 },
          { Key: 'bool', Value: true },
          { Key: 'nullish', Value: null },
          { Key: 'obj', Value: { Ref: 'X' } },
        ],
      });

      const cmd = mockSend.mock.calls[0][0];
      expect(cmd.input.tags).toEqual({ num: '42', bool: 'true', nullish: '', obj: '' });
    });

    it('omits the tags field entirely when Tags is an empty list', async () => {
      mockSend.mockResolvedValueOnce({ repositoryMetadata: metadata() });

      await provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
        RepositoryName: 'my-repo',
        Tags: [],
      });

      expect('tags' in mockSend.mock.calls[0][0].input).toBe(false);
    });
  });

  describe('create with Code seed', () => {
    it('unpacks the S3 zip and seeds the initial commit via CreateCommit (default branch main)', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // CreateRepository
        .mockResolvedValueOnce({ commitId: 'abc123' }); // CreateCommit
      mockS3Send.mockResolvedValueOnce({
        Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) },
      });
      admZipState.entries = [
        { entryName: 'README.md', isDirectory: false, getData: () => Buffer.from('# hi') },
        { entryName: 'src/', isDirectory: true, getData: () => Buffer.from('') },
        { entryName: 'src/index.js', isDirectory: false, getData: () => Buffer.from('x') },
      ];

      const result = await provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
        RepositoryName: 'my-repo',
        Code: { S3: { Bucket: 'seed-bucket', Key: 'seed.zip' } },
      });

      // GetObject with no VersionId
      expect(mockS3Send).toHaveBeenCalledTimes(1);
      const s3cmd = mockS3Send.mock.calls[0][0];
      expect(s3cmd).toBeInstanceOf(GetObjectCommand);
      expect(s3cmd.input).toEqual({ Bucket: 'seed-bucket', Key: 'seed.zip' });

      // CreateCommit carries only file entries (directory skipped), on main.
      const commitCmd = mockSend.mock.calls[1][0];
      expect(commitCmd).toBeInstanceOf(CreateCommitCommand);
      expect(commitCmd.input.repositoryName).toBe('my-repo');
      expect(commitCmd.input.branchName).toBe('main');
      expect(commitCmd.input.commitMessage).toBe('Initial commit');
      expect(commitCmd.input.putFiles.map((f: { filePath: string }) => f.filePath)).toEqual([
        'README.md',
        'src/index.js',
      ]);
      expect(result.physicalId).toBe('my-repo');
    });

    it('honors an explicit BranchName and ObjectVersion', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() })
        .mockResolvedValueOnce({ commitId: 'abc123' });
      mockS3Send.mockResolvedValueOnce({
        Body: { transformToByteArray: async () => new Uint8Array([1]) },
      });
      admZipState.entries = [
        { entryName: 'f.txt', isDirectory: false, getData: () => Buffer.from('a') },
      ];

      await provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
        RepositoryName: 'my-repo',
        Code: {
          BranchName: 'develop',
          S3: { Bucket: 'b', Key: 'k.zip', ObjectVersion: 'v42' },
        },
      });

      expect(mockS3Send.mock.calls[0][0].input).toEqual({
        Bucket: 'b',
        Key: 'k.zip',
        VersionId: 'v42',
      });
      expect(mockSend.mock.calls[1][0].input.branchName).toBe('develop');
    });

    it('skips the seed commit (no CreateCommit) when the zip has no file entries', async () => {
      mockSend.mockResolvedValueOnce({ repositoryMetadata: metadata() }); // CreateRepository only
      mockS3Send.mockResolvedValueOnce({
        Body: { transformToByteArray: async () => new Uint8Array([1]) },
      });
      admZipState.entries = [{ entryName: 'emptydir/', isDirectory: true, getData: () => Buffer.from('') }];

      const result = await provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
        RepositoryName: 'my-repo',
        Code: { S3: { Bucket: 'b', Key: 'k.zip' } },
      });

      expect(result.physicalId).toBe('my-repo');
      expect(mockSend).toHaveBeenCalledTimes(1); // no CreateCommit
    });

    it('rejects a Code.S3 with a missing Bucket/Key and rolls back the repository', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // CreateRepository
        .mockResolvedValueOnce({}); // DeleteRepository (rollback)

      await expect(
        provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
          RepositoryName: 'my-repo',
          Code: { S3: { Key: 'k.zip' } }, // no Bucket
        })
      ).rejects.toBeInstanceOf(ProvisioningError);

      // Rollback deleted the just-created repository.
      const deleteCmd = mockSend.mock.calls[1][0];
      expect(deleteCmd).toBeInstanceOf(DeleteRepositoryCommand);
      expect(deleteCmd.input).toEqual({ repositoryName: 'my-repo' });
    });

    it('rolls back (deletes) the repository when the S3 download fails', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // CreateRepository
        .mockResolvedValueOnce({}); // DeleteRepository (rollback)
      mockS3Send.mockRejectedValueOnce(new Error('access denied'));

      await expect(
        provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
          RepositoryName: 'my-repo',
          Code: { S3: { Bucket: 'b', Key: 'k.zip' } },
        })
      ).rejects.toBeInstanceOf(ProvisioningError);

      expect(mockSend.mock.calls[1][0]).toBeInstanceOf(DeleteRepositoryCommand);
    });

    it('rejects a Code.S3 with a missing Key and rolls back the repository', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // CreateRepository
        .mockResolvedValueOnce({}); // DeleteRepository (rollback)

      await expect(
        provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
          RepositoryName: 'my-repo',
          Code: { S3: { Bucket: 'b' } }, // no Key
        })
      ).rejects.toBeInstanceOf(ProvisioningError);

      expect(mockSend.mock.calls[1][0]).toBeInstanceOf(DeleteRepositoryCommand);
    });

    it('rolls back when the S3 GetObject returns an empty body', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // CreateRepository
        .mockResolvedValueOnce({}); // DeleteRepository (rollback)
      mockS3Send.mockResolvedValueOnce({ Body: undefined }); // empty body

      await expect(
        provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
          RepositoryName: 'my-repo',
          Code: { S3: { Bucket: 'b', Key: 'k.zip' } },
        })
      ).rejects.toBeInstanceOf(ProvisioningError);

      expect(mockSend.mock.calls[1][0]).toBeInstanceOf(DeleteRepositoryCommand);
    });

    it('still surfaces the original error when the rollback DeleteRepository also fails', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // CreateRepository
        .mockRejectedValueOnce(new Error('cleanup boom')); // DeleteRepository (rollback) fails
      mockS3Send.mockRejectedValueOnce(new Error('seed download failed'));

      // The cleanup failure is swallowed; the ORIGINAL post-create error is
      // re-thrown (wrapped as ProvisioningError). Message carries the seed
      // failure, not the cleanup failure.
      await expect(
        provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
          RepositoryName: 'my-repo',
          Code: { S3: { Bucket: 'b', Key: 'k.zip' } },
        })
      ).rejects.toThrow(/seed download failed/);

      expect(mockSend.mock.calls[1][0]).toBeInstanceOf(DeleteRepositoryCommand);
    });
  });

  describe('create with Triggers', () => {
    it('applies Triggers via PutRepositoryTriggers (CFn PascalCase -> SDK camelCase)', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // CreateRepository
        .mockResolvedValueOnce({ configurationId: 'cfg-1' }); // PutRepositoryTriggers

      await provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
        RepositoryName: 'my-repo',
        Triggers: [
          {
            Name: 'notify',
            DestinationArn: 'arn:aws:sns:us-east-1:123456789012:topic',
            CustomData: 'ping',
            Branches: ['main'],
            Events: ['all'],
          },
        ],
      });

      const putCmd = mockSend.mock.calls[1][0];
      expect(putCmd).toBeInstanceOf(PutRepositoryTriggersCommand);
      expect(putCmd.input).toEqual({
        repositoryName: 'my-repo',
        triggers: [
          {
            name: 'notify',
            destinationArn: 'arn:aws:sns:us-east-1:123456789012:topic',
            customData: 'ping',
            branches: ['main'],
            events: ['all'],
          },
        ],
      });
    });

    it('omits optional customData but ALWAYS emits branches ([]) when absent (CodeCommit rejects null branches)', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() })
        .mockResolvedValueOnce({ configurationId: 'cfg-1' });

      await provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
        RepositoryName: 'my-repo',
        Triggers: [
          {
            Name: 't',
            DestinationArn: 'arn:aws:sns:us-east-1:123456789012:topic',
            Events: ['createReference', 'deleteReference'],
          },
        ],
      });

      // branches defaults to [] (all branches) — PutRepositoryTriggers fails
      // with "branch name list cannot be null" if the field is absent.
      expect(mockSend.mock.calls[1][0].input.triggers[0]).toEqual({
        name: 't',
        destinationArn: 'arn:aws:sns:us-east-1:123456789012:topic',
        events: ['createReference', 'deleteReference'],
        branches: [],
      });
    });

    it('coerces non-string trigger field shapes (number/boolean scalar -> string; object CustomData -> "")', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() })
        .mockResolvedValueOnce({ configurationId: 'cfg-1' });

      await provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
        RepositoryName: 'my-repo',
        Triggers: [
          {
            Name: 42, // number -> '42'
            DestinationArn: 'arn:aws:sns:us-east-1:123456789012:topic',
            CustomData: { Ref: 'X' }, // object -> ''
            Branches: ['main', 7], // mixed -> ['main', '7']
            Events: ['all', true], // boolean -> 'true'
          },
        ],
      });

      expect(mockSend.mock.calls[1][0].input.triggers[0]).toEqual({
        name: '42',
        destinationArn: 'arn:aws:sns:us-east-1:123456789012:topic',
        events: ['all', 'true'],
        branches: ['main', '7'],
        customData: '',
      });
    });

    it('does NOT call PutRepositoryTriggers when the Triggers array is empty', async () => {
      mockSend.mockResolvedValueOnce({ repositoryMetadata: metadata() });

      await provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
        RepositoryName: 'my-repo',
        Triggers: [],
      });

      expect(mockSend).toHaveBeenCalledTimes(1); // CreateRepository only
    });

    it('rolls back the repository when PutRepositoryTriggers fails on create', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // CreateRepository
        .mockRejectedValueOnce(new Error('invalid destinationArn')) // PutRepositoryTriggers
        .mockResolvedValueOnce({}); // DeleteRepository (rollback)

      await expect(
        provider.create('MyRepo', 'AWS::CodeCommit::Repository', {
          RepositoryName: 'my-repo',
          Triggers: [{ Name: 'bad', DestinationArn: 'nope', Events: ['all'] }],
        })
      ).rejects.toBeInstanceOf(ProvisioningError);

      expect(mockSend.mock.calls[2][0]).toBeInstanceOf(DeleteRepositoryCommand);
    });
  });

  describe('update', () => {
    it('updates description when changed', async () => {
      mockSend
        .mockResolvedValueOnce({}) // UpdateRepositoryDescription
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }); // final GetRepository

      const result = await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        { RepositoryName: 'my-repo', RepositoryDescription: 'new desc' },
        { RepositoryName: 'my-repo', RepositoryDescription: 'old desc' }
      );

      const cmd = mockSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateRepositoryDescriptionCommand);
      expect(cmd.input).toEqual({ repositoryName: 'my-repo', repositoryDescription: 'new desc' });
      expect(result).toEqual({
        physicalId: 'my-repo',
        wasReplaced: false,
        attributes: expect.objectContaining({ Arn: REPO_ARN, RepositoryId: REPO_ID }),
      });
    });

    it('clears the description with an empty string when the property is removed', async () => {
      mockSend
        .mockResolvedValueOnce({}) // UpdateRepositoryDescription
        .mockResolvedValueOnce({ repositoryMetadata: metadata() });

      await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        { RepositoryName: 'my-repo' },
        { RepositoryName: 'my-repo', RepositoryDescription: 'old desc' }
      );

      const cmd = mockSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateRepositoryDescriptionCommand);
      expect(cmd.input).toEqual({ repositoryName: 'my-repo', repositoryDescription: '' });
    });

    it('renames in place via UpdateRepositoryName and returns the new physicalId (CFn parity — no replacement)', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // GetRepository(old): id before the rename (#4042)
        .mockResolvedValueOnce({}) // UpdateRepositoryName
        .mockResolvedValueOnce({ repositoryMetadata: metadata({ repositoryName: 'new-name' }) });

      const result = await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        { RepositoryName: 'new-name' },
        { RepositoryName: 'my-repo' }
      );

      expect(mockSend.mock.calls[0][0].input).toEqual({ repositoryName: 'my-repo' });
      const renameCmd = mockSend.mock.calls[1][0];
      expect(renameCmd).toBeInstanceOf(UpdateRepositoryNameCommand);
      expect(renameCmd.input).toEqual({ oldName: 'my-repo', newName: 'new-name' });
      const getCmd = mockSend.mock.calls[2][0];
      expect(getCmd).toBeInstanceOf(GetRepositoryCommand);
      expect(getCmd.input).toEqual({ repositoryName: 'new-name' });
      expect(result.physicalId).toBe('new-name');
      expect(result.wasReplaced).toBe(false);
    });

    it('rename + description change: every follow-up call targets the NEW name (rename runs first)', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // GetRepository(old) (#4042)
        .mockResolvedValueOnce({}) // UpdateRepositoryName
        .mockResolvedValueOnce({}) // UpdateRepositoryDescription
        .mockResolvedValueOnce({ repositoryMetadata: metadata({ repositoryName: 'new-name' }) });

      const result = await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        { RepositoryName: 'new-name', RepositoryDescription: 'new desc' },
        { RepositoryName: 'my-repo', RepositoryDescription: 'old desc' }
      );

      expect(mockSend.mock.calls[1][0]).toBeInstanceOf(UpdateRepositoryNameCommand);
      const descCmd = mockSend.mock.calls[2][0];
      expect(descCmd).toBeInstanceOf(UpdateRepositoryDescriptionCommand);
      expect(descCmd.input.repositoryName).toBe('new-name');
      const getCmd = mockSend.mock.calls[3][0];
      expect(getCmd).toBeInstanceOf(GetRepositoryCommand);
      expect(getCmd.input.repositoryName).toBe('new-name');
      expect(result.physicalId).toBe('new-name');
    });

    it('rename retry-safety: a retry after this run renamed the SAME repository (matching id) adopts it (#4042)', async () => {
      mockSend
        // Attempt 1: id read, rename lands, the description write fails.
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // GetRepository(old)
        .mockResolvedValueOnce({}) // UpdateRepositoryName
        .mockRejectedValueOnce(new Error('throttled')) // UpdateRepositoryDescription
        // Attempt 2 (the engine's retry, same provider instance, OLD physicalId).
        .mockRejectedValueOnce(notFound()) // GetRepository(old): gone, the rename landed
        .mockResolvedValueOnce({ repositoryMetadata: metadata({ repositoryName: 'new-name' }) }) // probe
        .mockResolvedValueOnce({}) // UpdateRepositoryDescription
        .mockResolvedValueOnce({ repositoryMetadata: metadata({ repositoryName: 'new-name' }) }); // final

      const props = { RepositoryName: 'new-name', RepositoryDescription: 'd' };
      await expect(
        provider.update('MyRepo', 'my-repo', 'AWS::CodeCommit::Repository', props, {
          RepositoryName: 'my-repo',
        })
      ).rejects.toBeInstanceOf(ProvisioningError);
      const result = await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        props,
        { RepositoryName: 'my-repo' }
      );

      const probeCmd = mockSend.mock.calls[4][0];
      expect(probeCmd).toBeInstanceOf(GetRepositoryCommand);
      expect(probeCmd.input.repositoryName).toBe('new-name');
      expect(mockSend.mock.calls[5][0]).toBeInstanceOf(UpdateRepositoryDescriptionCommand);
      expect(mockSend.mock.calls[5][0].input.repositoryName).toBe('new-name');
      expect(result.physicalId).toBe('new-name');
      expect(result.wasReplaced).toBe(false);
    });

    it('rename retry-safety: old name gone at the id read + newName also missing -> fails, nothing sent', async () => {
      mockSend
        .mockRejectedValueOnce(notFound()) // GetRepository(old)
        .mockRejectedValueOnce(notFound()); // GetRepository(newName) probe

      await expect(
        provider.update(
          'MyRepo',
          'my-repo',
          'AWS::CodeCommit::Repository',
          { RepositoryName: 'new-name' },
          { RepositoryName: 'my-repo' }
        )
      ).rejects.toThrow(/Failed to update CodeCommit Repository MyRepo/);
      expect(mockSend.mock.calls.map((c) => c[0].constructor.name)).toEqual([
        'GetRepositoryCommand',
        'GetRepositoryCommand',
      ]);
    });

    it('updates the encryption key when KmsKeyId changed', async () => {
      mockSend
        .mockResolvedValueOnce({}) // UpdateRepositoryEncryptionKey
        .mockResolvedValueOnce({ repositoryMetadata: metadata() });

      await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        { RepositoryName: 'my-repo', KmsKeyId: 'alias/new-key' },
        { RepositoryName: 'my-repo', KmsKeyId: 'alias/old-key' }
      );

      const cmd = mockSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateRepositoryEncryptionKeyCommand);
      expect(cmd.input).toEqual({ repositoryName: 'my-repo', kmsKeyId: 'alias/new-key' });
    });

    it('reverts to the AWS-managed key when KmsKeyId is removed', async () => {
      mockSend
        .mockResolvedValueOnce({}) // UpdateRepositoryEncryptionKey
        .mockResolvedValueOnce({ repositoryMetadata: metadata() });

      await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        { RepositoryName: 'my-repo' },
        { RepositoryName: 'my-repo', KmsKeyId: 'alias/old-key' }
      );

      const cmd = mockSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateRepositoryEncryptionKeyCommand);
      expect(cmd.input).toEqual({ repositoryName: 'my-repo', kmsKeyId: 'alias/aws/codecommit' });
    });

    it('adds and removes tags (partial removal untags only the dropped keys)', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // GetRepository (arn for tagging)
        .mockResolvedValueOnce({}) // UntagResource
        .mockResolvedValueOnce({}) // TagResource
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }); // final GetRepository

      await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        {
          RepositoryName: 'my-repo',
          Tags: [{ Key: 'keep', Value: 'v2' }],
        },
        {
          RepositoryName: 'my-repo',
          Tags: [
            { Key: 'keep', Value: 'v1' },
            { Key: 'drop', Value: 'x' },
          ],
        }
      );

      const untagCmd = mockSend.mock.calls[1][0];
      expect(untagCmd).toBeInstanceOf(UntagResourceCommand);
      expect(untagCmd.input).toEqual({ resourceArn: REPO_ARN, tagKeys: ['drop'] });
      const tagCmd = mockSend.mock.calls[2][0];
      expect(tagCmd).toBeInstanceOf(TagResourceCommand);
      expect(tagCmd.input).toEqual({ resourceArn: REPO_ARN, tags: { keep: 'v2' } });
    });

    it('untags a dropped tag whose key is `constructor` (#3515)', async () => {
      // #3515 update() removedKeys: `k in newTagMap` found `constructor` on
      // Object.prototype, so the dropped tag was never untagged.
      // Route by command type (no `*Once` queue): the pre-fix path sends one
      // fewer command, so a sequential primer would sit unconsumed.
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof GetRepositoryCommand) {
          return Promise.resolve({ repositoryMetadata: metadata() });
        }
        if (cmd instanceof UntagResourceCommand || cmd instanceof TagResourceCommand) {
          return Promise.resolve({});
        }
        return Promise.reject(new Error(`Unexpected command: ${(cmd as object).constructor.name}`));
      });

      await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        { RepositoryName: 'my-repo', Tags: [{ Key: 'keep', Value: 'v' }] },
        {
          RepositoryName: 'my-repo',
          Tags: [
            { Key: 'keep', Value: 'v' },
            { Key: 'constructor', Value: 'x' },
          ],
        }
      );

      const untagCalls = mockSend.mock.calls.filter((c) => c[0] instanceof UntagResourceCommand);
      expect(untagCalls.map((c) => c[0].input)).toEqual([
        { resourceArn: REPO_ARN, tagKeys: ['constructor'] },
      ]);
    });

    it('removes ALL tags when the Tags property is dropped entirely (issue #981 regression class)', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // GetRepository (arn)
        .mockResolvedValueOnce({}) // UntagResource
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }); // final GetRepository

      await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        { RepositoryName: 'my-repo' },
        {
          RepositoryName: 'my-repo',
          Tags: [
            { Key: 'a', Value: '1' },
            { Key: 'b', Value: '2' },
          ],
        }
      );

      const untagCmd = mockSend.mock.calls[1][0];
      expect(untagCmd).toBeInstanceOf(UntagResourceCommand);
      expect(untagCmd.input).toEqual({ resourceArn: REPO_ARN, tagKeys: ['a', 'b'] });
      // No TagResource call — the new set is empty.
      const tagCalls = mockSend.mock.calls.filter((c) => c[0] instanceof TagResourceCommand);
      expect(tagCalls).toHaveLength(0);
    });

    it('a pure re-order of the Tags list is NOT a tag change (no Untag/Tag churn)', async () => {
      mockSend.mockResolvedValueOnce({ repositoryMetadata: metadata() }); // final GetRepository only

      await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        {
          RepositoryName: 'my-repo',
          Tags: [
            { Key: 'b', Value: '2' },
            { Key: 'a', Value: '1' },
          ],
        },
        {
          RepositoryName: 'my-repo',
          Tags: [
            { Key: 'a', Value: '1' },
            { Key: 'b', Value: '2' },
          ],
        }
      );

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetRepositoryCommand);
    });

    it('no-ops (single GetRepository only) when nothing changed', async () => {
      mockSend.mockResolvedValueOnce({ repositoryMetadata: metadata() });

      const result = await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        { RepositoryName: 'my-repo', RepositoryDescription: 'same' },
        { RepositoryName: 'my-repo', RepositoryDescription: 'same' }
      );

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetRepositoryCommand);
      expect(result.physicalId).toBe('my-repo');
    });

    it('applies changed Triggers via PutRepositoryTriggers (full replace)', async () => {
      mockSend
        .mockResolvedValueOnce({ configurationId: 'cfg-2' }) // PutRepositoryTriggers
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }); // final GetRepository

      await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        {
          RepositoryName: 'my-repo',
          Triggers: [
            { Name: 't', DestinationArn: 'arn:aws:sns:us-east-1:1:new', Events: ['all'] },
          ],
        },
        {
          RepositoryName: 'my-repo',
          Triggers: [
            { Name: 't', DestinationArn: 'arn:aws:sns:us-east-1:1:old', Events: ['all'] },
          ],
        }
      );

      const putCmd = mockSend.mock.calls[0][0];
      expect(putCmd).toBeInstanceOf(PutRepositoryTriggersCommand);
      expect(putCmd.input.triggers[0].destinationArn).toBe('arn:aws:sns:us-east-1:1:new');
    });

    it('clears all triggers with an empty array when the Triggers property is removed', async () => {
      mockSend
        .mockResolvedValueOnce({ configurationId: 'cfg-3' }) // PutRepositoryTriggers([])
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }); // final GetRepository

      await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        { RepositoryName: 'my-repo' }, // Triggers dropped
        {
          RepositoryName: 'my-repo',
          Triggers: [
            { Name: 't', DestinationArn: 'arn:aws:sns:us-east-1:1:old', Events: ['all'] },
          ],
        }
      );

      const putCmd = mockSend.mock.calls[0][0];
      expect(putCmd).toBeInstanceOf(PutRepositoryTriggersCommand);
      expect(putCmd.input).toEqual({ repositoryName: 'my-repo', triggers: [] });
    });

    it('does NOT call PutRepositoryTriggers when the Triggers block is unchanged (incl. re-order-stable fields)', async () => {
      mockSend.mockResolvedValueOnce({ repositoryMetadata: metadata() }); // final GetRepository only

      await provider.update(
        'MyRepo',
        'my-repo',
        'AWS::CodeCommit::Repository',
        {
          RepositoryName: 'my-repo',
          Triggers: [
            { Name: 't', DestinationArn: 'arn:aws:sns:us-east-1:1:x', Branches: ['main'], Events: ['all'] },
          ],
        },
        {
          RepositoryName: 'my-repo',
          Triggers: [
            { Name: 't', DestinationArn: 'arn:aws:sns:us-east-1:1:x', Branches: ['main'], Events: ['all'] },
          ],
        }
      );

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetRepositoryCommand);
    });

    it('wraps SDK errors in ProvisioningError', async () => {
      mockSend.mockRejectedValueOnce(new Error('boom'));

      await expect(
        provider.update(
          'MyRepo',
          'my-repo',
          'AWS::CodeCommit::Repository',
          { RepositoryDescription: 'new' },
          { RepositoryDescription: 'old' }
        )
      ).rejects.toBeInstanceOf(ProvisioningError);
    });
  });

  describe('delete', () => {
    it('deletes the repository by name', async () => {
      mockSend.mockResolvedValueOnce({ repositoryId: REPO_ID });

      await provider.delete('MyRepo', 'my-repo', 'AWS::CodeCommit::Repository');

      expect(mockSend).toHaveBeenCalledTimes(1);
      const cmd = mockSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(DeleteRepositoryCommand);
      expect(cmd.input).toEqual({ repositoryName: 'my-repo' });
    });

    it('treats a null repositoryId (already-deleted repo) as idempotent success when regions match', async () => {
      // DeleteRepository does NOT throw for a missing repository — it
      // returns a null repositoryId. The region check must still run on
      // that path (it is the main not-found shape for this API).
      mockSend.mockResolvedValueOnce({});

      await expect(
        provider.delete('MyRepo', 'my-repo', 'AWS::CodeCommit::Repository', undefined, {
          expectedRegion: 'us-east-1',
        })
      ).resolves.toBeUndefined();
    });

    it('refuses the null-repositoryId success when the client region does not match the state region', async () => {
      mockSend.mockResolvedValueOnce({});

      await expect(
        provider.delete('MyRepo', 'my-repo', 'AWS::CodeCommit::Repository', undefined, {
          expectedRegion: 'ap-northeast-1',
        })
      ).rejects.toThrow(/region/i);
    });

    it('null repositoryId with no DeleteContext is treated as success (no region to verify against)', async () => {
      mockSend.mockResolvedValueOnce({});

      await expect(
        provider.delete('MyRepo', 'my-repo', 'AWS::CodeCommit::Repository')
      ).resolves.toBeUndefined();
    });

    it('treats RepositoryDoesNotExist as idempotent success when regions match', async () => {
      mockSend.mockRejectedValueOnce(notFound());

      await expect(
        provider.delete('MyRepo', 'my-repo', 'AWS::CodeCommit::Repository', undefined, {
          expectedRegion: 'us-east-1',
        })
      ).resolves.toBeUndefined();
    });

    it('refuses NotFound-as-success when the client region does not match the state region', async () => {
      mockSend.mockRejectedValueOnce(notFound());

      await expect(
        provider.delete('MyRepo', 'my-repo', 'AWS::CodeCommit::Repository', undefined, {
          expectedRegion: 'ap-northeast-1',
        })
      ).rejects.toThrow(/region/i);
    });

    it('wraps other SDK errors in ProvisioningError', async () => {
      mockSend.mockRejectedValueOnce(new Error('boom'));

      await expect(
        provider.delete('MyRepo', 'my-repo', 'AWS::CodeCommit::Repository')
      ).rejects.toBeInstanceOf(ProvisioningError);
    });
  });

  describe('getAttribute', () => {
    it('returns the physicalId for Name without an API call', async () => {
      const value = await provider.getAttribute('my-repo', 'AWS::CodeCommit::Repository', 'Name');
      expect(value).toBe('my-repo');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each([
      ['Arn', REPO_ARN],
      ['CloneUrlHttp', 'https://git-codecommit.us-east-1.amazonaws.com/v1/repos/my-repo'],
      ['CloneUrlSsh', 'ssh://git-codecommit.us-east-1.amazonaws.com/v1/repos/my-repo'],
      ['KmsKeyId', 'arn:aws:kms:us-east-1:123456789012:key/k1'],
    ])('fetches %s via GetRepository', async (attr, expected) => {
      mockSend.mockResolvedValueOnce({
        repositoryMetadata: metadata({ kmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/k1' }),
      });

      const value = await provider.getAttribute('my-repo', 'AWS::CodeCommit::Repository', attr);

      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetRepositoryCommand);
      expect(value).toBe(expected);
    });

    it('returns undefined for unknown attributes', async () => {
      const value = await provider.getAttribute('my-repo', 'AWS::CodeCommit::Repository', 'Nope');
      expect(value).toBeUndefined();
    });
  });

  describe('import', () => {
    function makeInput(
      overrides: Partial<{
        knownPhysicalId: string;
        properties: Record<string, unknown>;
      }> = {}
    ) {
      return {
        logicalId: 'MyRepo',
        resourceType: 'AWS::CodeCommit::Repository',
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: {},
        ...overrides,
      };
    }

    it('explicit override: verifies via GetRepository and returns physicalId + attributes', async () => {
      mockSend.mockResolvedValueOnce({ repositoryMetadata: metadata() });

      const result = await provider.import(makeInput({ knownPhysicalId: 'my-repo' }));

      expect(mockSend).toHaveBeenCalledTimes(1);
      const cmd = mockSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(GetRepositoryCommand);
      expect(cmd.input).toEqual({ repositoryName: 'my-repo' });
      expect(result).toEqual({
        physicalId: 'my-repo',
        attributesFromAws: true,
        attributes: expect.objectContaining({ Arn: REPO_ARN, RepositoryId: REPO_ID }),
      });
    });

    it('template RepositoryName: verifies via GetRepository', async () => {
      mockSend.mockResolvedValueOnce({ repositoryMetadata: metadata() });

      const result = await provider.import(
        makeInput({ properties: { RepositoryName: 'my-repo' } })
      );

      expect(result?.physicalId).toBe('my-repo');
    });

    it('explicit override not found: returns null', async () => {
      mockSend.mockRejectedValueOnce(notFound());

      const result = await provider.import(makeInput({ knownPhysicalId: 'gone' }));

      expect(result).toBeNull();
    });

    it('returns null without any AWS call when no override / name is supplied (no aws:cdk:path tag walk)', async () => {
      // The aws:cdk:path tag walk is gone (issue #1134): AWS rejects
      // aws:-prefixed tag writes, so the tag never exists on a real resource.
      // With no explicit override / RepositoryName the provider resolves
      // nothing and returns null immediately — the import flow relies on
      // --resource / CFn lookup.
      const result = await provider.import(makeInput());
      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });

    describe("by CloudFormation's id, the repository id", () => {
      const byCfnId = (properties: Record<string, unknown>, knownPhysicalId = REPO_ID) =>
        provider.import({
          ...makeInput({ knownPhysicalId, properties }),
          knownPhysicalIdFromCloudFormation: true,
        });
      const sent = () =>
        mockSend.mock.calls.map(([cmd]) => [cmd.constructor.name.replace('Command', ''), cmd.input]);

      it('takes one read when the template gives the name', async () => {
        mockSend.mockResolvedValueOnce({ repositoryMetadata: metadata() });
        expect(await byCfnId({ RepositoryName: 'my-repo' })).toEqual({
          physicalId: 'my-repo',
          attributes: expect.objectContaining({ Arn: REPO_ARN, RepositoryId: REPO_ID }),
        });
        expect(sent()).toEqual([['GetRepository', { repositoryName: 'my-repo' }]]);
      });

      it('lists the repositories, page by page, when the name is not known', async () => {
        mockSend
          .mockResolvedValueOnce({
            repositories: [{ repositoryName: 'a', repositoryId: 'other' }],
            nextToken: 't',
          })
          .mockResolvedValueOnce({
            repositories: [{ repositoryName: 'my-repo', repositoryId: REPO_ID }],
            nextToken: 'u',
          })
          .mockResolvedValueOnce({ repositoryMetadata: metadata() });
        const result = await byCfnId({ RepositoryName: { 'Fn::GetAtt': ['Q', 'QueueName'] } });
        expect(result?.physicalId).toBe('my-repo');
        expect(sent()).toEqual([
          ['ListRepositories', {}],
          ['ListRepositories', { nextToken: 't' }],
          ['GetRepository', { repositoryName: 'my-repo' }],
        ]);
      });

      it.each([
        ['another repository holds the name', () => mockSend.mockResolvedValueOnce({
          repositoryMetadata: metadata({ repositoryId: 'other' }),
        })],
        ['no repository has the name', () => mockSend.mockRejectedValueOnce(notFound())],
      ])('finds the renamed repository when %s', async (_why, answerName) => {
        answerName();
        mockSend
          .mockResolvedValueOnce({
            repositories: [{ repositoryName: 'renamed', repositoryId: REPO_ID }],
          })
          .mockResolvedValueOnce({ repositoryMetadata: metadata({ repositoryName: 'renamed' }) });
        const result = await byCfnId({ RepositoryName: 'my-repo' });
        expect(result?.physicalId).toBe('renamed');
      });

      it('never adopts the repository that holds the name under another id', async () => {
        mockSend
          .mockResolvedValueOnce({ repositoryMetadata: metadata({ repositoryId: 'other' }) })
          .mockResolvedValueOnce({
            repositories: [{ repositoryName: 'my-repo', repositoryId: 'other' }],
          });
        expect(await byCfnId({ RepositoryName: 'my-repo' })).toBeNull();
      });

      it('does not adopt a repository that took the listed name before it was read', async () => {
        mockSend
          .mockResolvedValueOnce({
            repositories: [{ repositoryName: 'my-repo', repositoryId: REPO_ID }],
          })
          .mockResolvedValueOnce({ repositoryMetadata: metadata({ repositoryId: 'other' }) });
        expect(await byCfnId({})).toBeNull();
      });

      it.each(['{{resolve:ssm:/app/repo:1}}', 'app.git', 'a'.repeat(101)])(
        'lists for a template name that is no repository name: %s',
        async (name) => {
          mockSend
            .mockResolvedValueOnce({
              repositories: [{ repositoryName: 'my-repo', repositoryId: REPO_ID }],
            })
            .mockResolvedValueOnce({ repositoryMetadata: metadata() });
          expect((await byCfnId({ RepositoryName: name }))?.physicalId).toBe('my-repo');
          expect(sent()).toEqual([
            ['ListRepositories', {}],
            ['GetRepository', { repositoryName: 'my-repo' }],
          ]);
        }
      );

      it('throws a failed read', async () => {
        mockSend.mockRejectedValueOnce(new Error('throttled'));
        await expect(byCfnId({ RepositoryName: 'my-repo' })).rejects.toThrow('throttled');
        mockSend.mockRejectedValueOnce(new Error('denied'));
        await expect(byCfnId({})).rejects.toThrow('denied');
      });
    });

    it('reads a typed id as a name only', async () => {
      mockSend.mockRejectedValueOnce(notFound());
      expect(await provider.import(makeInput({ knownPhysicalId: REPO_ID }))).toBeNull();
      expect(mockSend.mock.calls.map(([cmd]) => cmd.input)).toEqual([{ repositoryName: REPO_ID }]);
    });
  });

  describe('readCurrentState (drift)', () => {
    it('maps the read side back to the flat CFn inputs (description, kmsKeyId, tags)', async () => {
      mockSend
        .mockResolvedValueOnce({
          repositoryMetadata: metadata({
            repositoryDescription: 'a description',
            kmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/k1',
          }),
        }) // GetRepository
        .mockResolvedValueOnce({ tags: { env: 'test', 'aws:cdk:path': 'MyStack/MyRepo/Resource' } }) // ListTagsForResource
        .mockResolvedValueOnce({ triggers: [] }); // GetRepositoryTriggers

      const current = await provider.readCurrentState(
        'my-repo',
        'MyRepo',
        'AWS::CodeCommit::Repository'
      );

      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetRepositoryCommand);
      const tagsCmd = mockSend.mock.calls[1][0];
      expect(tagsCmd).toBeInstanceOf(ListTagsForResourceCommand);
      expect(tagsCmd.input).toEqual({ resourceArn: REPO_ARN });
      expect(current).toEqual({
        RepositoryName: 'my-repo',
        RepositoryDescription: 'a description',
        KmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/k1',
        // `aws:cdk:path` is dropped by normalizeAwsTagsToCfn.
        Tags: [{ Key: 'env', Value: 'test' }],
        Triggers: [],
      });
    });

    it('detects drift on a changed field (description differs from state)', async () => {
      mockSend
        .mockResolvedValueOnce({
          repositoryMetadata: metadata({ repositoryDescription: 'aws-side desc' }),
        })
        .mockResolvedValueOnce({ tags: {} })
        .mockResolvedValueOnce({ triggers: [] }); // GetRepositoryTriggers

      const current = bagOf(await provider.readCurrentState(
        'my-repo',
        'MyRepo',
        'AWS::CodeCommit::Repository'
      ));

      const drifts = calculateResourceDrift(
        { RepositoryName: 'my-repo', RepositoryDescription: 'state desc' },
        current!,
        { ignorePaths: provider.getDriftUnknownPaths('AWS::CodeCommit::Repository') }
      );
      expect(drifts).toEqual([
        { path: 'RepositoryDescription', stateValue: 'state desc', awsValue: 'aws-side desc' },
      ]);
    });

    it('reports zero drift on a no-op (state matches AWS-current)', async () => {
      mockSend
        .mockResolvedValueOnce({
          repositoryMetadata: metadata({ repositoryDescription: 'same' }),
        })
        .mockResolvedValueOnce({ tags: { env: 'test' } })
        .mockResolvedValueOnce({ triggers: [] }); // GetRepositoryTriggers

      const current = bagOf(await provider.readCurrentState(
        'my-repo',
        'MyRepo',
        'AWS::CodeCommit::Repository'
      ));

      const drifts = calculateResourceDrift(
        {
          RepositoryName: 'my-repo',
          RepositoryDescription: 'same',
          Tags: [{ Key: 'env', Value: 'test' }],
        },
        current!,
        { ignorePaths: provider.getDriftUnknownPaths('AWS::CodeCommit::Repository') }
      );
      expect(drifts).toEqual([]);
    });

    it('a tag re-order between state and AWS-current is NOT phantom drift', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() })
        .mockResolvedValueOnce({ tags: { b: '2', a: '1' } }) // AWS order differs
        .mockResolvedValueOnce({ triggers: [] }); // GetRepositoryTriggers

      const current = bagOf(await provider.readCurrentState(
        'my-repo',
        'MyRepo',
        'AWS::CodeCommit::Repository'
      ));

      const drifts = calculateResourceDrift(
        {
          RepositoryName: 'my-repo',
          Tags: [
            { Key: 'a', Value: '1' },
            { Key: 'b', Value: '2' },
          ],
        },
        current!,
        { ignorePaths: provider.getDriftUnknownPaths('AWS::CodeCommit::Repository') }
      );
      expect(drifts).toEqual([]);
    });

    it('does NOT surface create-only Code as drift (getDriftUnknownPaths)', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() })
        .mockResolvedValueOnce({ tags: {} })
        .mockResolvedValueOnce({ triggers: [] }); // GetRepositoryTriggers

      const current = bagOf(await provider.readCurrentState(
        'my-repo',
        'MyRepo',
        'AWS::CodeCommit::Repository'
      ));

      // A state written under --allow-unsupported-properties could carry Code;
      // GetRepository never returns it, so it must be ignored, not drift.
      const drifts = calculateResourceDrift(
        {
          RepositoryName: 'my-repo',
          Code: { S3: { Bucket: 'seed', Key: 'seed.zip' } },
        },
        current!,
        { ignorePaths: provider.getDriftUnknownPaths('AWS::CodeCommit::Repository') }
      );
      expect(drifts).toEqual([]);
      expect(provider.getDriftUnknownPaths('AWS::CodeCommit::Repository')).toEqual(['Code']);
    });

    it('emits placeholders for every user-controllable top-level key on AWS minimum response', async () => {
      // Repository exists but every optional field is undefined / empty.
      mockSend
        .mockResolvedValueOnce({
          repositoryMetadata: {
            repositoryName: 'my-repo',
            repositoryId: REPO_ID,
            Arn: REPO_ARN,
            // no repositoryDescription, no kmsKeyId, no clone URLs
          },
        }) // GetRepository
        .mockResolvedValueOnce({ tags: {} }) // ListTagsForResource
        .mockResolvedValueOnce({ triggers: [] }); // GetRepositoryTriggers

      const result = bagOf(await provider.readCurrentState(
        'my-repo',
        'MyRepo',
        'AWS::CodeCommit::Repository'
      ));

      expect(Object.keys(result ?? {}).sort()).toEqual(
        ['KmsKeyId', 'RepositoryDescription', 'RepositoryName', 'Tags', 'Triggers'].sort()
      );
      expect(result?.RepositoryName).toBe('my-repo');
      expect(result?.RepositoryDescription).toBe(''); // string placeholder
      expect(result?.KmsKeyId).toBe(''); // string placeholder
      expect(result?.Tags).toEqual([]); // array placeholder
      expect(result?.Triggers).toEqual([]); // array placeholder
    });

    it('emits Tags: [] even when the ARN is absent (never omits the key)', async () => {
      mockSend
        .mockResolvedValueOnce({
          repositoryMetadata: { repositoryName: 'my-repo' }, // no Arn -> no ListTagsForResource
        })
        .mockResolvedValueOnce({ triggers: [] }); // GetRepositoryTriggers

      const result = bagOf(await provider.readCurrentState(
        'my-repo',
        'MyRepo',
        'AWS::CodeCommit::Repository'
      ));

      expect(mockSend).toHaveBeenCalledTimes(2); // GetRepositoryTriggers only, no ListTagsForResource
      expect(mockSend.mock.calls[1][0]).toBeInstanceOf(GetRepositoryTriggersCommand);
      expect(result?.Tags).toEqual([]);
    });

    it('detects drift on a changed tag value', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() })
        .mockResolvedValueOnce({ tags: { env: 'prod' } }) // AWS has env=prod
        .mockResolvedValueOnce({ triggers: [] }); // GetRepositoryTriggers

      const current = bagOf(await provider.readCurrentState(
        'my-repo',
        'MyRepo',
        'AWS::CodeCommit::Repository'
      ));

      const drifts = calculateResourceDrift(
        {
          RepositoryName: 'my-repo',
          Tags: [{ Key: 'env', Value: 'dev' }], // state has env=dev
        },
        current!,
        { ignorePaths: provider.getDriftUnknownPaths('AWS::CodeCommit::Repository') }
      );
      expect(drifts).toEqual([
        { path: 'Tags', stateValue: [{ Key: 'env', Value: 'dev' }], awsValue: [{ Key: 'env', Value: 'prod' }] },
      ]);
    });

    it('returns RESOURCE_NOT_FOUND when the repository no longer exists', async () => {
      mockSend.mockRejectedValueOnce(notFound());

      const current = await provider.readCurrentState(
        'gone',
        'MyRepo',
        'AWS::CodeCommit::Repository'
      );

      expect(current).toBe(RESOURCE_NOT_FOUND);
    });

    it('returns undefined when GetRepository resolves with no metadata (drift-unknown)', async () => {
      mockSend.mockResolvedValueOnce({}); // no repositoryMetadata

      const current = await provider.readCurrentState(
        'my-repo',
        'MyRepo',
        'AWS::CodeCommit::Repository'
      );

      expect(current).toBeUndefined();
      expect(mockSend).toHaveBeenCalledTimes(1); // no ListTagsForResource
    });

    it('reports a repo deleted BETWEEN GetRepository and ListTagsForResource as RESOURCE_NOT_FOUND', async () => {
      mockSend
        .mockResolvedValueOnce({ repositoryMetadata: metadata() }) // GetRepository succeeds
        .mockRejectedValueOnce(notFound()) // ListTagsForResource: repo gone mid-read
        .mockResolvedValueOnce({ triggers: [] }); // GetRepositoryTriggers

      const current = await provider.readCurrentState(
        'my-repo',
        'MyRepo',
        'AWS::CodeCommit::Repository'
      );

      // Must not abort the whole drift run — reported as gone.
      expect(current).toBe(RESOURCE_NOT_FOUND);
    });

    // go-to-k/cdkd#6854: Triggers are read back and compared.
    describe('Triggers (go-to-k/cdkd#6854)', () => {
      const TOPIC = 'arn:aws:sns:us-east-1:123456789012:t';
      const live = (triggers: unknown[]) => {
        mockSend
          .mockResolvedValueOnce({ repositoryMetadata: metadata() })
          .mockResolvedValueOnce({ tags: {} })
          .mockResolvedValueOnce({ triggers });
        return provider.readCurrentState('my-repo', 'MyRepo', 'AWS::CodeCommit::Repository');
      };
      const drift = (baseline: Record<string, unknown>, aws: Record<string, unknown>) => {
        const type = 'AWS::CodeCommit::Repository';
        return calculateResourceDrift(
          provider.canonicalizeDriftProperties(type, baseline),
          provider.canonicalizeDriftProperties(type, aws),
          { ignorePaths: provider.getDriftUnknownPaths(type), resourceType: type }
        ).map((d) => d.path);
      };

      it('reads GetRepositoryTriggers by name into the CFn shape, order kept, CustomData only when returned', async () => {
        const result = bagOf(
          await live([
            { name: 'z', destinationArn: TOPIC, customData: 'cd', branches: ['main', 'dev'], events: ['updateReference', 'createReference'] },
            { name: 'a', destinationArn: TOPIC, branches: [], events: ['all'] },
          ])
        );
        const triggersCmd = mockSend.mock.calls[2][0];
        expect(triggersCmd).toBeInstanceOf(GetRepositoryTriggersCommand);
        expect(triggersCmd.input).toEqual({ repositoryName: 'my-repo' });
        expect(result?.Triggers).toEqual([
          { Name: 'z', DestinationArn: TOPIC, CustomData: 'cd', Branches: ['main', 'dev'], Events: ['updateReference', 'createReference'] },
          { Name: 'a', DestinationArn: TOPIC, Branches: [], Events: ['all'] },
        ]);
      });

      it('a declared trigger without Branches equals the [] CodeCommit holds (every branch); any branch list does not', async () => {
        const aws = bagOf(await live([{ name: 'n', destinationArn: TOPIC, branches: [], events: ['all'] }]))!;
        expect(drift({ Triggers: [{ Name: 'n', DestinationArn: TOPIC, Events: ['all'] }] }, aws)).toEqual([]);
        expect(drift({ Triggers: [{ Name: 'n', DestinationArn: TOPIC, Events: ['all'], Branches: ['main'] }] }, aws)).toEqual(['Triggers']);
      });

      it.each([
        ['an added trigger', [{ name: 'n', destinationArn: TOPIC, branches: [], events: ['all'] }, { name: 'm', destinationArn: TOPIC, branches: [], events: ['all'] }]],
        ['a removed trigger', []],
        ['another event', [{ name: 'n', destinationArn: TOPIC, branches: [], events: ['createReference'] }]],
        ['another destination', [{ name: 'n', destinationArn: `${TOPIC}2`, branches: [], events: ['all'] }]],
        ['CustomData added', [{ name: 'n', destinationArn: TOPIC, customData: 'x', branches: [], events: ['all'] }]],
      ])('%s out of band is drift', async (_what, triggers) => {
        const aws = bagOf(await live(triggers))!;
        expect(drift({ Triggers: [{ Name: 'n', DestinationArn: TOPIC, Branches: [], Events: ['all'] }] }, aws)).toEqual(['Triggers']);
      });

      it('a declared value in the spelling cdkd sends equals the readback; another value does not', async () => {
        const aws = bagOf(await live([{ name: '42', destinationArn: TOPIC, branches: ['1'], events: ['all'] }]))!;
        expect(drift({ Triggers: [{ Name: 42, DestinationArn: TOPIC, CustomData: null, Branches: [1], Events: ['all'] }] }, aws)).toEqual([]);
        expect(drift({ Triggers: [{ Name: 43, DestinationArn: TOPIC, Branches: [1], Events: ['all'] }] }, aws)).toEqual(['Triggers']);
        expect(drift({ Triggers: [{ Name: 42, DestinationArn: TOPIC, CustomData: 'x', Branches: [1], Events: ['all'] }] }, aws)).toEqual(['Triggers']);
        expect(drift({ Triggers: [{ Name: 42, DestinationArn: TOPIC, Branches: [2], Events: ['all'] }] }, aws)).toEqual(['Triggers']);
      });

      it('a baseline captured before Triggers were read (no key) compares none, so it does not drift', async () => {
        const aws = bagOf(await live([{ name: 'n', destinationArn: TOPIC, branches: [], events: ['all'] }]))!;
        expect(drift({ RepositoryName: 'my-repo' }, aws)).toEqual([]);
      });

      it('the unsettled-update check folds Branches the same way', () => {
        const type = 'AWS::CodeCommit::Repository';
        expect(provider.canonicalizeUnsettledProperties(type, { Triggers: [{ Name: 'n', Events: ['all'] }] })).toEqual({
          Triggers: [{ Name: 'n', Branches: [], Events: ['all'] }],
        });
        const bag = { Triggers: [{ Name: 'n', Branches: ['main'], Events: ['all'] }] };
        expect(provider.canonicalizeUnsettledProperties(type, bag)).toBe(bag);
      });

      it('a repository deleted before the trigger read is RESOURCE_NOT_FOUND', async () => {
        mockSend
          .mockResolvedValueOnce({ repositoryMetadata: metadata() })
          .mockResolvedValueOnce({ tags: {} })
          .mockRejectedValueOnce(notFound());
        expect(await provider.readCurrentState('my-repo', 'MyRepo', 'AWS::CodeCommit::Repository')).toBe(
          RESOURCE_NOT_FOUND
        );
      });

      it.each([
        ['AccessDeniedException', 'allow codecommit:GetRepositoryTriggers'],
        ['ThrottlingException', ''],
      ])('a %s on the trigger read leaves Triggers out of the read, warns, and the rest is still read', async (name, hint) => {
        mockSend
          .mockResolvedValueOnce({ repositoryMetadata: metadata({ repositoryDescription: 'd' }) })
          .mockResolvedValueOnce({ tags: { env: 'dev' } })
          .mockRejectedValueOnce(Object.assign(new Error('secret aws text'), { name }));
        const warn = vi.spyOn(provider.logger, 'warn');
        const result = bagOf(await provider.readCurrentState('my-repo', 'MyRepo', 'AWS::CodeCommit::Repository'));
        expect(result).toEqual({
          RepositoryName: 'my-repo',
          RepositoryDescription: 'd',
          KmsKeyId: expect.any(String),
          Tags: [{ Key: 'env', Value: 'dev' }],
        });
        const line = warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(line).toContain(`Triggers not read (${name}`);
        expect(line).not.toContain('secret aws text');
        if (hint) expect(line).toContain(hint);
        else expect(line).not.toContain('allow ');
        warn.mockRestore();
      });

      it('the unsettled-update read refuses a read that left an unsettled Triggers out, and passes otherwise', async () => {
        const type = 'AWS::CodeCommit::Repository';
        const denied = () =>
          mockSend
            .mockResolvedValueOnce({ repositoryMetadata: metadata() })
            .mockResolvedValueOnce({ tags: {} })
            .mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'AccessDeniedException' }));
        denied();
        await expect(provider.readUnsettled('my-repo', 'MyRepo', type, new Set(['Triggers']))).rejects.toThrow(
          'could not be read'
        );
        denied();
        const other = bagOf(await provider.readUnsettled('my-repo', 'MyRepo', type, new Set(['RepositoryDescription'])));
        expect(other?.RepositoryDescription).toBeDefined();
        mockSend
          .mockResolvedValueOnce({ repositoryMetadata: metadata() })
          .mockResolvedValueOnce({ tags: {} })
          .mockResolvedValueOnce({ triggers: [] });
        expect(bagOf(await provider.readUnsettled('my-repo', 'MyRepo', type, new Set(['Triggers'])))?.Triggers).toEqual([]);
      });

      it('end to end: a denied trigger read refuses the convergence of an unsettled Triggers before any write', async () => {
        // unsettledInTransition's own trigger read answers first.
        mockSend.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'AccessDeniedException' }));
        await expect(
          settleUnsettledPrevious({
            provider,
            logicalId: 'MyRepo',
            physicalId: 'my-repo',
            resourceType: 'AWS::CodeCommit::Repository',
            recordedProperties: {},
            names: new Set(['Triggers']),
            previous: { Triggers: [{ Name: 'n', DestinationArn: TOPIC, Branches: [], Events: ['all'] }] },
          })
        ).rejects.toThrow('left Triggers unsettled');
        expect(mockSend.mock.calls.some((c) => c[0] instanceof PutRepositoryTriggersCommand)).toBe(false);
      });

      it('a baseline without Triggers (a denied capture or accept) takes the declared ones, so a later readable drift reports a change', async () => {
        const type = 'AWS::CodeCommit::Repository';
        const declared = [{ Name: 'n', DestinationArn: TOPIC, Events: ['all'] }]; // no Branches, as CDK emits
        const pairDrift = async (baseline: Record<string, unknown>, aws: Record<string, unknown>, properties: Record<string, unknown>) => {
          const b = provider.canonicalizeDriftProperties(type, baseline);
          const a = provider.canonicalizeDriftProperties(type, aws);
          const pair = await provider.canonicalizeDriftPair(type, b, a, properties);
          return calculateResourceDrift(pair.baseline, pair.aws, { ignorePaths: provider.getDriftUnknownPaths(type), resourceType: type }).map((d) => d.path);
        };
        const baseline = { RepositoryName: 'my-repo' }; // what the denied capture recorded
        const changed = bagOf(await live([{ name: 'n', destinationArn: TOPIC, branches: [], events: ['createReference'] }]))!;
        expect(await pairDrift(baseline, changed, { Triggers: declared })).toEqual(['Triggers']);
        const same = bagOf(await live([{ name: 'n', destinationArn: TOPIC, branches: [], events: ['all'] }]))!;
        expect(await pairDrift(baseline, same, { Triggers: declared })).toEqual([]);
        // Undeclared: stays uncompared, as any undeclared key with an empty baseline.
        expect(await pairDrift(baseline, changed, {})).toEqual([]);
      });

      it('under a denied read the pair fabricates no Triggers: nothing for --accept to record wrongly', async () => {
        const type = 'AWS::CodeCommit::Repository';
        const aws = { RepositoryName: 'my-repo' }; // Triggers unread
        const bare = { RepositoryName: 'my-repo' };
        const out = await provider.canonicalizeDriftPair(type, bare, aws, { Triggers: [{ Name: 'n' }] });
        expect(out.baseline).toBe(bare);
        expect(out.aws).toBe(aws);
        const held = { RepositoryName: 'my-repo', Triggers: [{ Name: 'kept' }] };
        expect((await provider.canonicalizeDriftPair(type, held, aws, {})).aws['Triggers']).toEqual([{ Name: 'kept' }]);
      });

      it('an unsettled Triggers stays in transition while its read fails; --accept keeps it unsettled', async () => {
        const type = 'AWS::CodeCommit::Repository';
        mockSend.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'AccessDeniedException' }));
        expect([...(await provider.unsettledInTransition('my-repo', 'MyRepo', type, new Set(['Triggers', 'Tags'])))]).toEqual(['Triggers']);
        mockSend.mockResolvedValueOnce({ triggers: [] });
        expect((await provider.unsettledInTransition('my-repo', 'MyRepo', type, new Set(['Triggers']))).size).toBe(0);
        mockSend.mockRejectedValueOnce(notFound());
        expect((await provider.unsettledInTransition('my-repo', 'MyRepo', type, new Set(['Triggers']))).size).toBe(0);
        const calls = mockSend.mock.calls.length;
        expect((await provider.unsettledInTransition('my-repo', 'MyRepo', type, new Set(['Tags']))).size).toBe(0);
        expect(mockSend.mock.calls.length).toBe(calls); // no read without Triggers
        mockSend.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'AccessDeniedException' }));
        const record = { resourceType: type, physicalId: 'my-repo', properties: {}, attributes: {}, unsettledProperties: ['Triggers'] };
        const settled = await settleUnsettled(record as never, 'MyRepo', () => provider);
        expect((settled as { unsettledProperties?: string[] }).unsettledProperties).toEqual(['Triggers']);
      });

      it('an unread Triggers is not compared: no phantom removal against a baseline holding triggers', async () => {
        const type = 'AWS::CodeCommit::Repository';
        const baseline = { RepositoryName: 'my-repo', Triggers: [{ Name: 'n', DestinationArn: TOPIC, Branches: [], Events: ['all'] }] };
        const aws = { RepositoryName: 'my-repo' };
        const pair = await provider.canonicalizeDriftPair(type, baseline, aws);
        expect(pair.baseline).toBe(baseline); // never dropped: --revert sends it, and a missing Triggers clears them
        expect(drift(pair.baseline, pair.aws)).toEqual([]);
        // A read that HAS Triggers is compared as is.
        const read = { RepositoryName: 'my-repo', Triggers: [] };
        const same = await provider.canonicalizeDriftPair(type, baseline, read);
        expect(same.aws).toBe(read);
        expect(drift(same.baseline, same.aws)).toEqual(['Triggers']);
      });
    });

    it('propagates non-NotFound errors', async () => {
      mockSend.mockRejectedValueOnce(new Error('boom'));

      await expect(
        provider.readCurrentState('my-repo', 'MyRepo', 'AWS::CodeCommit::Repository')
      ).rejects.toThrow('boom');
    });
  });

  describe('property classification', () => {
    it('declares handledProperties covering the full CFn schema write-side set (Code + Triggers now handled)', () => {
      const handled = provider.handledProperties.get('AWS::CodeCommit::Repository');
      expect(handled).toBeDefined();
      expect([...(handled ?? [])].sort()).toEqual([
        'Code',
        'KmsKeyId',
        'RepositoryDescription',
        'RepositoryName',
        'Tags',
        'Triggers',
      ]);
      // Code + Triggers moved out of unhandledByDesign (issue #1066); the
      // provider no longer declares any by-design-unhandled property.
      expect((provider as { unhandledByDesign?: unknown }).unhandledByDesign).toBeUndefined();
    });
  });
});
