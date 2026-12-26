import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const {
  mockS3Send,
  mockStsSend,
  mockEcrSend,
  mockRebuildClient,
  mockQuestion,
  stateBackendMocks,
  callLog,
  loggerMocks,
  deletedKeys,
} = vi.hoisted(() => {
  const callLog: string[] = [];
  const deletedKeys = new Set<string>();
  return {
    deletedKeys,
    mockS3Send: vi.fn(),
    mockStsSend: vi.fn(),
    mockEcrSend: vi.fn(),
    mockRebuildClient: vi.fn(),
    mockQuestion: vi.fn(),
    stateBackendMocks: {
      getRawObject: vi.fn(),
      listRawKeys: vi.fn(),
      deleteRawObjects: vi.fn(),
      purgeNoncurrentVersions: vi.fn(),
    },
    callLog,
    loggerMocks: {
      setLevel: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
});

vi.mock('../../../src/state/gc-marker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/state/gc-marker.js')>()),
  readGcMarker: vi.fn(async () => null),
  writeGcMarker: vi.fn(async () => ({ etag: '"gc-marker"' })),
}));

vi.mock('../../../src/utils/bucket-region-client.js', () => ({
  rebuildClientForBucketRegion: mockRebuildClient,
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    ...loggerMocks,
    child: () => loggerMocks,
  }),
}));

vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

const ambientRegion = vi.hoisted(() => ({ value: undefined as string | undefined }));

/**
 * Without this mock, `resolveEffectiveRegion`'s own `STSClient` reads the developer's real
 * `~/.aws/config`.
 */
vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({
      config: {
        region: async (): Promise<string> => {
          if (!ambientRegion.value) throw new Error('Region is missing');
          return ambientRegion.value;
        },
      },
      destroy: vi.fn(),
    })),
  };
});

vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn((config: { region?: string } = {}) => {
    const regionProvider = async (): Promise<string> => {
      if (config.region) return config.region;
      if (ambientRegion.value) return ambientRegion.value;
      throw new Error('Region is missing');
    };
    return {
      get s3() {
        return { send: mockS3Send, config: { region: regionProvider }, destroy: vi.fn() };
      },
      get sts() {
        return { send: mockStsSend, config: { region: regionProvider }, destroy: vi.fn() };
      },
      destroy: vi.fn(),
    };
  }),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    ...stateBackendMocks,
    destroyClient: vi.fn(),
    getRawObject: async (key: string): Promise<string | null> => {
      const body = (await stateBackendMocks.getRawObject(key)) as string | null;
      return deletedKeys.has(key) ? null : body;
    },
    listRawKeys: async (prefix: string): Promise<string[]> => {
      const keys = (await stateBackendMocks.listRawKeys(prefix)) as string[];
      return keys.filter((k) => !deletedKeys.has(k));
    },
    listRawObjects: async (prefix: string) => {
      const keys = ((await stateBackendMocks.listRawKeys(prefix)) ?? []) as string[];
      return keys
        .filter((k) => !deletedKeys.has(k))
        .map((key) => ({ key, lastModified: new Date(0), size: 1, etag: '"e"' }));
    },
    deleteRawObjects: async (keys: string[]): Promise<void> => {
      for (const k of keys) deletedKeys.add(k);
      await stateBackendMocks.deleteRawObjects(keys);
    },
    // Must forward `options` to the spy, or `objectDescription` cannot be asserted.
    purgeNoncurrentVersions: async (
      keys: string[],
      options?: Record<string, unknown>
    ): Promise<void> => {
      // The gc marker's own purge (go-to-k/cdkd#8870) is not the bootstrap marker's.
      if (keys.every((k) => k.startsWith('_cdkd-gc/'))) return;
      callLog.push('state:purgeNoncurrentVersions');
      await stateBackendMocks.purgeNoncurrentVersions(keys, options);
    },
  })),
}));

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return {
    ...actual,
    S3Client: vi.fn(() => ({ send: mockS3Send, destroy: vi.fn() })),
  };
});

vi.mock('@aws-sdk/client-ecr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ecr')>();
  return {
    ...actual,
    ECRClient: vi.fn(() => ({ send: mockEcrSend, destroy: vi.fn() })),
  };
});

vi.mock('../../../src/utils/error-handler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/error-handler.js')>();
  return {
    ...actual,
    withErrorHandling: <Args extends unknown[]>(fn: (...args: Args) => Promise<void> | void) => fn,
  };
});

vi.mock('node:readline/promises', () => ({
  default: {
    createInterface: () => ({ question: mockQuestion, close: vi.fn() }),
  },
}));

import {
  S3Client,
  HeadBucketCommand,
  ListObjectVersionsCommand,
  DeleteObjectsCommand,
  DeleteBucketCommand,
  CreateBucketCommand,
} from '@aws-sdk/client-s3';
import { DeleteRepositoryCommand, ECRClient } from '@aws-sdk/client-ecr';
import { createBootstrapCommand } from '../../../src/cli/commands/bootstrap.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import { AwsClients } from '../../../src/utils/aws-clients.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { applyRoleArnIfSet } from '../../../src/utils/role-arn.js';

const ACCOUNT = '123456789012';
const REGION = 'us-east-1';
const MARKER_KEY = `cdkd-bootstrap/${REGION}.json`;
// Deliberately not the `cdkd-assets-{acct}-{region}` convention: teardown must take names from the
// marker.
const ASSET_BUCKET = 'my-custom-asset-bucket';
const CONTAINER_REPO = 'my-custom-container-repo';
const MARKER_BODY = JSON.stringify({
  assetBucket: ASSET_BUCKET,
  containerRepo: CONTAINER_REPO,
  assetSupportVersion: 1,
  createdAt: '2026-07-16T00:00:00.000Z',
});

async function runDestroy(extraArgs: string[] = []): Promise<void> {
  await runDestroyInRegion(REGION, extraArgs);
}

async function runDestroyNoRegionFlag(extraArgs: string[] = []): Promise<void> {
  const cmd = createBootstrapCommand();
  cmd.exitOverride();
  await cmd.parseAsync(['--destroy', ...extraArgs], { from: 'user' });
}

async function runDestroyInRegion(region: string, extraArgs: string[] = []): Promise<void> {
  const cmd = createBootstrapCommand();
  cmd.exitOverride();
  await cmd.parseAsync(['--destroy', '--region', region, ...extraArgs], { from: 'user' });
}

function s3CommandNames(): string[] {
  return mockS3Send.mock.calls.map((c) => (c[0] as object).constructor.name);
}

function s3Inputs(commandName: string): Record<string, unknown>[] {
  return mockS3Send.mock.calls
    .filter((c) => (c[0] as object).constructor.name === commandName)
    .map((c) => (c[0] as { input: Record<string, unknown> }).input);
}

function expectNothingDeleted(): void {
  expect(s3CommandNames()).not.toContain(DeleteObjectsCommand.name);
  expect(s3CommandNames()).not.toContain(DeleteBucketCommand.name);
  expect(mockEcrSend).not.toHaveBeenCalled();
  expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  callLog.length = 0;
  deletedKeys.clear();
  mockStsSend.mockResolvedValue({ Account: ACCOUNT });
  mockRebuildClient.mockResolvedValue(null);

  stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
    key === MARKER_KEY ? MARKER_BODY : null
  );
  stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
    if (prefix === 'cdkd-bootstrap/') return [MARKER_KEY];
    if (prefix === '') return [MARKER_KEY];
    return [];
  });
  stateBackendMocks.deleteRawObjects.mockImplementation(async () => {
    callLog.push('state:deleteRawObjects');
  });
  mockS3Send.mockImplementation(async (command: object) => {
    callLog.push(`s3:${command.constructor.name}`);
    if (command instanceof ListObjectVersionsCommand) {
      // The state bucket holds only what cdkd writes; a teardown refuses anything else.
      const state = String(command.input.Bucket).startsWith('cdkd-state-');
      return {
        Versions: [{ Key: state ? 'cdkd/App/us-east-1/lock.json' : 'asset.zip', VersionId: 'v1' }],
        // A delete marker holds no data: a foreign name on one is no reason to refuse.
        ...(state && { DeleteMarkers: [{ Key: 'team-notes/gone.txt', VersionId: 'dm1' }] }),
        IsTruncated: false,
      };
    }
    return {};
  });
  mockEcrSend.mockImplementation(async (command: object) => {
    callLog.push(`ecr:${command.constructor.name}`);
    return {};
  });
});

describe('cdkd bootstrap --destroy', () => {
  it('deletes the asset bucket, then the ECR repo, then the marker LAST', async () => {
    await runDestroy(['--yes']);

    const deleteBucketInputs = s3Inputs(DeleteBucketCommand.name);
    expect(deleteBucketInputs).toEqual([
      { Bucket: ASSET_BUCKET, ExpectedBucketOwner: ACCOUNT },
    ]);
    const ecrCall = mockEcrSend.mock.calls[0]![0] as {
      input: { repositoryName: string; force: boolean };
    };
    expect(ecrCall.input).toEqual({ repositoryName: CONTAINER_REPO, force: true });
    expect(stateBackendMocks.deleteRawObjects).toHaveBeenCalledWith([MARKER_KEY]);

    const bucketDeleteIdx = callLog.indexOf(`s3:${DeleteBucketCommand.name}`);
    const repoDeleteIdx = callLog.indexOf(`ecr:${DeleteRepositoryCommand.name}`);
    const markerDeleteIdx = callLog.indexOf('state:deleteRawObjects');
    expect(bucketDeleteIdx).toBeGreaterThanOrEqual(0);
    expect(repoDeleteIdx).toBeGreaterThan(bucketDeleteIdx);
    expect(markerDeleteIdx).toBeGreaterThan(repoDeleteIdx);

    expect(s3CommandNames()).not.toContain(CreateBucketCommand.name);
  });

  it('refuses a marker naming an invalid bucket, deleting nothing (go-to-k/cdkd#4114)', async () => {
    stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
      key === MARKER_KEY
        ? JSON.stringify({ ...JSON.parse(MARKER_BODY), assetBucket: 'Some Other Bucket' })
        : null
    );

    await expect(runDestroy(['--yes', '--force'])).rejects.toThrow(/is malformed/);

    expect(s3CommandNames()).toEqual([]);
    expect(mockEcrSend).not.toHaveBeenCalled();
    expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
  });

  it('PURGES the marker key noncurrent versions after deleting it (issue #2346 site 6)', async () => {
    await runDestroy(['--yes']);

    expect(stateBackendMocks.purgeNoncurrentVersions.mock.calls).toEqual([
      [[MARKER_KEY], { objectDescription: expect.stringContaining('bootstrap marker') }],
    ]);
  });

  it('names the BOOTSTRAP MARKER in the purge warning, not another site\'s object', async () => {
    await runDestroy(['--yes']);

    const [, options] = stateBackendMocks.purgeNoncurrentVersions.mock.calls[0]!;
    const description = String((options as { objectDescription?: string }).objectDescription);
    expect(description).toContain('bootstrap marker');
    expect(description).toContain('asset bucket');
    expect(description).not.toContain('cfn-response');
    expect(description).not.toContain('rollback journal');
    expect(description).not.toContain('template body');
  });

  it('purges the marker even when the marker DELETE throws (issue #2346)', async () => {
    stateBackendMocks.deleteRawObjects.mockImplementation(async () => {
      callLog.push('state:deleteRawObjects');
      throw new Error('AccessDenied on the marker key');
    });

    await expect(runDestroy(['--yes'])).rejects.toThrow(/AccessDenied on the marker key/);

    expect(stateBackendMocks.purgeNoncurrentVersions.mock.calls).toEqual([
      [[MARKER_KEY], { objectDescription: expect.stringContaining('bootstrap marker') }],
    ]);
  });

  it('purges the marker AFTER the delete, so every body it leaves is noncurrent', async () => {
    await runDestroy(['--yes']);

    const deleteIdx = callLog.indexOf('state:deleteRawObjects');
    const purgeIdx = callLog.indexOf('state:purgeNoncurrentVersions');
    expect(deleteIdx).toBeGreaterThanOrEqual(0);
    expect(purgeIdx).toBeGreaterThan(deleteIdx);
  });

  it('passes ExpectedBucketOwner on every asset-bucket S3 call', async () => {
    await runDestroy(['--yes']);

    for (const name of [
      HeadBucketCommand.name,
      ListObjectVersionsCommand.name,
      DeleteObjectsCommand.name,
      DeleteBucketCommand.name,
    ]) {
      const inputs = s3Inputs(name);
      expect(inputs.length).toBeGreaterThan(0);
      for (const input of inputs) {
        expect(input['ExpectedBucketOwner']).toBe(ACCOUNT);
      }
    }
  });

  it('empties versioned contents (versions + delete markers) before DeleteBucket', async () => {
    mockS3Send.mockImplementation(async (command: object) => {
      callLog.push(`s3:${command.constructor.name}`);
      if (command instanceof ListObjectVersionsCommand) {
        return {
          Versions: [{ Key: 'a', VersionId: 'v1' }],
          DeleteMarkers: [{ Key: 'b', VersionId: 'v2' }],
          IsTruncated: false,
        };
      }
      return {};
    });

    await runDestroy(['--yes']);

    const deleteInputs = s3Inputs(DeleteObjectsCommand.name);
    expect(deleteInputs).toHaveLength(1);
    expect(deleteInputs[0]!['Delete']).toEqual({
      Objects: [
        { Key: 'a', VersionId: 'v1' },
        { Key: 'b', VersionId: 'v2' },
      ],
      Quiet: true,
    });
    expect(callLog.indexOf(`s3:${DeleteObjectsCommand.name}`)).toBeLessThan(
      callLog.indexOf(`s3:${DeleteBucketCommand.name}`)
    );
  });

  it('refuses when a deployed stack still references the asset storage', async () => {
    stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
      if (prefix === '') return [`cdkd/MyStack/${REGION}/state.json`, MARKER_KEY];
      return [MARKER_KEY];
    });
    stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
      if (key === MARKER_KEY) return MARKER_BODY;
      return JSON.stringify({ resources: { Fn: { properties: { Code: ASSET_BUCKET } } } });
    });

    await expect(runDestroy(['--yes'])).rejects.toThrow(/MyStack \(us-east-1\)/);
    await expect(runDestroy(['--yes'])).rejects.toThrow(/--force/);
    expectNothingDeleted();
  });

  it('reference scan covers stacks deployed under a custom --state-prefix', async () => {
    stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
      if (prefix === '') return [`custom-prefix/PrefixedStack/${REGION}/state.json`, MARKER_KEY];
      return [MARKER_KEY];
    });
    stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
      if (key === MARKER_KEY) return MARKER_BODY;
      return JSON.stringify({ resources: { Fn: { properties: { Repo: CONTAINER_REPO } } } });
    });

    await expect(runDestroy(['--yes'])).rejects.toThrow(/PrefixedStack \(us-east-1\)/);
    expectNothingDeleted();
  });

  it('reference scan names the stack for a European Sovereign Cloud key (issue #2001)', async () => {
    stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
      if (prefix === '') return ['cdkd/SovereignStack/eusc-de-east-1/state.json', MARKER_KEY];
      return [MARKER_KEY];
    });
    stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
      if (key === MARKER_KEY) return MARKER_BODY;
      return JSON.stringify({ resources: { Fn: { properties: { Code: ASSET_BUCKET } } } });
    });

    await expect(runDestroy(['--yes'])).rejects.toThrow(
      /SovereignStack \(eusc-de-east-1\)/
    );
    expectNothingDeleted();
  });

  it('reference scan does not read a legacy region-shaped stack name as a region', async () => {
    stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
      if (prefix === '') return ['cdkd/demo-app-1/state.json', MARKER_KEY];
      return [MARKER_KEY];
    });
    stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
      if (key === MARKER_KEY) return MARKER_BODY;
      return JSON.stringify({ resources: { Fn: { properties: { Code: ASSET_BUCKET } } } });
    });

    let message = '';
    try {
      await runDestroy(['--yes']);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/demo-app-1/);
    expect(message).not.toMatch(/- cdkd\b/);
    expectNothingDeleted();
  });

  it('--force overrides the deployed-stack reference scan', async () => {
    stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
      if (prefix === '') return [`cdkd/MyStack/${REGION}/state.json`, MARKER_KEY];
      return [MARKER_KEY];
    });
    stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
      if (key === MARKER_KEY) return MARKER_BODY;
      return JSON.stringify({ resources: { Fn: { properties: { Code: ASSET_BUCKET } } } });
    });

    await runDestroy(['--yes', '--force']);

    expect(s3CommandNames()).toContain(DeleteBucketCommand.name);
    expect(stateBackendMocks.deleteRawObjects).toHaveBeenCalledWith([MARKER_KEY]);
    expect(stateBackendMocks.listRawKeys).not.toHaveBeenCalledWith('');
  });

  it('threads pagination markers across ListObjectVersions pages when emptying', async () => {
    let listCall = 0;
    mockS3Send.mockImplementation(async (command: object) => {
      callLog.push(`s3:${command.constructor.name}`);
      if (command instanceof ListObjectVersionsCommand) {
        listCall += 1;
        if (listCall === 1) {
          return {
            Versions: [{ Key: 'a', VersionId: 'v1' }],
            IsTruncated: true,
            NextKeyMarker: 'a',
            NextVersionIdMarker: 'v1',
          };
        }
        return { Versions: [{ Key: 'b', VersionId: 'v2' }], IsTruncated: false };
      }
      return {};
    });

    await runDestroy(['--yes']);

    const listInputs = s3Inputs(ListObjectVersionsCommand.name);
    expect(listInputs).toHaveLength(2);
    expect(listInputs[0]).not.toHaveProperty('KeyMarker');
    expect(listInputs[1]).toMatchObject({ KeyMarker: 'a', VersionIdMarker: 'v1' });

    const deleteInputs = s3Inputs(DeleteObjectsCommand.name);
    expect(deleteInputs).toHaveLength(2);
    expect(deleteInputs[0]!['Delete']).toMatchObject({
      Objects: [{ Key: 'a', VersionId: 'v1' }],
    });
    expect(deleteInputs[1]!['Delete']).toMatchObject({
      Objects: [{ Key: 'b', VersionId: 'v2' }],
    });
    expect(s3CommandNames()).toContain(DeleteBucketCommand.name);
  });

  it('aborts before DeleteBucket and keeps the marker when DeleteObjects reports failures', async () => {
    mockS3Send.mockImplementation(async (command: object) => {
      callLog.push(`s3:${command.constructor.name}`);
      if (command instanceof ListObjectVersionsCommand) {
        return { Versions: [{ Key: 'a', VersionId: 'v1' }], IsTruncated: false };
      }
      if (command instanceof DeleteObjectsCommand) {
        return { Errors: [{ Key: 'a', Code: 'AccessDenied', Message: 'denied' }] };
      }
      return {};
    });

    await expect(runDestroy(['--yes'])).rejects.toThrow(/Failed to delete 1 object/);

    expect(s3CommandNames()).not.toContain(DeleteBucketCommand.name);
    expect(mockEcrSend).not.toHaveBeenCalled();
    expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
  });

  it('is a friendly no-op when the state bucket itself does not exist', async () => {
    stateBackendMocks.getRawObject.mockRejectedValue(
      Object.assign(new Error('The specified bucket does not exist'), { name: 'NoSuchBucket' })
    );

    // No --yes on purpose: the early return must fire before any prompt.
    await runDestroy();

    expectNothingDeleted();
  });

  it('is a no-op with an info line when the region has no bootstrap marker', async () => {
    stateBackendMocks.getRawObject.mockResolvedValue(null);

    // No --yes on purpose: the early return must fire before any prompt.
    await runDestroy();

    expectNothingDeleted();
  });

  it('skips missing pieces idempotently but still deletes the marker', async () => {
    mockS3Send.mockImplementation(async (command: object) => {
      callLog.push(`s3:${command.constructor.name}`);
      if (command instanceof HeadBucketCommand) {
        throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
      }
      return {};
    });
    mockEcrSend.mockImplementation(async (command: object) => {
      callLog.push(`ecr:${command.constructor.name}`);
      throw Object.assign(new Error('RepositoryNotFoundException'), {
        name: 'RepositoryNotFoundException',
      });
    });

    await runDestroy(['--yes']);

    expect(s3CommandNames()).not.toContain(DeleteBucketCommand.name);
    expect(s3CommandNames()).not.toContain(ListObjectVersionsCommand.name);
    expect(stateBackendMocks.deleteRawObjects).toHaveBeenCalledWith([MARKER_KEY]);
  });

  it('refuses to delete a foreign asset bucket (HeadBucket 403)', async () => {
    mockS3Send.mockImplementation(async (command: object) => {
      callLog.push(`s3:${command.constructor.name}`);
      if (command instanceof HeadBucketCommand) {
        throw Object.assign(new Error('Forbidden'), {
          name: 'Forbidden',
          $metadata: { httpStatusCode: 403 },
        });
      }
      return {};
    });

    await expect(runDestroy(['--yes'])).rejects.toThrow(/not owned by account/);
    expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
  });

  it('refuses an asset bucket we own in ANOTHER region (HeadBucket 301, issue #2240)', async () => {
    mockS3Send.mockImplementation(async (command: object) => {
      callLog.push(`s3:${command.constructor.name}`);
      if (command instanceof HeadBucketCommand) {
        // The SDK surfaces the empty-body HEAD 301 as this synthetic `Unknown` shape.
        throw Object.assign(new Error('UnknownError'), {
          name: 'Unknown',
          $metadata: { httpStatusCode: 301 },
          $response: { headers: { 'x-amz-bucket-region': 'ap-northeast-1' } },
        });
      }
      return {};
    });

    await expect(runDestroy(['--yes'])).rejects.toMatchObject({
      code: 'ASSET_STORAGE_FOREIGN_REGION_BUCKET',
    });
    await expect(runDestroy(['--yes'])).rejects.toThrow(
      /resolves to a bucket in ap-northeast-1/
    );
    expect(s3CommandNames()).not.toContain(DeleteBucketCommand.name);
    expect(s3CommandNames()).not.toContain(ListObjectVersionsCommand.name);
    expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
  });

  it('a same-region redirect on the ASSET bucket still aborts the teardown', async () => {
    mockS3Send.mockImplementation(async (command: object) => {
      callLog.push(`s3:${command.constructor.name}`);
      if (command instanceof HeadBucketCommand) {
        throw Object.assign(new Error('UnknownError'), {
          name: 'Unknown',
          $metadata: { httpStatusCode: 301 },
          $response: { headers: { 'x-amz-bucket-region': REGION } },
        });
      }
      return {};
    });

    await expect(runDestroy(['--yes'])).rejects.toThrow(/different region than the client/);
    expect(s3CommandNames()).not.toContain(DeleteBucketCommand.name);
    expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
  });

  it('POLARITY CONTROL: the STATE bucket does NOT get the asset-region refusal', async () => {
    stateBackendMocks.getRawObject.mockResolvedValue(null);
    stateBackendMocks.listRawKeys.mockResolvedValue([]);
    mockS3Send.mockImplementation(async (command: object) => {
      callLog.push(`s3:${command.constructor.name}`);
      if (command instanceof HeadBucketCommand) {
        throw Object.assign(new Error('UnknownError'), {
          name: 'Unknown',
          $metadata: { httpStatusCode: 301 },
          $response: { headers: { 'x-amz-bucket-region': 'ap-northeast-1' } },
        });
      }
      return {};
    });

    const run = runDestroy(['--yes', '--include-state-bucket']);
    await expect(run).rejects.toThrow(/different region than the client/);
    await expect(
      runDestroy(['--yes', '--include-state-bucket'])
    ).rejects.not.toMatchObject({ code: 'ASSET_STORAGE_FOREIGN_REGION_BUCKET' });
  });

  it('declined confirmation deletes nothing', async () => {
    const originalIsTTY = process.stdin.isTTY;
    process.stdin.isTTY = true;
    mockQuestion.mockResolvedValue('n');
    try {
      await runDestroy();
    } finally {
      process.stdin.isTTY = originalIsTTY;
    }

    expect(mockQuestion).toHaveBeenCalled();
    expectNothingDeleted();
  });

  it('empty answer at the prompt defaults to NO', async () => {
    const originalIsTTY = process.stdin.isTTY;
    process.stdin.isTTY = true;
    mockQuestion.mockResolvedValue('');
    try {
      await runDestroy();
    } finally {
      process.stdin.isTTY = originalIsTTY;
    }

    expectNothingDeleted();
  });

  it('non-TTY stdin without --yes is a hard error, not a hang or silent decline', async () => {
    const originalIsTTY = process.stdin.isTTY;
    process.stdin.isTTY = false;
    try {
      await expect(runDestroy()).rejects.toThrow(CdkdError);
      await expect(runDestroy()).rejects.toThrow(/--yes/);
    } finally {
      process.stdin.isTTY = originalIsTTY;
    }

    expectNothingDeleted();
  });

  describe('--include-state-bucket', () => {
    it('refuses while any stack state exists (no --force override)', async () => {
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === '')
          return [
            `cdkd/MyStack/${REGION}/state.json`,
            'custom-prefix/PrefixedStack/eu-west-1/state.json',
            MARKER_KEY,
          ];
        return [MARKER_KEY];
      });

      const run = runDestroy(['--yes', '--force', '--include-state-bucket']);
      await expect(run).rejects.toThrow(/still have state/);
      await expect(
        runDestroy(['--yes', '--force', '--include-state-bucket'])
      ).rejects.toThrow(/PrefixedStack \(eu-west-1\)/);
      expectNothingDeleted();
    });

    it('the teardown listing uses the DEPTH rule for a legacy region-shaped stack name', async () => {
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === '') return ['cdkd/demo-app-1/state.json'];
        if (prefix === 'cdkd-bootstrap/') return [MARKER_KEY];
        return [MARKER_KEY];
      });

      let message = '';
      try {
        await runDestroy(['--yes', '--force', '--include-state-bucket']);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/still have state/);
      expect(message).toMatch(/demo-app-1/);
      expect(message).not.toMatch(/cdkd \(demo-app-1\)/);
      expectNothingDeleted();
    });

    it('refuses while another region is still opted in to asset storage', async () => {
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/')
          return [MARKER_KEY, 'cdkd-bootstrap/ap-northeast-1.json'];
        return [];
      });

      await expect(runDestroy(['--yes', '--include-state-bucket'])).rejects.toThrow(
        /ap-northeast-1/
      );
      expectNothingDeleted();
    });

    it('sanitises BOTH the descriptor and the bracketed key in the refusal list', async () => {
      const planted = `cdkd/Prod${String.fromCharCode(27)}[2K${String.fromCharCode(13)}Safe/us-east-1/state.json`;
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') return [MARKER_KEY];
        if (prefix === '') return [planted];
        return [];
      });

      let message = '';
      try {
        await runDestroy(['--yes', '--include-state-bucket']);
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message, 'precondition: the state-bucket guard fired').toMatch(
        /still have state in it/
      );
      const row = message.split('\n').find((l) => l.includes('Prod'));
      expect(row, 'the planted row is missing from the refusal entirely').toBeDefined();
      expect(row).toBe(
        '  - "Prod [2K Safe" (us-east-1)  ["cdkd/Prod [2K Safe/us-east-1/state.json"]'
      );
      expectNothingDeleted();
    });

    it('sanitises the marker-sibling region list too', async () => {
      const planted = `cdkd-bootstrap/${String.fromCharCode(27)}[2K${String.fromCharCode(13)}ap-northeast-1.json`;
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') return [MARKER_KEY, planted];
        return [];
      });

      let message = '';
      try {
        await runDestroy(['--yes', '--include-state-bucket']);
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message, 'precondition: the marker-sibling guard fired').toMatch(
        /still opted in to cdkd asset/
      );
      expect(message).toContain('region(s) "[2K ap-northeast-1" are still opted in');
      expectNothingDeleted();
    });

    it('empties + deletes the state bucket after the asset teardown', async () => {
      const rebuiltSend = vi.fn().mockImplementation(async (command: object) => {
        callLog.push(`rebuilt:${command.constructor.name}`);
        if (command instanceof ListObjectVersionsCommand) {
          return {
            Versions: [{ Key: 'cdkd/App/us-east-1/state.json', VersionId: 'v' }],
            IsTruncated: false,
          };
        }
        return {};
      });
      const rebuiltDestroy = vi.fn();
      mockRebuildClient.mockResolvedValue({ send: rebuiltSend, destroy: rebuiltDestroy });

      await runDestroy(['--yes', '--include-state-bucket']);

      expect(stateBackendMocks.deleteRawObjects).toHaveBeenCalledWith([MARKER_KEY]);
      expect(mockRebuildClient).toHaveBeenCalledWith(
        expect.anything(),
        `cdkd-state-${ACCOUNT}`,
        expect.anything()
      );
      const rebuiltNames = rebuiltSend.mock.calls.map((c) => (c[0] as object).constructor.name);
      expect(rebuiltNames).toContain(DeleteBucketCommand.name);
      expect(callLog.indexOf('state:deleteRawObjects')).toBeLessThan(
        callLog.indexOf(`rebuilt:${DeleteBucketCommand.name}`)
      );
      expect(rebuiltDestroy).toHaveBeenCalled();
    });

    it('a foreign-named delete marker, with no foreign version, neither refuses nor stops the emptying', async () => {
      await runDestroy(['--yes', '--include-state-bucket']);
      expect(s3Inputs(DeleteBucketCommand.name)).toContainEqual(
        expect.objectContaining({ Bucket: `cdkd-state-${ACCOUNT}` })
      );
      const stateDeletes = s3Inputs(DeleteObjectsCommand.name).filter((i) =>
        String((i as { Bucket?: string }).Bucket).startsWith('cdkd-state-')
      ) as { Delete: { Objects: { Key: string }[] } }[];
      expect(stateDeletes.flatMap((d) => d.Delete.Objects.map((o) => o.Key))).toContain(
        'team-notes/gone.txt'
      );
    });

    it('--include-foreign-objects deletes the bucket with its foreign objects', async () => {
      mockS3Send.mockImplementation(async (command: object) => {
        callLog.push(`s3:${command.constructor.name}`);
        if (command instanceof ListObjectVersionsCommand) {
          return String(command.input.Bucket).startsWith('cdkd-state-')
            ? { Versions: [{ Key: 'team-notes/plan.txt', VersionId: 'v0' }], IsTruncated: false }
            : { Versions: [{ Key: 'asset.zip', VersionId: 'v1' }], IsTruncated: false };
        }
        return {};
      });

      await runDestroy(['--yes', '--include-state-bucket', '--include-foreign-objects']);

      expect(s3Inputs(DeleteBucketCommand.name)).toContainEqual(
        expect.objectContaining({ Bucket: `cdkd-state-${ACCOUNT}` })
      );
    });

    it('refuses a state bucket holding objects cdkd did not write, before the prompt and any delete', async () => {
      mockS3Send.mockImplementation(async (command: object) => {
        callLog.push(`s3:${command.constructor.name}`);
        if (command instanceof ListObjectVersionsCommand) {
          return String(command.input.Bucket).startsWith('cdkd-state-')
            ? {
                // A noncurrent version is data the teardown would delete too.
                Versions: [
                  { Key: 'cdkd/App/us-east-1/lock.json', VersionId: 'v1' },
                  { Key: 'team-notes/plan.txt', VersionId: 'v0', IsLatest: false },
                ],
                IsTruncated: false,
              }
            : { Versions: [{ Key: 'asset.zip', VersionId: 'v1' }], IsTruncated: false };
        }
        return {};
      });

      await expect(runDestroy(['--yes', '--include-state-bucket'])).rejects.toMatchObject({
        code: 'STATE_BUCKET_HOLDS_FOREIGN_OBJECTS',
        message: expect.stringMatching(/team-notes\/plan\.txt[\s\S]*without --include-state-bucket/),
      });
      expectNothingDeleted();
    });

    it('--state-prefix proves a legacy-only prefix: refused (naming the flag) without it, deleted with it', async () => {
      mockS3Send.mockImplementation(async (command: object) => {
        callLog.push(`s3:${command.constructor.name}`);
        if (command instanceof ListObjectVersionsCommand) {
          return String(command.input.Bucket).startsWith('cdkd-state-')
            ? {
                Versions: [{ Key: 'team/App/state.json', VersionId: 'v0', IsLatest: false }],
                IsTruncated: false,
              }
            : { Versions: [{ Key: 'asset.zip', VersionId: 'v1' }], IsTruncated: false };
        }
        return {};
      });

      await expect(runDestroy(['--yes', '--include-state-bucket'])).rejects.toMatchObject({
        code: 'STATE_BUCKET_HOLDS_FOREIGN_OBJECTS',
        message: expect.stringContaining('re-run with --state-prefix team'),
      });
      expectNothingDeleted();

      await runDestroy(['--yes', '--include-state-bucket', '--state-prefix', 'team']);
      expect(s3Inputs(DeleteBucketCommand.name)).toContainEqual(
        expect.objectContaining({ Bucket: `cdkd-state-${ACCOUNT}` })
      );
    });

    it('stops emptying the state bucket at a page holding an object that appeared after the check', async () => {
      let listings = 0;
      mockS3Send.mockImplementation(async (command: object) => {
        callLog.push(`s3:${command.constructor.name}`);
        if (command instanceof ListObjectVersionsCommand) {
          if (!String(command.input.Bucket).startsWith('cdkd-state-')) {
            return { Versions: [{ Key: 'asset.zip', VersionId: 'v1' }], IsTruncated: false };
          }
          listings++;
          const key = listings === 1 ? 'cdkd/App/us-east-1/lock.json' : 'late/upload.bin';
          return { Versions: [{ Key: key, VersionId: 'v1' }], IsTruncated: false };
        }
        return {};
      });

      await expect(runDestroy(['--yes', '--include-state-bucket'])).rejects.toMatchObject({
        code: 'STATE_BUCKET_HOLDS_FOREIGN_OBJECTS',
      });
      const stateDeletes = s3Inputs(DeleteObjectsCommand.name).filter((i) =>
        String((i as { Bucket?: string }).Bucket).startsWith('cdkd-state-')
      );
      expect(stateDeletes).toEqual([]);
      expect(s3Inputs(DeleteBucketCommand.name)).not.toContainEqual(
        expect.objectContaining({ Bucket: `cdkd-state-${ACCOUNT}` })
      );
    });

    it('proceeds to the state bucket even when the region has no marker', async () => {
      stateBackendMocks.getRawObject.mockResolvedValue(null);
      stateBackendMocks.listRawKeys.mockResolvedValue([]);

      await runDestroy(['--yes', '--include-state-bucket']);

      expect(mockEcrSend).not.toHaveBeenCalled();
      expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
      expect(s3CommandNames()).toContain(DeleteBucketCommand.name);
      expect(s3Inputs(DeleteBucketCommand.name)).toEqual([
        { Bucket: `cdkd-state-${ACCOUNT}`, ExpectedBucketOwner: ACCOUNT },
      ]);
    });
  });

  describe('flag validation', () => {
    it('rejects --include-state-bucket without --destroy', async () => {
      const cmd = createBootstrapCommand();
      cmd.exitOverride();
      await expect(
        cmd.parseAsync(['--region', REGION, '--include-state-bucket'], { from: 'user' })
      ).rejects.toThrow(/requires --destroy/);
    });

    it('rejects --no-assets combined with --destroy', async () => {
      await expect(runDestroy(['--yes', '--no-assets'])).rejects.toThrow(
        /--no-assets cannot be combined with --destroy/
      );
      expectNothingDeleted();
    });
  });
  describe('--region case (issue #1995)', () => {
    const REGION_UPPER = REGION.toUpperCase();
    const RAW_MARKER_KEY = `cdkd-bootstrap/${REGION_UPPER}.json`;

    function markerProbes(): string[] {
      return stateBackendMocks.getRawObject.mock.calls
        .map((c) => c[0] as string)
        .filter((key) => key.startsWith('cdkd-bootstrap/'));
    }

    function infoLine(needle: string): string | undefined {
      return loggerMocks.info.mock.calls
        .map((c) => String(c[0]))
        .find((line) => line.includes(needle));
    }

    it('uses fixture spellings that actually differ', () => {
      expect(REGION_UPPER).not.toBe(REGION);
      expect(RAW_MARKER_KEY).not.toBe(MARKER_KEY);
    });

    it('canonicalizes the region before building EVERY AWS client', async () => {
      await runDestroyInRegion(REGION_UPPER, ['--yes']);

      const awsClientRegions = vi.mocked(AwsClients).mock.calls.map((c) => c[0]?.region);
      expect(awsClientRegions.length).toBeGreaterThanOrEqual(1);
      for (const r of awsClientRegions) expect(r).toBe(REGION);

      const ecrRegions = vi.mocked(ECRClient).mock.calls.map((c) => c[0]?.region);
      expect(ecrRegions.length).toBeGreaterThanOrEqual(1);
      for (const r of ecrRegions) expect(r).toBe(REGION);

      expect(vi.mocked(applyRoleArnIfSet)).toHaveBeenCalledWith(
        expect.objectContaining({ region: REGION })
      );
      const s3ClientRegions = vi.mocked(S3Client).mock.calls.map((c) => c[0]?.region);
      expect(s3ClientRegions.length).toBeGreaterThanOrEqual(1);
      for (const r of s3ClientRegions) expect(r).toBe(REGION);

      const backendRegions = vi.mocked(S3StateBackend).mock.calls.map((c) => c[2]?.region);
      expect(backendRegions.length).toBeGreaterThanOrEqual(1);
      for (const r of backendRegions) expect(r).toBe(REGION);
    });

    it('DESTROYS the storage a canonical marker names, from an UPPER-cased --region', async () => {
      await runDestroyInRegion(REGION_UPPER, ['--yes']);

      expect(s3Inputs(DeleteBucketCommand.name)).toEqual([
        { Bucket: ASSET_BUCKET, ExpectedBucketOwner: ACCOUNT },
      ]);
      const ecrCall = mockEcrSend.mock.calls[0]![0] as {
        input: { repositoryName: string; force: boolean };
      };
      expect(ecrCall.input).toEqual({ repositoryName: CONTAINER_REPO, force: true });
      expect(stateBackendMocks.deleteRawObjects).toHaveBeenCalledWith([MARKER_KEY]);
    });

    it('destroys the storage a RAW upper-cased marker names, and deletes THAT key', async () => {
      stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
        key === RAW_MARKER_KEY ? MARKER_BODY : null
      );
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') return [RAW_MARKER_KEY];
        if (prefix === '') return [RAW_MARKER_KEY];
        return [];
      });

      await runDestroyInRegion(REGION_UPPER, ['--yes']);

      expect(markerProbes()).toEqual([MARKER_KEY, RAW_MARKER_KEY]);
      expect(s3Inputs(DeleteBucketCommand.name)).toEqual([
        { Bucket: ASSET_BUCKET, ExpectedBucketOwner: ACCOUNT },
      ]);
      expect(stateBackendMocks.deleteRawObjects).toHaveBeenCalledWith([RAW_MARKER_KEY]);
      expect(infoLine('Deleted bootstrap marker')).toContain(RAW_MARKER_KEY);

      const planLine = loggerMocks.warn.mock.calls
        .map((c) => String(c[0]))
        .find((line) => line.includes('Bootstrap marker: s3://'));
      expect(planLine).toContain(RAW_MARKER_KEY);
      expect(planLine).not.toContain(MARKER_KEY);
    });

    it('does not probe a second key when the region is already canonical', async () => {
      stateBackendMocks.getRawObject.mockResolvedValue(null);

      await runDestroy(['--yes']);

      expect(markerProbes()).toEqual([MARKER_KEY]);
      expect(infoLine('No bootstrap marker for region')).toContain(`(${MARKER_KEY})`);
      expectNothingDeleted();
    });

    it('names BOTH probed keys when neither holds a marker', async () => {
      stateBackendMocks.getRawObject.mockResolvedValue(null);

      await runDestroyInRegion(REGION_UPPER, ['--yes']);

      expect(markerProbes()).toEqual([MARKER_KEY, RAW_MARKER_KEY]);
      expect(infoLine('No bootstrap marker for region')).toContain(
        `(${MARKER_KEY}, ${RAW_MARKER_KEY})`
      );
      expectNothingDeleted();
    });

    it('does not treat the SAME region under another spelling as an "other" region', async () => {
      stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
        key === RAW_MARKER_KEY ? MARKER_BODY : null
      );
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') return [RAW_MARKER_KEY];
        if (prefix === '') return [RAW_MARKER_KEY];
        return [];
      });

      await runDestroyInRegion(REGION_UPPER, ['--yes', '--include-state-bucket']);

      expect(s3Inputs(DeleteBucketCommand.name)).toEqual([
        { Bucket: ASSET_BUCKET, ExpectedBucketOwner: ACCOUNT },
        { Bucket: `cdkd-state-${ACCOUNT}`, ExpectedBucketOwner: ACCOUNT },
      ]);
      expect(stateBackendMocks.deleteRawObjects).toHaveBeenCalledWith([RAW_MARKER_KEY]);
    });

    it('still refuses --include-state-bucket for a genuinely DIFFERENT region', async () => {
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') return [MARKER_KEY, 'cdkd-bootstrap/EU-WEST-1.json'];
        if (prefix === '') return [MARKER_KEY];
        return [];
      });

      await expect(
        runDestroyInRegion(REGION_UPPER, ['--yes', '--include-state-bucket'])
      ).rejects.toThrow(/EU-WEST-1/);
      expectNothingDeleted();
    });

    it('names the OTHER region by its RAW key spelling, not the folded one', async () => {
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') {
          return [MARKER_KEY, 'cdkd-bootstrap/EU-WEST-1.json', 'cdkd-bootstrap/eu-west-1.json'];
        }
        if (prefix === '') return [MARKER_KEY];
        return [];
      });

      let err: Error | undefined;
      try {
        await runDestroyInRegion(REGION_UPPER, ['--yes', '--include-state-bucket']);
      } catch (e) {
        err = e as Error;
      }

      expect(err).toBeInstanceOf(CdkdError);
      expect((err as CdkdError).code).toBe('STATE_BUCKET_HOLDS_MARKERS');
      expect(err!.message).toContain('region(s) EU-WEST-1 are still opted in');
      expect(err!.message).not.toContain('EU-WEST-1, eu-west-1');
      expectNothingDeleted();
    });

    it('REFUSES --include-state-bucket while a same-region sibling marker survives', async () => {
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') return [MARKER_KEY, RAW_MARKER_KEY];
        if (prefix === '') return [MARKER_KEY];
        return [];
      });

      let err: Error | undefined;
      try {
        // Canonical --region on purpose: teardown-time sibling logic never engages, so only this
        // guard is tested.
        await runDestroy(['--yes', '--include-state-bucket']);
      } catch (e) {
        err = e as Error;
      }

      expect(err).toBeInstanceOf(CdkdError);
      expect((err as CdkdError).code).toBe('STATE_BUCKET_HOLDS_SIBLING_MARKERS');
      expect(err!.message).toContain(RAW_MARKER_KEY);

      expect(err!.message).not.toContain(`--region ${REGION_UPPER}`);
      expect(err!.message).toContain('ONCE');
      expect(err!.message).not.toContain('repeat until this refusal stops');
      expect(err!.message).toContain(MARKER_KEY);
      expectNothingDeleted();
    });

    it('gives a per-marker --region only when the canonical key is absent', async () => {
      const ODD_KEY = 'cdkd-bootstrap/Us-East-1.json';
      stateBackendMocks.getRawObject.mockResolvedValue(null);
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') return [ODD_KEY];
        if (prefix === '') return [];
        return [];
      });

      let err: Error | undefined;
      try {
        await runDestroy(['--yes', '--include-state-bucket']);
      } catch (e) {
        err = e as Error;
      }

      expect(err).toBeInstanceOf(CdkdError);
      expect((err as CdkdError).code).toBe('STATE_BUCKET_HOLDS_SIBLING_MARKERS');
      expect(err!.message).toContain('--region Us-East-1');
      expect(err!.message).not.toContain('ONCE');
      expectNothingDeleted();
    });

    it('finds a same-region sibling under a THIRD spelling, not just the two probed keys', async () => {
      const THIRD_KEY = 'cdkd-bootstrap/Us-East-1.json';
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') return [MARKER_KEY, THIRD_KEY];
        if (prefix === '') return [MARKER_KEY];
        return [];
      });

      let err: Error | undefined;
      try {
        await runDestroy(['--yes', '--include-state-bucket']);
      } catch (e) {
        err = e as Error;
      }

      expect(err).toBeInstanceOf(CdkdError);
      expect((err as CdkdError).code).toBe('STATE_BUCKET_HOLDS_SIBLING_MARKERS');
      expect(err!.message).toContain(THIRD_KEY);
      expect(err!.message).toContain('ONCE');
      expectNothingDeleted();
    });

    it('warns about a surviving sibling marker instead of deleting it blind', async () => {
      stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
        key === MARKER_KEY || key === RAW_MARKER_KEY ? MARKER_BODY : null
      );
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') return [MARKER_KEY, RAW_MARKER_KEY];
        if (prefix === '') return [MARKER_KEY];
        return [];
      });

      await runDestroyInRegion(REGION_UPPER, ['--yes']);

      expect(stateBackendMocks.deleteRawObjects).toHaveBeenCalledWith([MARKER_KEY]);
      expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalledWith([RAW_MARKER_KEY]);
      const warning = loggerMocks.warn.mock.calls
        .map((c) => String(c[0]))
        .find((line) => line.includes('further bootstrap marker'));
      expect(warning).toContain(RAW_MARKER_KEY);

      expect(warning).toContain(`--region ${REGION_UPPER}`);
      expect(warning).not.toContain(`--region ${REGION}'`);
    });

    it('names each surviving sibling by its OWN spelling, not the invocation region', async () => {
      const THIRD_KEY = 'cdkd-bootstrap/Us-East-1.json';
      stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
        key === MARKER_KEY ? MARKER_BODY : null
      );
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') return [MARKER_KEY, THIRD_KEY];
        if (prefix === '') return [MARKER_KEY];
        return [];
      });

      await runDestroyInRegion(REGION_UPPER, ['--yes']);

      const warning = loggerMocks.warn.mock.calls
        .map((c) => String(c[0]))
        .find((line) => line.includes(THIRD_KEY));
      expect(warning).toContain('--region Us-East-1');
    });

    it('reports a sibling-only marker instead of exiting 0 with "nothing to delete"', async () => {
      const ODD_KEY = 'cdkd-bootstrap/Us-East-1.json';
      stateBackendMocks.getRawObject.mockResolvedValue(null);
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') return [ODD_KEY];
        if (prefix === '') return [];
        return [];
      });

      await runDestroy(['--yes']);

      const warning = loggerMocks.warn.mock.calls
        .map((c) => String(c[0]))
        .find((line) => line.includes(ODD_KEY));
      expect(warning).toBeDefined();
      expect(warning).toContain('still alive');
      expect(warning).toContain('--region Us-East-1');
      expectNothingDeleted();
    });

    it('gives the per-marker --region when the marker came from the RAW key', async () => {
      const THIRD_KEY = 'cdkd-bootstrap/Us-East-1.json';
      stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
        key === RAW_MARKER_KEY ? MARKER_BODY : null
      );
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') return [RAW_MARKER_KEY, THIRD_KEY];
        if (prefix === '') return [RAW_MARKER_KEY];
        return [];
      });

      let err: Error | undefined;
      try {
        await runDestroyInRegion(REGION_UPPER, ['--yes', '--include-state-bucket']);
      } catch (e) {
        err = e as Error;
      }

      expect(err).toBeInstanceOf(CdkdError);
      expect((err as CdkdError).code).toBe('STATE_BUCKET_HOLDS_SIBLING_MARKERS');
      expect(err!.message).toContain(THIRD_KEY);
      expect(err!.message).toContain('--region Us-East-1');
      expect(err!.message).not.toContain('ONCE');
      expectNothingDeleted();
    });

    it('does not claim "no sibling" when the listing could not be made', async () => {
      stateBackendMocks.getRawObject.mockResolvedValue(null);
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') throw new Error('AccessDenied: s3:ListBucket');
        return [];
      });

      await runDestroy(['--yes']);

      const info = loggerMocks.info.mock.calls.map((c) => String(c[0]));
      expect(info.some((l) => l.includes("re-run 'cdkd bootstrap --region"))).toBe(false);
      const warns = loggerMocks.warn.mock.calls.map((c) => String(c[0]));
      const caveat = warns.find((l) => l.includes('could not be made'));
      expect(caveat).toBeDefined();
      expect(caveat).toContain('another spelling');
      expectNothingDeleted();
    });

    it('reports EVERY sibling-only marker, not just the first', async () => {
      const ODD_A = 'cdkd-bootstrap/Us-East-1.json';
      const ODD_B = 'cdkd-bootstrap/US-east-1.json';
      stateBackendMocks.getRawObject.mockResolvedValue(null);
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) =>
        prefix === 'cdkd-bootstrap/' ? [ODD_A, ODD_B] : []
      );

      await runDestroy(['--yes']);

      const warned = loggerMocks.warn.mock.calls.map((c) => String(c[0]));
      expect(warned.some((l) => l.includes(ODD_A) && l.includes('--region Us-East-1'))).toBe(true);
      expect(warned.some((l) => l.includes(ODD_B) && l.includes('--region US-east-1'))).toBe(true);
      expectNothingDeleted();
    });

    it('suppresses the re-bootstrap hint when a sibling marker exists', async () => {
      const ODD_KEY = 'cdkd-bootstrap/Us-East-1.json';
      stateBackendMocks.getRawObject.mockResolvedValue(null);
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) =>
        prefix === 'cdkd-bootstrap/' ? [ODD_KEY] : []
      );

      await runDestroy(['--yes']);

      const hint = loggerMocks.info.mock.calls
        .map((c) => String(c[0]))
        // Match the labelled line: a phrase the message never prints would make this suppression
        // check pass vacuously.
        .find((line) => /^Recreate it with: cdkd bootstrap --region /m.test(line));
      expect(hint).toBeUndefined();
    });

    it('still gives the re-bootstrap hint when NO marker for the region exists', async () => {
      stateBackendMocks.getRawObject.mockResolvedValue(null);
      stateBackendMocks.listRawKeys.mockResolvedValue([]);

      await runDestroy(['--yes']);

      const hint = loggerMocks.info.mock.calls
        .map((c) => String(c[0]))
        // Keep this pattern identical to the suppression case's, which passes vacuously if it
        // stops matching the message.
        .find((line) => /^Recreate it with: cdkd bootstrap --region /m.test(line));
      expect(hint).toBeDefined();
      expectNothingDeleted();
    });

    it('a destroy WITHOUT --include-state-bucket survives a marker listing it cannot make', async () => {
      // `--force` only avoids the state scan, which also needs `s3:ListBucket`; it is not the
      // behavior under test.
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') throw new Error('AccessDenied: s3:ListBucket');
        return [];
      });

      await runDestroy(['--yes', '--force']);

      expect(s3Inputs(DeleteBucketCommand.name)).toEqual([
        { Bucket: ASSET_BUCKET, ExpectedBucketOwner: ACCOUNT },
      ]);
      expect(stateBackendMocks.deleteRawObjects).toHaveBeenCalledWith([MARKER_KEY]);
      const warning = loggerMocks.warn.mock.calls
        .map((c) => String(c[0]))
        .find((line) => line.includes('Could not list bootstrap markers'));
      expect(warning).toBeDefined();
    });

    it('REFUSES --include-state-bucket when the marker listing cannot be made', async () => {
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === 'cdkd-bootstrap/') throw new Error('AccessDenied: s3:ListBucket');
        return [];
      });

      let err: Error | undefined;
      try {
        await runDestroy(['--yes', '--include-state-bucket']);
      } catch (e) {
        err = e as Error;
      }

      expect(err).toBeInstanceOf(CdkdError);
      expect((err as CdkdError).code).toBe('STATE_BUCKET_MARKER_SCAN_FAILED');
      expectNothingDeleted();
    });

    it('folds an UPPER-cased AWS_REGION before it reaches a client', async () => {
      const prev = process.env['AWS_REGION'];
      process.env['AWS_REGION'] = REGION_UPPER;
      try {
        await runDestroyNoRegionFlag(['--yes']);
      } finally {
        if (prev === undefined) delete process.env['AWS_REGION'];
        else process.env['AWS_REGION'] = prev;
      }

      const awsClientRegions = vi.mocked(AwsClients).mock.calls.map((c) => c[0]?.region);
      expect(awsClientRegions.length).toBeGreaterThanOrEqual(1);
      for (const r of awsClientRegions) expect(r).toBe(REGION);
      expect(stateBackendMocks.deleteRawObjects).toHaveBeenCalledWith([MARKER_KEY]);
    });

    const withNoRegionEnv = async (run: () => Promise<void>): Promise<void> => {
      const prev = process.env['AWS_REGION'];
      const prevDefault = process.env['AWS_DEFAULT_REGION'];
      delete process.env['AWS_REGION'];
      delete process.env['AWS_DEFAULT_REGION'];
      try {
        await run();
      } finally {
        ambientRegion.value = undefined;
        if (prev !== undefined) process.env['AWS_REGION'] = prev;
        if (prevDefault !== undefined) process.env['AWS_DEFAULT_REGION'] = prevDefault;
      }
    };

    it('resolves the PROFILE region when no region is named and nothing exists yet', async () => {
      ambientRegion.value = 'ap-northeast-1';
      stateBackendMocks.getRawObject.mockResolvedValue(null);
      await withNoRegionEnv(async () => {
        await runDestroyNoRegionFlag(['--yes']).catch(() => undefined);
      });
      expect(markerProbes().at(-1)).toBe('cdkd-bootstrap/ap-northeast-1.json');
    });

    it('HOLDS an existing us-east-1 opt-in rather than reporting nothing to delete', async () => {
      ambientRegion.value = 'ap-northeast-1';
      stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
        key === 'cdkd-bootstrap/us-east-1.json' ? MARKER_BODY : null
      );
      await withNoRegionEnv(async () => {
        await runDestroyNoRegionFlag(['--yes']).catch(() => undefined);
      });
      const awsClientConfigs = vi.mocked(AwsClients).mock.calls.map((c) => c[0] ?? {});
      // The last config is the operational one; the first is a throwaway for the account lookup.
      expect(awsClientConfigs.at(-1)?.region).toBe('us-east-1');
    });

    it('folds the ENV half for the role-arn STS client', async () => {
      const prev = process.env['AWS_REGION'];
      process.env['AWS_REGION'] = 'US-EAST-1';
      try {
        await runDestroyNoRegionFlag(['--yes', '--role-arn', 'arn:aws:iam::123456789012:role/R']);
      } finally {
        if (prev === undefined) delete process.env['AWS_REGION'];
        else process.env['AWS_REGION'] = prev;
      }
      expect(vi.mocked(applyRoleArnIfSet)).toHaveBeenCalledWith(
        expect.objectContaining({ region: 'us-east-1' })
      );
    });

    it('makes no extra marker read when the region is canonical', async () => {
      await runDestroy(['--yes']);

      expect(markerProbes()).toEqual([MARKER_KEY]);
    });

    it('blames the key the marker was actually READ from when it is corrupt', async () => {
      stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
        key === RAW_MARKER_KEY ? '{ not json' : null
      );

      await expect(runDestroyInRegion(REGION_UPPER, ['--yes'])).rejects.toThrow(RAW_MARKER_KEY);
      expectNothingDeleted();
    });
  });
});
