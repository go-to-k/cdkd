/**
 * go-to-k/cdkd#8870: a deploy records every cdkd-asset-storage asset its stack uses, uploaded or
 * found there, from the manifest and from the legacy synthesizer's metadata alike.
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
import { AssetPublisher } from '../../../src/assets/asset-publisher.js';
import { WorkGraph, type WorkNode } from '../../../src/deployment/work-graph.js';
import { usedAssetLedgerOf } from '../../../src/assets/used-assets.js';
import type { AssetModeResolver } from '../../../src/assets/asset-storage.js';
import type { AssemblyStack } from '../../../src/synthesis/assembly-reader.js';
import type { DeployCommandOptions } from '../../../src/cli/commands/deploy/types.js';
import type { ConsoleLogger } from '../../../src/utils/logger.js';

const ACCOUNT = '123456789012';
const HASH = 'a'.repeat(64);
const MARKER = { assetBucket: 'cdkd-assets-bucket', containerRepo: 'cdkd-container-assets' };

function stackWithManifest(): AssemblyStack {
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
    dependencyNames: [], dependencyIds: [],
    assetManifestPath: manifestPath,
    assetOutdir: dir,
    template: { Resources: {} },
  } as unknown as AssemblyStack;
}

async function build(stack: AssemblyStack, options: Partial<DeployCommandOptions>, mode: unknown) {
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

describe('the deploy work graph records the assets each stack uses', () => {
  it.each([
    ['a publishing run', {}, false],
    ['a --skip-assets run', { skipAssets: true }, true],
  ])('%s notes every redirected destination', async (_label, options, skipped) => {
    const stack = stackWithManifest();
    const nodes = await build(stack, options, { mode: 'cdkd-assets', marker: MARKER });
    expect([...nodes.keys()].some((k) => k.startsWith('asset-publish:'))).toBe(!skipped);
    const ledger = usedAssetLedgerOf(stack)!;
    expect(ledger.publishSkipped).toBe(skipped);
    expect(ledger.assets).toEqual([
      { kind: 'file', bucket: MARKER.assetBucket, key: `${HASH}.zip`, region: 'us-east-1' },
      { kind: 'image', repositoryName: MARKER.containerRepo, imageTag: 'img', region: 'us-east-1' },
    ]);
  });

  it('keeps no ledger for a stack publishing to CDK bootstrap storage', async () => {
    const stack = stackWithManifest();
    await build(stack, { skipAssets: true }, { mode: 'legacy' });
    expect(usedAssetLedgerOf(stack)).toBeUndefined();
  });

  it('notes a legacy-synthesizer stack under --skip-assets too', async () => {
    const LEGACY = 'f'.repeat(64);
    const bucketParam = `AssetParameters${LEGACY}S3BucketAAAAAAAA`;
    const keyParam = `AssetParameters${LEGACY}S3VersionKeyBBBBBBBB`;
    const hashParam = `AssetParameters${LEGACY}ArtifactHashCCCCCCCC`;
    const stack = {
      stackName: 'Legacy',
      displayName: 'Legacy',
      artifactId: 'Legacy',
      region: 'us-east-1',
      dependencyNames: [], dependencyIds: [],
      assetOutdir: '/cdk.out',
      template: {
        Parameters: {
          [bucketParam]: { Type: 'String' },
          [keyParam]: { Type: 'String' },
          [hashParam]: { Type: 'String' },
        },
        Resources: {},
      },
      legacyAssets: {
        assemblyDir: '/cdk.out',
        entries: [
          {
            packaging: 'zip',
            id: LEGACY,
            path: `asset.${LEGACY}`,
            sourceHash: LEGACY,
            s3BucketParameter: bucketParam,
            s3KeyParameter: keyParam,
            artifactHashParameter: hashParam,
          },
        ],
      },
    } as unknown as AssemblyStack;
    const nodes = await build(stack, { skipAssets: true }, { mode: 'cdkd-assets', marker: MARKER });
    expect([...nodes.keys()]).toEqual(['stack:Legacy']);
    const ledger = usedAssetLedgerOf(stack)!;
    expect(ledger.publishSkipped).toBe(true);
    expect(ledger.assets).toEqual([
      { kind: 'file', bucket: MARKER.assetBucket, key: `${LEGACY}.zip`, region: 'us-east-1' },
    ]);
  });
});
