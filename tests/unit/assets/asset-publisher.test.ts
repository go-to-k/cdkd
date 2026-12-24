import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// Mock node:fs
vi.mock('node:fs', () => ({
  readFileSync: vi.fn(),
}));

// Mock FileAssetPublisher
const mockFilePublish = vi.fn();
vi.mock('../../../src/assets/file-asset-publisher.js', () => ({
  FileAssetPublisher: vi.fn(() => ({
    publish: mockFilePublish,
  })),
}));

// Mock DockerAssetPublisher
const mockDockerBuild = vi.fn();
const mockDockerPush = vi.fn();
const mockDockerPublish = vi.fn();
vi.mock('../../../src/assets/docker-asset-publisher.js', () => ({
  DockerAssetPublisher: vi.fn(() => ({
    publish: mockDockerPublish,
    build: mockDockerBuild,
    push: mockDockerPush,
  })),
}));

// Mock @aws-sdk/client-sts
const mockStsSend = vi.fn();
const mockStsDestroy = vi.fn();
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: mockStsSend,
    destroy: mockStsDestroy,
  })),
  GetCallerIdentityCommand: vi.fn((input) => ({
    ...input,
    _type: 'GetCallerIdentity',
  })),
}));

// Mock logger
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

import { readFileSync } from 'node:fs';
import { AssetPublisher } from '../../../src/assets/asset-publisher.js';
import { AssetError } from '../../../src/utils/error-handler.js';
import type { AssetManifest } from '../../../src/types/assets.js';

describe('AssetPublisher', () => {
  let publisher: AssetPublisher;

  const makeManifest = (overrides: Partial<AssetManifest> = {}): AssetManifest => ({
    version: '36.0.0',
    files: {},
    dockerImages: {},
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    publisher = new AssetPublisher();
    mockFilePublish.mockResolvedValue(undefined);
    mockDockerPublish.mockResolvedValue(undefined);
    mockDockerBuild.mockResolvedValue(undefined);
    mockDockerPush.mockResolvedValue(undefined);
  });

  it('should publish file assets from manifest', async () => {
    const manifest = makeManifest({
      files: {
        abc123: {
          displayName: 'LambdaCode',
          source: { path: 'asset.abc123/index.js', packaging: 'file' },
          destinations: {
            current: {
              bucketName: 'cdk-assets-bucket',
              objectKey: 'assets/abc123.js',
            },
          },
        },
      },
    });

    vi.mocked(readFileSync).mockReturnValue(JSON.stringify(manifest));

    await publisher.publishFromManifest('/tmp/cdk.out/manifest.json', {
      accountId: '123456789012',
      region: 'us-east-1',
    });

    expect(mockFilePublish).toHaveBeenCalledWith(
      'abc123',
      manifest.files['abc123'],
      '/tmp/cdk.out',
      '123456789012',
      'us-east-1',
      // The app's outdir, defaulted to the manifest's directory here because
      // this manifest is a TOP-LEVEL stack's. A Stage's would differ
      // (go-to-k/cdkd#3489). It is required, before only the optional lookup: the unused `profile`
      // parameter that used to trail it is gone, because being optional and
      // last it let an old call bind a profile NAME to this bound — a required
      // parameter catches a DROP, not a SWAP (go-to-k/cdkd#3532).
      '/tmp/cdk.out',
      undefined
    );
  });

  it('should publish docker image assets from manifest', async () => {
    const manifest = makeManifest({
      dockerImages: {
        docker456: {
          displayName: 'MyImage',
          source: { directory: 'asset.docker456' },
          destinations: {
            current: {
              repositoryName: 'my-repo',
              imageTag: 'latest',
            },
          },
        },
      },
    });

    vi.mocked(readFileSync).mockReturnValue(JSON.stringify(manifest));

    await publisher.publishFromManifest('/tmp/cdk.out/manifest.json', {
      accountId: '123456789012',
      region: 'us-east-1',
    });

    expect(mockDockerBuild).toHaveBeenCalledWith(
      manifest.dockerImages['docker456'],
      '/tmp/cdk.out',
      'cdkd-asset-docker456',
      // The app's outdir, defaulted to the manifest's directory for a
      // top-level stack (go-to-k/cdkd#3489).
      '/tmp/cdk.out'
    );
    expect(mockDockerPush).toHaveBeenCalledWith(
      manifest.dockerImages['docker456'],
      '123456789012',
      'us-east-1',
      'cdkd-asset-docker456',
      // A manifest's repository is the bootstrap's; only a legacy-synthesizer
      // image asset asks the push to create one (#6421).
      false
    );
  });

  it('should skip CloudFormation template assets (top-level and nested) but publish other file assets', async () => {
    const manifest = makeManifest({
      files: {
        'template-hash': {
          displayName: 'CFnTemplate',
          source: { path: 'MyStack.template.json', packaging: 'file' },
          destinations: {
            current: {
              bucketName: 'cdk-assets-bucket',
              objectKey: 'template.json',
            },
          },
        },
        'nested-template-hash': {
          displayName: 'NestedCFnTemplate',
          // Nested-stack template — also `.template.json`, also skipped.
          source: { path: 'MyStack.MyNested.nested.template.json', packaging: 'file' },
          destinations: {
            current: {
              bucketName: 'cdk-assets-bucket',
              objectKey: 'nested.template.json',
            },
          },
        },
        // A Service Catalog ProductStack template: Service Catalog reads it
        // from the bucket, so it MUST be published (go-to-k/cdkd#8027).
        'product-template-hash': {
          displayName: 'ProductTemplate',
          source: { path: 'MyStackPsA1B2C3D4.product.template.json', packaging: 'file' },
          destinations: {
            current: {
              bucketName: 'cdk-assets-bucket',
              objectKey: 'product.json',
            },
          },
        },
        // A legitimate user `.json` file asset (e.g. a Step Functions
        // DefinitionS3Location ASL document). It is NOT a template, so it MUST
        // be published — a plain `.json` exclusion would wrongly drop it.
        'asl-hash': {
          displayName: 'StateMachineDefinition',
          source: { path: 'asset.aslhash.json', packaging: 'file' },
          destinations: {
            current: {
              bucketName: 'cdk-assets-bucket',
              objectKey: 'aslhash.json',
            },
          },
        },
        'lambda-hash': {
          displayName: 'LambdaCode',
          source: { path: 'asset.lambda/index.js', packaging: 'zip' },
          destinations: {
            current: {
              bucketName: 'cdk-assets-bucket',
              objectKey: 'assets/lambda.zip',
            },
          },
        },
      },
    });

    vi.mocked(readFileSync).mockReturnValue(JSON.stringify(manifest));

    await publisher.publishFromManifest('/tmp/cdk.out/MyStack.assets.json', {
      accountId: '123456789012',
      region: 'us-east-1',
    });

    // The stack's own template (beside `MyStack.assets.json`) and the nested
    // one are skipped; the product template, the ASL `.json` asset AND the
    // lambda zip are published.
    expect(mockFilePublish).toHaveBeenCalledTimes(3);
    
    const publishedHashes = mockFilePublish.mock.calls.map((c) => c[0]);
    expect(publishedHashes).toContain('lambda-hash');
    expect(publishedHashes).toContain('asl-hash');
    expect(publishedHashes).toContain('product-template-hash');
    expect(publishedHashes).not.toContain('template-hash');
    expect(publishedHashes).not.toContain('nested-template-hash');
  });

  it('should resolve account ID from STS if not provided', async () => {
    mockStsSend.mockResolvedValue({ Account: '999888777666' });

    const manifest = makeManifest({
      files: {
        abc123: {
          displayName: 'Asset',
          source: { path: 'asset.abc123/handler.py', packaging: 'zip' },
          destinations: {
            current: {
              bucketName: 'bucket',
              objectKey: 'key',
            },
          },
        },
      },
    });

    vi.mocked(readFileSync).mockReturnValue(JSON.stringify(manifest));

    await publisher.publishFromManifest('/tmp/cdk.out/manifest.json', {
      region: 'us-east-1',
      // accountId intentionally omitted
    });

    expect(mockStsSend).toHaveBeenCalled();
    expect(mockStsDestroy).toHaveBeenCalled();
    expect(mockFilePublish).toHaveBeenCalledWith(
      'abc123',
      expect.anything(),
      '/tmp/cdk.out',
      '999888777666',
      'us-east-1',
      '/tmp/cdk.out',
      undefined
    );
  });

  it('should report no assets when manifest is empty', async () => {
    const manifest = makeManifest({ files: {}, dockerImages: {} });

    vi.mocked(readFileSync).mockReturnValue(JSON.stringify(manifest));

    await publisher.publishFromManifest('/tmp/cdk.out/manifest.json', {
      accountId: '123456789012',
      region: 'us-east-1',
    });

    expect(mockFilePublish).not.toHaveBeenCalled();
    expect(mockDockerPublish).not.toHaveBeenCalled();
  });

  it('should throw AssetError on failure', async () => {
    mockFilePublish.mockRejectedValue(new Error('Upload failed'));

    const manifest = makeManifest({
      files: {
        abc123: {
          displayName: 'FailAsset',
          source: { path: 'asset.abc123/index.js', packaging: 'file' },
          destinations: {
            current: {
              bucketName: 'bucket',
              objectKey: 'key',
            },
          },
        },
      },
    });

    vi.mocked(readFileSync).mockReturnValue(JSON.stringify(manifest));

    await expect(
      publisher.publishFromManifest('/tmp/cdk.out/manifest.json', {
        accountId: '123456789012',
        region: 'us-east-1',
      })
    ).rejects.toThrow(AssetError);

    await expect(
      publisher.publishFromManifest('/tmp/cdk.out/manifest.json', {
        accountId: '123456789012',
        region: 'us-east-1',
      })
    ).rejects.toThrow(/Upload failed/);
  });

  describe('parallel publishing', () => {
    it('should publish multiple file assets in parallel', async () => {
      const callOrder: string[] = [];
      mockFilePublish.mockImplementation(async (hash: string) => {
        callOrder.push(`start-${hash}`);
        await new Promise((r) => setTimeout(r, 10));
        callOrder.push(`end-${hash}`);
      });

      const files: Record<string, (typeof manifest.files)[string]> = {};
      for (let i = 0; i < 4; i++) {
        files[`hash${i}`] = {
          displayName: `Asset${i}`,
          source: { path: `asset.hash${i}/index.js`, packaging: 'zip' as const },
          destinations: { current: { bucketName: 'bucket', objectKey: `key${i}` } },
        };
      }
      const manifest = makeManifest({ files });

      vi.mocked(readFileSync).mockReturnValue(JSON.stringify(manifest));

      await publisher.publishFromManifest('/tmp/cdk.out/manifest.json', {
        accountId: '123456789012',
        region: 'us-east-1',
        assetPublishConcurrency: 4,
      });

      expect(mockFilePublish).toHaveBeenCalledTimes(4);
      // All should start before any finishes (parallel)
      const starts = callOrder.filter((e) => e.startsWith('start-'));
      const firstEnd = callOrder.indexOf(callOrder.find((e) => e.startsWith('end-'))!);
      expect(starts.length).toBeGreaterThanOrEqual(2);
      // At least 2 starts before first end indicates parallelism
      const startsBeforeFirstEnd = callOrder.slice(0, firstEnd).filter((e) => e.startsWith('start-'));
      expect(startsBeforeFirstEnd.length).toBeGreaterThanOrEqual(2);
    });

    it('should build multiple docker assets in parallel', async () => {
      const callOrder: string[] = [];
      mockDockerBuild.mockImplementation(async (_asset: unknown, _dir: string, tag: string) => {
        callOrder.push(`start-${tag}`);
        await new Promise((r) => setTimeout(r, 10));
        callOrder.push(`end-${tag}`);
      });

      const dockerImages: Record<string, (typeof manifest.dockerImages)[string]> = {};
      for (let i = 0; i < 3; i++) {
        dockerImages[`docker${i}`] = {
          displayName: `Image${i}`,
          source: { directory: `asset.docker${i}` },
          destinations: { current: { repositoryName: 'repo', imageTag: `tag${i}` } },
        };
      }
      const manifest = makeManifest({ dockerImages });

      vi.mocked(readFileSync).mockReturnValue(JSON.stringify(manifest));

      await publisher.publishFromManifest('/tmp/cdk.out/manifest.json', {
        accountId: '123456789012',
        region: 'us-east-1',
        imageBuildConcurrency: 3,
      });

      expect(mockDockerBuild).toHaveBeenCalledTimes(3);
      expect(mockDockerPush).toHaveBeenCalledTimes(3);
      const startsBeforeFirstEnd = callOrder
        .slice(0, callOrder.indexOf(callOrder.find((e) => e.startsWith('end-'))!))
        .filter((e) => e.startsWith('start-'));
      expect(startsBeforeFirstEnd.length).toBeGreaterThanOrEqual(2);
    });

    it('should respect concurrency limit', async () => {
      let concurrent = 0;
      let maxConcurrent = 0;

      mockFilePublish.mockImplementation(async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 20));
        concurrent--;
      });

      const files: Record<string, (typeof manifest.files)[string]> = {};
      for (let i = 0; i < 10; i++) {
        files[`hash${i}`] = {
          displayName: `Asset${i}`,
          source: { path: `asset.hash${i}/index.js`, packaging: 'zip' as const },
          destinations: { current: { bucketName: 'bucket', objectKey: `key${i}` } },
        };
      }
      const manifest = makeManifest({ files });

      vi.mocked(readFileSync).mockReturnValue(JSON.stringify(manifest));

      await publisher.publishFromManifest('/tmp/cdk.out/manifest.json', {
        accountId: '123456789012',
        region: 'us-east-1',
        assetPublishConcurrency: 3,
      });

      expect(mockFilePublish).toHaveBeenCalledTimes(10);
      expect(maxConcurrent).toBeLessThanOrEqual(3);
      expect(maxConcurrent).toBeGreaterThanOrEqual(2); // Should actually use parallelism
    });

    it('should collect all errors from parallel publishing', async () => {
      let callCount = 0;
      mockFilePublish.mockImplementation(async () => {
        callCount++;
        if (callCount === 1 || callCount === 3) {
          throw new Error(`Fail ${callCount}`);
        }
      });

      const files: Record<string, (typeof manifest.files)[string]> = {};
      for (let i = 0; i < 4; i++) {
        files[`hash${i}`] = {
          displayName: `Asset${i}`,
          source: { path: `asset.hash${i}/index.js`, packaging: 'zip' as const },
          destinations: { current: { bucketName: 'bucket', objectKey: `key${i}` } },
        };
      }
      const manifest = makeManifest({ files });

      vi.mocked(readFileSync).mockReturnValue(JSON.stringify(manifest));

      await expect(
        publisher.publishFromManifest('/tmp/cdk.out/manifest.json', {
          accountId: '123456789012',
          region: 'us-east-1',
          assetPublishConcurrency: 2,
        })
      ).rejects.toThrow(/2 node\(s\) failed/);
    });
  });
});
