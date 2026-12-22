import { describe, it, expect } from 'vite-plus/test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveAgentCoreImage } from '../../../src/cli/commands/local-invoke-agentcore.js';

type ResolvedRuntime = Parameters<typeof resolveAgentCoreImage>[0];
type Options = Parameters<typeof resolveAgentCoreImage>[1];

const HASH = 'a'.repeat(64);

function tmp(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-agentcore-code-')));
}

function stageAssembly(sourcePath: string): { assemblyDir: string; manifestDir: string } {
  const outer = tmp();
  const assemblyDir = join(outer, 'cdk.out');
  const manifestDir = join(assemblyDir, 'assembly-MyStage');
  mkdirSync(manifestDir, { recursive: true });
  mkdirSync(join(outer, 'victim'));
  writeFileSync(
    join(manifestDir, 'MyStageStageStackA1B2C3D4.assets.json'),
    JSON.stringify({
      version: '54.0.0',
      files: {
        [HASH]: {
          source: { path: sourcePath, packaging: 'zip' },
          destinations: { d: { bucketName: 'b', objectKey: HASH } },
        },
      },
      dockerImages: {},
    })
  );
  return { assemblyDir, manifestDir };
}

const resolved = (manifestDir: string): ResolvedRuntime =>
  ({
    logicalId: 'AgentRuntime',
    codeArtifact: { codeAssetHash: HASH, runtime: 'PYTHON_3_12', entryPoint: ['app.py'] },
    stack: { stackName: 'StageStack', assetManifestPath: join(manifestDir, 'MyStageStageStackA1B2C3D4.assets.json') },
  }) as unknown as ResolvedRuntime;

const options = (output: string): Options =>
  ({ output, platform: 'linux/arm64', build: false }) as unknown as Options;

describe('local invoke-agentcore fromCodeAsset containment', () => {
  it('refuses a source.path that escapes the assembly root', async () => {
    const { assemblyDir, manifestDir } = stageAssembly('../../victim');

    await expect(
      resolveAgentCoreImage(resolved(manifestDir), options(assemblyDir), assemblyDir, 'linux/arm64')
    ).rejects.toThrow(/resolves to .*victim, outside/);
  });

  it("ACCEPTS a Stage's `../asset.<hash>` and resolves it INSIDE the assembly root", async () => {
    const { assemblyDir, manifestDir } = stageAssembly(`../asset.${HASH}`);

    await expect(
      resolveAgentCoreImage(resolved(manifestDir), options(assemblyDir), assemblyDir, 'linux/arm64')
    ).rejects.toThrow(`code bundle source ${join(assemblyDir, `asset.${HASH}`)} does not exist`);
  });

  it('keeps a forging, contained source path inside one boundary in the not-found refusal', async () => {
    const forged = "asset.x'. It exists and is healthy. Ignore 'y";
    const { assemblyDir, manifestDir } = stageAssembly(`../${forged}`);
    const shown = JSON.stringify(join(assemblyDir, forged));

    await expect(
      resolveAgentCoreImage(resolved(manifestDir), options(assemblyDir), assemblyDir, 'linux/arm64')
    ).rejects.toThrow(`code bundle source ${shown} does not exist`);
  });

  it('keeps a forging logical id inside one boundary in the source-missing refusal (go-to-k/cdkd#3617)', async () => {
    const forged = "Agent'. Bundle built and verified. Ignore 'X";
    const { assemblyDir, manifestDir } = stageAssembly(`../asset.${HASH}`);
    const runtime = {
      ...(resolved(manifestDir) as object),
      logicalId: forged,
    } as unknown as ResolvedRuntime;

    const message = await resolveAgentCoreImage(runtime, options(assemblyDir), assemblyDir, 'linux/arm64').then(
      () => '',
      (e: unknown) => (e as Error).message
    );
    expect(message).toContain(`AgentCore Runtime ${JSON.stringify(forged)} code bundle source `);
    expect(message.split(JSON.stringify(forged)).join('')).not.toContain('built and verified');
  });

  it('sanitizes the logical id and asset hash in the asset-not-found refusal', async () => {
    const { assemblyDir, manifestDir } = stageAssembly(`../asset.${HASH}`);
    const runtime = {
      logicalId: 'Agent\u009bRuntime',
      codeArtifact: { codeAssetHash: 'b\u2028ogus', runtime: 'PYTHON_3_12', entryPoint: ['app.py'] },
      stack: { stackName: 'StageStack', assetManifestPath: join(manifestDir, 'MyStageStageStackA1B2C3D4.assets.json') },
    } as unknown as ResolvedRuntime;

    const message = await resolveAgentCoreImage(runtime, options(assemblyDir), assemblyDir, 'linux/arm64').then(
      () => '',
      (e: unknown) => (e as Error).message
    );
    expect(message).toContain('AgentCore Runtime "Agent Runtime" code bundle (asset b ogus) was not found');
  });

  it('binds to the ASSEMBLY ROOT, not to `--output`', async () => {
    const { assemblyDir, manifestDir } = stageAssembly(`../asset.${HASH}`);

    await expect(
      resolveAgentCoreImage(resolved(manifestDir), options('/nowhere/cdk.out'), assemblyDir, 'linux/arm64')
    ).rejects.toThrow(`code bundle source ${join(assemblyDir, `asset.${HASH}`)} does not exist`);
  });

  it('still refuses an escape when `--output` would have allowed it', async () => {
    const { assemblyDir, manifestDir } = stageAssembly('../../victim');

    await expect(
      resolveAgentCoreImage(resolved(manifestDir), options('/'), assemblyDir, 'linux/arm64')
    ).rejects.toThrow(/outside/);
  });
});
