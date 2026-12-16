/**
 * go-to-k/cdkd#8440: an `invoke-agentcore` one-key `Fn::Sub` ContainerUri
 * naming a same-stack repository the state has no record of is left with its
 * placeholder by cdk-local, and continues to the local-asset lookup, as before
 * the PR: a trailing hash matching a local Docker asset builds it. Run on an
 * origin/main extract and on this branch alike (both state sources).
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({ buildContainerImage: vi.fn(), lookedUp: [] as string[] }));
vi.mock('cdk-local/internal', async (o) => ({
  ...(await o<object>()),
  takeAwsEmulatorStateSourceHint: () => undefined,
}));
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({ send: async () => ({ Account: '111111111111' }), destroy: () => undefined })),
  GetCallerIdentityCommand: vi.fn((i: unknown) => ({ input: i })),
}));
vi.mock('../../../src/local/docker-image-builder.js', async (o) => ({
  ...(await o<object>()),
  buildContainerImage: mocks.buildContainerImage,
}));
vi.mock('../../../src/assets/asset-manifest-loader.js', async (o) => {
  class FakeLoader {
    async loadStackManifest(): Promise<object> {
      return {};
    }
  }
  return {
    ...(await o<object>()),
    AssetManifestLoader: FakeLoader,
    getDockerImageBySourceHash: (_m: unknown, uri: string) => {
      mocks.lookedUp.push(uri);
      return uri.endsWith(':abc123') ? { asset: { source: { directory: 'asset.abc123' } } } : undefined;
    },
  };
});

import { buildAgentCoreImageContext, resolveAgentCoreImage } from '../../../src/cli/commands/local-invoke-agentcore.js';
import { resolveAgentCoreTarget } from '../../../src/local/agentcore-resolver.js';

const URI = '111111111111.dkr.ecr.us-east-1.amazonaws.com/${Repo2}:abc123';
/** The account and region as pseudo parameters: main filled them from its own set. */
const PSEUDO_URI = '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/${Repo2}:abc123';
const stackFor = (uri: string) => ({
  stackName: 'S',
  displayName: 'S',
  artifactId: 'S',
  region: 'us-east-1',
  dependencyNames: [],
  assetManifestPath: '/tmp/cdk.out/S.assets.json',
  template: {
    Resources: {
      Repo2: { Type: 'AWS::ECR::Repository', Properties: {} },
      Agent: {
        Type: 'AWS::BedrockAgentCore::Runtime',
        Properties: { AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: { 'Fn::Sub': uri } } } },
      },
    },
  },
}) as never;
const provider = () => ({
  label: 'state',
  load: vi.fn(async () => ({ region: 'us-east-1', outputs: {}, resources: {} })),
  buildCrossStackResolver: vi.fn(async () => undefined),
  dispose: vi.fn(),
});

describe('invoke-agentcore: an unrecorded ${Repo} Sub image still reaches the local asset (go-to-k/cdkd#8440)', () => {
  beforeEach(() => {
    mocks.buildContainerImage.mockReset();
    mocks.buildContainerImage.mockResolvedValue('cdkd-local-image');
    mocks.lookedUp = [];
  });

  it.each(
    [{ fromState: true }, { fromCfnStack: true }].flatMap((opts) => [
      [opts, URI, URI] as const,
      [opts, PSEUDO_URI, URI] as const,
    ])
  )('builds the matching asset (%o, %s)', async (opts, template, looked) => {
    const stack = stackFor(template);
    const options = { ...opts, region: 'us-east-1', output: 'cdk.out', build: true } as never;
    const { context } = await buildAgentCoreImageContext(stack, provider() as never, options);
    // The command's own call site on the PR head; the plain resolver on main.
    const wrapper = (await import(
      '../../../src/cli/commands/local-invoke-agentcore/' + 'image-pseudo.js'
    ).catch(() => undefined)) as { resolveAgentCoreTargetWithImageContext?: typeof resolveAgentCoreTarget } | undefined;
    const resolve = wrapper?.resolveAgentCoreTargetWithImageContext ?? resolveAgentCoreTarget;
    const resolved = resolve('Agent', [stack], context as never);
    expect(await resolveAgentCoreImage(resolved, options, '/tmp/cdk.out', 'linux/arm64')).toBe('cdkd-local-image');
    expect(mocks.lookedUp).toEqual([looked]);
  });
});
