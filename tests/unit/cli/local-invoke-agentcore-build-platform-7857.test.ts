/**
 * `cdkd local invoke-agentcore` builds a local container asset for the
 * platform the boot resolved (issue go-to-k/cdkd#7857). `--platform` had a
 * commander default of `linux/arm64`, so an X86_64 runtime was BUILT as arm64
 * too. This file pins that `resolveAgentCoreImage` builds for the platform it
 * is handed; `local-invoke-agentcore-stdout-stream.test.ts` pins that the boot
 * hands it the same platform `docker run` gets, derived from the template.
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

// `options.platform` is deliberately the OPPOSITE of the handed platform: the
// image step must build for the argument, never re-read the flag.
const options = (platform: string): Options =>
  ({ output: 'cdk.out', build: true, platform }) as unknown as Options;

const builtArch = (): unknown =>
  (mocks.buildContainerImage.mock.calls[0]?.[2] as { architecture?: string }).architecture;

describe('invoke-agentcore image build architecture (issue #7857)', () => {
  beforeEach(() => {
    mocks.buildContainerImage.mockReset();
    mocks.buildContainerImage.mockResolvedValue('cdkd-local-image');
  });

  it.each([
    ['linux/amd64', 'x86_64', 'linux/arm64'],
    ['linux/arm64', 'arm64', 'linux/amd64'],
  ])('builds %s as %s, whatever options.platform says', async (platform, expected, flag) => {
    // The template disagrees too, so neither a re-read of the flag nor a
    // re-resolution from CpuConfigurations can pass.
    const cpu = [{ Architecture: platform === 'linux/amd64' ? 'ARM64' : 'X86_64' }];
    await resolveAgentCoreImage(runtime(cpu), options(flag), '/tmp/cdk.out', platform);
    expect(builtArch()).toBe(expected);
  });
});
