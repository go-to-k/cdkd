/**
 * COMMAND level for go-to-k/cdkd#9242: `cdkd diff` reads a destroyUnsettled marker's records
 * in AWS through the stack-tree reader, so a record of a resource a killed rollback deleted
 * previews as a create. The harness is `diff-command-read-once-7409.test.ts`'s, trimmed.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

const readCurrentState = vi.hoisted(() => vi.fn());
const states = vi.hoisted(() => ({ byName: {} as Record<string, StackState> }));
const getState = vi.hoisted(() =>
  vi.fn(async (name: string) => {
    const state = states.byName[name];
    return state ? { state: structuredClone(state), etag: 'fake' } : null;
  })
);

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));
const mockSynthesize = vi.hoisted(() => vi.fn());
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: mockSynthesize,
    expandMacrosForStacks: vi.fn(async () => undefined),
  })),
  synthesisStatusMessage: (_app: unknown, msg: string) => msg,
}));
vi.mock('../../../src/cli/config-loader.js', () => ({
  loadCdkJson: vi.fn(() => null),
  resolveApp: vi.fn(() => 'node app.ts'),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveUpdatePolicy: vi.fn(() => undefined),
  resolveSkipPrefix: vi.fn(() => true),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn((opts?: { region?: string }) => ({
    s3: {},
    configuredRegion: opts?.region,
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  runWithStackAwsClients: vi.fn((_clients: unknown, fn: () => unknown): unknown => fn()),
}));
vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState,
    saveState: vi.fn(),
    listStacks: vi.fn(async () => []),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: vi.fn(),
    ccRouteUnavailableReason: vi.fn(),
    getProviderFor: vi.fn(() => ({ provisionedBy: 'sdk', provider: { readCurrentState } })),
    getCloudControlProvider: vi.fn(() => ({ readCurrentState })),
  })),
}));

import { createDiffCommand } from '../../../src/cli/commands/diff.js';

async function runDiff(argv: string[]): Promise<string> {
  let out = '';
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => {
    throw new Error(`__process_exit__${c}`);
  }) as never);
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    out += String(chunk);
    return true;
  }) as never);
  try {
    await createDiffCommand().parseAsync(argv, { from: 'user' });
  } catch (err) {
    if (!(err instanceof Error) || !err.message.startsWith('__process_exit__')) throw err;
  } finally {
    exitSpy.mockRestore();
    writeSpy.mockRestore();
  }
  return out;
}

describe('cdkd diff over a marked record, through the command (#9242)', () => {
  beforeEach(() => {
    readCurrentState.mockImplementation(async () => RESOURCE_NOT_FOUND);
    mockSynthesize.mockResolvedValue({
      stacks: [
        {
          stackName: 'S',
          displayName: 'S',
          artifactId: 'S',
          region: 'us-east-1',
          template: {
            Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
          },
          nestedTemplates: {},
          dependencyNames: [], dependencyIds: [],
          assets: [],
        },
      ],
    });
    states.byName = {
      S: {
        stackName: 'S',
        region: 'us-east-1',
        version: 19,
        resources: {
          Q: {
            physicalId: 'q-url',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'q' },
            attributes: {},
            dependencies: [],
          },
        },
        outputs: {},
        destroyUnsettled: { since: Date.now(), inFlight: ['Q'], by: 'deploy' },
        lastModified: 0,
      },
    };
  });

  it('previews a record AWS reports gone as a create', async () => {
    const out = await runDiff(['S', '--state-bucket', 'b', '--json']);
    const nodes = JSON.parse(out) as Array<{ changes: Array<{ logicalId: string; changeType: string }> }>;
    expect(nodes.flatMap((n) => n.changes)).toContainEqual(
      expect.objectContaining({ logicalId: 'Q', changeType: 'CREATE' })
    );
    expect(readCurrentState).toHaveBeenCalled();
  }, 30_000);

  it('CONTROL: a record AWS still holds is not created', async () => {
    readCurrentState.mockImplementation(async () => ({ QueueName: 'q' }));
    const out = await runDiff(['S', '--state-bucket', 'b', '--json']);
    const nodes = JSON.parse(out) as Array<{ changes: Array<{ logicalId: string; changeType: string }> }>;
    expect(nodes.flatMap((n) => n.changes).filter((c) => c.logicalId === 'Q')).toEqual([]);
  }, 30_000);
});
