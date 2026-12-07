/**
 * `cdkd local invoke-agentcore` builds a local container asset for the
 * runtime's own architecture (issue go-to-k/cdkd#7857). `--platform` had a
 * commander default of `linux/arm64`, so an X86_64 runtime was BUILT as arm64
 * too; the `docker run` half is pinned in
 * `local-invoke-agentcore-stdout-stream.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  buildContainerImage: vi.fn(),
}));

vi.mock('../../../src/local/docker-image-builder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/docker-image-builder.js')>();
  return { ...actual, buildContainerImage: mocks.buildContainerImage };
});

vi.mock('../../../src/assets/asset-manifest-loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/assets/asset-manifest-loader.js')>();
  class FakeLoader {
    async loadStackManifest(): Promise<object> {
      return {};
    }
  }
  return {
    ...actual,
    AssetManifestLoader: FakeLoader,
    getDockerImageBySourceHash: () => ({ asset: { source: { directory: 'asset.x' } } }),
  };
});

import { resolveAgentCoreImage } from '../../../src/cli/commands/local-invoke-agentcore.js';

type ResolvedRuntime = Parameters<typeof resolveAgentCoreImage>[0];
type Options = Parameters<typeof resolveAgentCoreImage>[1];

const runtime = (cpu?: unknown): ResolvedRuntime =>
  ({
    logicalId: 'Agent',
    containerUri: 'hash.dkr.ecr.us-east-1.amazonaws.com/cdk-assets:abc',
    stack: { stackName: 'S', assetManifestPath: '/tmp/cdk.out/S.assets.json' },
    resource: {
      Type: 'AWS::BedrockAgentCore::Runtime',
      Properties: cpu === undefined ? {} : { CpuConfigurations: cpu },
    },
  }) as unknown as ResolvedRuntime;

const options = (platform?: string): Options =>
  ({ output: 'cdk.out', build: true, ...(platform && { platform }) }) as unknown as Options;

const builtArch = (): unknown =>
  (mocks.buildContainerImage.mock.calls[0]?.[2] as { architecture?: string }).architecture;

describe('invoke-agentcore image build architecture (issue #7857)', () => {
  beforeEach(() => {
    mocks.buildContainerImage.mockReset();
    mocks.buildContainerImage.mockResolvedValue('cdkd-local-image');
  });

  it.each([
    ['X86_64', 'x86_64', [{ Architecture: 'X86_64' }]],
    ['ARM64', 'arm64', [{ Architecture: 'ARM64' }]],
    ['absent', 'arm64', undefined],
    ['unresolved', 'arm64', [{ Architecture: { Ref: 'P' } }]],
  ])('%s without --platform builds %s', async (_label, expected, cpu) => {
    await resolveAgentCoreImage(runtime(cpu), options(), '/tmp/cdk.out');
    expect(builtArch()).toBe(expected);
  });

  it('an explicit --platform wins over the template', async () => {
    await resolveAgentCoreImage(
      runtime([{ Architecture: 'X86_64' }]),
      options('linux/arm64'),
      '/tmp/cdk.out'
    );
    expect(builtArch()).toBe('arm64');
  });
});
