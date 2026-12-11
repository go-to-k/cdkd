import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import {
  AssetManifestLoader,
  getDockerImageBySourceHash,
  isTemplateCdkdDeploysItself,
  stackTemplateFileBeside,
} from '../../../src/assets/asset-manifest-loader.js';
import type { AssetManifest, DockerImageAsset, FileAsset } from '../../../src/types/assets.js';

const buildManifest = (
  dockerImages: Record<string, DockerImageAsset>
): AssetManifest => ({
  version: '52.0.0',
  files: {},
  dockerImages,
});

const baseAsset = (directory: string): DockerImageAsset => ({
  displayName: directory,
  source: { directory },
  destinations: {},
});

describe('getDockerImageBySourceHash', () => {
  it('returns the matching asset when the URI tail hash matches a manifest key', () => {
    const manifest = buildManifest({
      abcdef1234567890: baseAsset('asset.abc'),
      ffffffffffffffff: baseAsset('asset.ff'),
    });
    const result = getDockerImageBySourceHash(
      manifest,
      '111111111111.dkr.ecr.us-east-1.amazonaws.com/cdk-hnb659fds-container-assets-x:abcdef1234567890'
    );
    expect(result?.hash).toBe('abcdef1234567890');
    expect(result?.asset.source.directory).toBe('asset.abc');
  });

  it('returns the matching asset for a CDK Fn::Sub-style template body (template not yet rendered)', () => {
    const manifest = buildManifest({
      hashabcd1234: baseAsset('asset.x'),
    });
    // Note: CDK's Fn::Sub body keeps `${AWS::AccountId}` etc. as-is until
    // deploy time. The hash extraction works against the raw template tail
    // because the `:<hash>` is unaffected by upstream substitutions.
    const result = getDockerImageBySourceHash(
      manifest,
      '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/cdk-hnb659fds-container-assets-${AWS::AccountId}-${AWS::Region}:hashabcd1234'
    );
    expect(result?.hash).toBe('hashabcd1234');
  });

  it('falls back to the single-asset entry when hash extraction misses', () => {
    const manifest = buildManifest({
      onlyOne: baseAsset('asset.solo'),
    });
    const result = getDockerImageBySourceHash(
      manifest,
      'localhost:5000/repo@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    );
    expect(result?.hash).toBe('onlyOne');
  });

  it('returns undefined when no manifest entry exists', () => {
    const manifest = buildManifest({});
    expect(getDockerImageBySourceHash(manifest, 'r:abc12345')).toBeUndefined();
  });

  it('returns undefined when 2+ assets and no hash match', () => {
    const manifest = buildManifest({
      a1234567: baseAsset('asset.a'),
      b1234567: baseAsset('asset.b'),
    });
    // The URI tail hash doesn't match either entry, AND there's >1
    // candidate, so the single-asset fallback does not apply.
    const result = getDockerImageBySourceHash(manifest, 'r:cccccccc');
    expect(result).toBeUndefined();
  });

  it('rejects @sha256:<digest> immutable digest pins (no hash to extract)', () => {
    const manifest = buildManifest({
      a1234567: baseAsset('asset.a'),
      b1234567: baseAsset('asset.b'),
    });
    // Digest pins force the single-asset fallback; here it does not apply
    // (>1 asset) so we get undefined.
    const result = getDockerImageBySourceHash(
      manifest,
      'r@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    );
    expect(result).toBeUndefined();
  });
});

describe('isTemplateCdkdDeploysItself (go-to-k/cdkd#8027)', () => {
  const M = '/out/MyStack.assets.json';
  it('excludes the stack template beside its manifest and nested templates', () => {
    expect(isTemplateCdkdDeploysItself('MyStack.template.json', M)).toBe(true);
    expect(isTemplateCdkdDeploysItself('./MyStack.template.json', M)).toBe(true);
    expect(isTemplateCdkdDeploysItself('MyStack.MyNested.nested.template.json', M)).toBe(true);
  });

  it('publishes a product template, another stack template, and plain files', () => {
    expect(isTemplateCdkdDeploysItself('MyStackPsA1B2C3D4.product.template.json', M)).toBe(false);
    expect(isTemplateCdkdDeploysItself('MyStack.MyStack.v1.product.template.json', M)).toBe(false);
    expect(isTemplateCdkdDeploysItself('Other.template.json', M)).toBe(false);
    expect(isTemplateCdkdDeploysItself('asset.57e7c7fe.json', M)).toBe(false);
    expect(isTemplateCdkdDeploysItself('asset.handler/index.js', M)).toBe(false);
  });

  it('derives a dotted artifact id from the manifest, not from a name shape', () => {
    expect(stackTemplateFileBeside('/out/assembly-S/My.Stack.assets.json')).toBe(
      'My.Stack.template.json'
    );
    expect(isTemplateCdkdDeploysItself('My.Stack.template.json', '/out/My.Stack.assets.json')).toBe(
      true
    );
    expect(isTemplateCdkdDeploysItself('Stack.template.json', '/out/My.Stack.assets.json')).toBe(
      false
    );
  });

  it('excludes only nested templates without a manifest path or a non-CDK manifest name', () => {
    expect(isTemplateCdkdDeploysItself('MyStack.template.json', undefined)).toBe(false);
    expect(isTemplateCdkdDeploysItself('X.nested.template.json', undefined)).toBe(true);
    expect(stackTemplateFileBeside('/out/manifest.json')).toBeUndefined();
    expect(stackTemplateFileBeside('/out/.assets.json')).toBeUndefined();
  });
});

describe('getFileAssets', () => {
  const fileAsset = (path: string): FileAsset => ({
    displayName: path,
    source: { path, packaging: path.endsWith('.json') ? 'file' : 'zip' },
    destinations: {},
  });

  it('publishes non-template .json file assets while excluding template assets', () => {
    const loader = new AssetManifestLoader();
    const manifest: AssetManifest = {
      version: '52.0.0',
      dockerImages: {},
      files: {
        tmpl: fileAsset('MyStack.template.json'),
        nested: fileAsset('MyStack.MyNested.nested.template.json'),
        // A Service Catalog ProductStack template — Service Catalog reads it
        // from the bucket, so it MUST be published (go-to-k/cdkd#8027).
        product: fileAsset('MyStackPsA1B2C3D4.product.template.json'),
        // A Step Functions DefinitionS3Location ASL document — MUST be published.
        asl: fileAsset('asset.aslhash.json'),
        lambda: fileAsset('asset.lambda/index.js'),
      },
    };

    const result = loader.getFileAssets(manifest, '/out/MyStack.assets.json');

    expect(new Set(result.keys())).toEqual(new Set(['asl', 'lambda', 'product']));
    expect(result.has('tmpl')).toBe(false);
    expect(result.has('nested')).toBe(false);
  });
});

describe('AssetManifestLoader.loadStackManifest (cdkd#5872)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  // The layout `cdk synth` writes for a stack inside a `cdk.Stage`: the
  // manifest sits in the nested assembly and is named after the ARTIFACT id
  // (`devlocalApi6B226F7F`), not the stack name (`dev-local-Api`).
  function stageAssembly(): { manifestPath: string; nestedDir: string } {
    const outdir = mkdtempSync(join(tmpdir(), 'cdkd-5872-'));
    dirs.push(outdir);
    const nestedDir = join(outdir, 'assembly-dev-local');
    mkdirSync(nestedDir);
    const manifestPath = join(nestedDir, 'devlocalApi6B226F7F.assets.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: '55.0.0',
        files: {},
        dockerImages: { abc123: { source: { directory: '../asset.abc123' }, destinations: {} } },
      })
    );
    return { manifestPath, nestedDir };
  }

  it('reads a Stage manifest from the file the stack record names', async () => {
    const { manifestPath, nestedDir } = stageAssembly();
    const manifest = await new AssetManifestLoader().loadStackManifest(
      { stackName: 'dev-local-Api', assetManifestPath: manifestPath },
      nestedDir
    );
    expect(Object.keys(manifest?.dockerImages ?? {})).toEqual(['abc123']);
    // The stack-name spelling finds nothing there: the lookup this replaces.
    await expect(
      new AssetManifestLoader().loadManifest(nestedDir, 'dev-local-Api')
    ).resolves.toBeNull();
  });

  it('falls back to <fallbackDir>/<stackName>.assets.json without a manifest path', async () => {
    const { nestedDir } = stageAssembly();
    writeFileSync(
      join(nestedDir, 'Top.assets.json'),
      JSON.stringify({ version: '55.0.0', files: {}, dockerImages: {} })
    );
    const loader = new AssetManifestLoader();
    await expect(loader.loadStackManifest({ stackName: 'Top' }, nestedDir)).resolves.not.toBeNull();
    await expect(
      loader.loadStackManifest({ stackName: 'Absent' }, nestedDir)
    ).resolves.toBeNull();
  });
});
