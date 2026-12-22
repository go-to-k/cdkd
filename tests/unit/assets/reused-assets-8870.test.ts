/**
 * go-to-k/cdkd#8870: which cdkd-asset-storage assets a deploy records as reused (found there, not
 * uploaded): a publisher's existence skip, or every asset under `--skip-assets`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sdk = vi.hoisted(() => ({ s3: vi.fn(), ecr: vi.fn() }));
vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return { ...actual, S3Client: vi.fn(() => ({ send: sdk.s3, destroy: vi.fn() })) };
});
vi.mock('@aws-sdk/client-ecr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ecr')>();
  return { ...actual, ECRClient: vi.fn(() => ({ send: sdk.ecr, destroy: vi.fn() })) };
});
vi.mock('../../../src/assets/manifest-passthrough-warnings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/assets/manifest-passthrough-warnings.js')>()),
  warnUnrecognizedAssetDestination: vi.fn(),
}));

import { addStacksToWorkGraph } from '../../../src/cli/commands/deploy/work-graph.js';
import { AssetPublisher, type FileAssetNodeData } from '../../../src/assets/asset-publisher.js';
import { FileAssetPublisher } from '../../../src/assets/file-asset-publisher.js';
import { DockerAssetPublisher } from '../../../src/assets/docker-asset-publisher.js';
import { WorkGraph, type WorkNode } from '../../../src/deployment/work-graph.js';
import { ReusedAssetLedger, reusedAssetLedgerOf } from '../../../src/assets/reused-assets.js';
import type { AssetModeResolver } from '../../../src/assets/asset-storage.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { DeployCommandOptions } from '../../../src/cli/commands/deploy/types.js';
import type { ConsoleLogger } from '../../../src/utils/logger.js';
import type { FileAsset, DockerImageAsset } from '../../../src/types/assets.js';

const ACCOUNT = '123456789012';
const HASH = 'a'.repeat(64);
const MARKER = { assetBucket: 'cdkd-assets-bucket', containerRepo: 'cdkd-container-assets' };

function stackWithManifest(): StackInfo {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-8870-'));
  writeFileSync(join(dir, `asset.${HASH}`), 'code');
  const manifestPath = join(dir, 'App.assets.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      version: '36.0.0',
      files: {
        [HASH]: {
          source: { path: `asset.${HASH}`, packaging: 'file' },
          destinations: {
            d: {
              bucketName: 'cdk-hnb659fds-assets-${AWS::AccountId}-${AWS::Region}',
              objectKey: `${HASH}.zip`,
            },
          },
        },
      },
      dockerImages: {
        img: {
          source: { directory: 'asset.img' },
          destinations: {
            d: {
              repositoryName: 'cdk-hnb659fds-container-assets-${AWS::AccountId}-${AWS::Region}',
              imageTag: 'img',
            },
          },
        },
      },
    })
  );
  return {
    stackName: 'App',
    displayName: 'App',
    artifactId: 'App',
    region: 'us-east-1',
    dependencyNames: [],
    assetManifestPath: manifestPath,
    assetOutdir: dir,
    template: { Resources: {} },
  } as unknown as StackInfo;
}

async function build(stack: StackInfo, options: Partial<DeployCommandOptions>, mode: unknown) {
  const workGraph = new WorkGraph();
  await addStacksToWorkGraph({
    targetStacks: [stack],
    graphKey: (s) => s.stackName,
    stackRegions: new Map(),
    baseRegion: 'us-east-1',
    assetModeResolver: { resolve: vi.fn(async () => mode) } as unknown as AssetModeResolver,
    rawNamedRegion: undefined,
    logger: { debug: vi.fn() } as unknown as ConsoleLogger,
    accountId: ACCOUNT,
    stackRedirects: new Map(),
    options: options as DeployCommandOptions,
    assetPublisher: new AssetPublisher(),
    workGraph,
    dependencyStacks: () => new Set(),
    inferredCrossStackDeps: new Map(),
  });
  return (workGraph as unknown as { nodes: Map<string, WorkNode> }).nodes;
}

beforeEach(() => {
  sdk.s3.mockReset();
  sdk.ecr.mockReset();
});

describe('the deploy work graph records reused assets per stack', () => {
  it('--skip-assets counts every redirected destination as reused', async () => {
    const stack = stackWithManifest();
    const nodes = await build(stack, { skipAssets: true }, { mode: 'cdkd-assets', marker: MARKER });
    expect([...nodes.keys()]).toEqual(['stack:App']);
    const ledger = reusedAssetLedgerOf(stack)!;
    expect(ledger.publishSkipped).toBe(true);
    expect(ledger.assets).toEqual([
      { kind: 'file', bucket: MARKER.assetBucket, key: `${HASH}.zip`, region: 'us-east-1' },
      { kind: 'image', repositoryName: MARKER.containerRepo, imageTag: 'img', region: 'us-east-1' },
    ]);
  });

  it('hands one ledger to every publish node, empty until a publisher skips', async () => {
    const stack = stackWithManifest();
    const nodes = await build(stack, {}, { mode: 'cdkd-assets', marker: MARKER });
    const ledger = reusedAssetLedgerOf(stack)!;
    expect(ledger.assets).toEqual([]);
    expect(ledger.publishSkipped).toBe(false);
    const publish = [...nodes.values()].filter((n) => n.type === 'asset-publish');
    expect(publish).toHaveLength(2);
    for (const n of publish) expect((n.data as { reuse?: unknown }).reuse).toBe(ledger);
  });

  it('keeps no ledger for a stack publishing to CDK bootstrap storage', async () => {
    const stack = stackWithManifest();
    await build(stack, { skipAssets: true }, { mode: 'legacy' });
    expect(reusedAssetLedgerOf(stack)).toBeUndefined();
  });
});

describe('AssetPublisher.executeNode notes what each publisher skipped', () => {
  it('file and image', async () => {
    const ledger = new ReusedAssetLedger(MARKER);
    const publisher = new AssetPublisher();
    const inner = publisher as unknown as {
      filePublisher: { publish: unknown };
      dockerPublisher: { push: unknown };
    };
    inner.filePublisher.publish = vi.fn(async (...args: unknown[]) => {
      (args[6] as (r: object) => void)({ bucket: MARKER.assetBucket, key: 'k.zip', region: 'us-east-1' });
    });
    inner.dockerPublisher.push = vi.fn(async (...args: unknown[]) => {
      (args[5] as (r: object) => void)({
        repositoryName: MARKER.containerRepo,
        imageTag: 't',
        region: 'us-east-1',
      });
    });
    await publisher.executeNode({
      id: 'f',
      type: 'asset-publish',
      dependencies: new Set(),
      state: 'pending',
      data: { kind: 'file', reuse: ledger } as unknown as FileAssetNodeData,
    });
    await publisher.executeNode({
      id: 'd',
      type: 'asset-publish',
      dependencies: new Set(),
      state: 'pending',
      data: { kind: 'docker-publish', reuse: ledger, asset: {} },
    } as unknown as WorkNode);
    expect(ledger.assets.map((a) => a.kind)).toEqual(['file', 'image']);
  });
});

describe('publishers report the destinations they found already there', () => {
  it('FileAssetPublisher: a HEAD hit is reported, an upload is not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-8870-'));
    writeFileSync(join(dir, 'asset.f'), 'code');
    const asset = {
      source: { path: 'asset.f', packaging: 'file' },
      destinations: { d: { bucketName: 'b', objectKey: 'k.txt', region: 'eu-west-1' } },
    } as unknown as FileAsset;
    const found: unknown[] = [];
    sdk.s3.mockResolvedValue({});
    await new FileAssetPublisher().publish('h', asset, dir, ACCOUNT, 'us-east-1', dir, (r) =>
      found.push(r)
    );
    expect(found).toEqual([{ bucket: 'b', key: 'k.txt', region: 'eu-west-1' }]);
    found.length = 0;

    sdk.s3.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'HeadObjectCommand') {
        throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
      }
      return {};
    });
    await new FileAssetPublisher().publish('h', asset, dir, ACCOUNT, 'us-east-1', dir, (r) =>
      found.push(r)
    );
    expect(found).toEqual([]);
  });

  it('DockerAssetPublisher.push: an existing tag is reported', async () => {
    sdk.ecr.mockResolvedValue({ imageDetails: [{ imageDigest: 'sha256:x' }] });
    const asset = {
      source: { directory: '.' },
      destinations: { d: { repositoryName: 'r', imageTag: 't' } },
    } as unknown as DockerImageAsset;
    const found: unknown[] = [];
    await new DockerAssetPublisher().push(asset, ACCOUNT, 'us-east-1', 'local', false, (r) =>
      found.push(r)
    );
    expect(found).toEqual([{ repositoryName: 'r', imageTag: 't', region: 'us-east-1' }]);
  });
});
