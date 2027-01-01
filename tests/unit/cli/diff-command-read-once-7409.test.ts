/**
 * COMMAND level for go-to-k/cdkd#7409: `cdkd diff --recursive` over a parent
 * whose nested row no deploy since #7409 judged. The resolver's heal reads the
 * child's state to judge the row's output, and the recursive walk then loads
 * the same child: the run's read-once view serves both from ONE `getState`.
 * The harness is `diff-stale-attribute-heal-3456.test.ts`'s, trimmed.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StackState } from '../../../src/types/state.js';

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
    getProviderFor: vi.fn(() => ({ provisionedBy: 'sdk', provider: {} })),
  })),
}));

import { createDiffCommand } from '../../../src/cli/commands/diff.js';

const CHILD_KEY = 'test-only-nested-child-secret-key-7409dddd';
const CHILD_ARN = 'arn:cdkd-local:us-east-1:123456789012:nested-stack/S/Child';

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

describe('cdkd diff --recursive reads an unjudged child once (go-to-k/cdkd#7409)', () => {
  beforeEach(() => {
    getState.mockClear();
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-7409-cmd-'));
    const childPath = join(dir, 'child.json');
    writeFileSync(childPath, JSON.stringify({ Resources: {}, Outputs: {} }));
    const param = (value: unknown) => ({
      Type: 'AWS::SSM::Parameter',
      Properties: { Type: 'String', Value: value },
    });
    mockSynthesize.mockResolvedValue({
      stacks: [
        {
          stackName: 'S',
          displayName: 'S',
          artifactId: 'S',
          region: 'us-east-1',
          template: {
            Resources: {
              Child: { Type: 'AWS::CloudFormation::Stack', Properties: {} },
              P: param({ 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Child', 'Outputs.Key'] }, '-x']] }),
            },
          },
          nestedTemplates: { Child: childPath },
          dependencyNames: [], dependencyIds: [],
          assets: [],
        },
      ],
    });
    states.byName = {
      S: {
        stackName: 'S',
        region: 'us-east-1',
        version: 16,
        resources: {
          // No `secretNamedAttributes`: a row an older cdkd wrote.
          Child: {
            physicalId: CHILD_ARN,
            resourceType: 'AWS::CloudFormation::Stack',
            properties: {},
            attributes: { 'Outputs.Key': CHILD_KEY },
            dependencies: [],
          },
          P: {
            physicalId: '/demo/7409',
            resourceType: 'AWS::SSM::Parameter',
            properties: { Type: 'String', Value: CHILD_KEY },
            attributes: {},
            dependencies: ['Child'],
          },
        },
        outputs: {},
        lastModified: 0,
      },
      'S~Child': {
        stackName: 'S~Child',
        region: 'us-east-1',
        version: 16,
        resources: {
          K: {
            physicalId: 'child-key-id',
            resourceType: 'AWS::IAM::AccessKey',
            properties: {},
            attributes: { SecretAccessKey: CHILD_KEY },
            dependencies: [],
          },
        },
        outputs: { Key: CHILD_KEY },
        lastModified: 0,
      },
    };
  });

  it('heals the row and diffs the child from one read of its state', async () => {
    const out = await runDiff(['S', '--state-bucket', 'b', '--recursive', '--json']);
    // Premise: the consumer's row rendered, the credential masked by the heal.
    expect(out).toContain('***-x');
    expect(out).not.toContain(CHILD_KEY);
    const childReads = getState.mock.calls.filter(([name]) => name === 'S~Child');
    expect(childReads).toHaveLength(1);
  }, 30_000);
});
