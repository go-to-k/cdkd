import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockLoggerError = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: informed,
    warn: warned,
    error: mockLoggerError,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: warned, error: vi.fn() }),
  }),
}));

const informed = vi.hoisted(() => vi.fn());
const mockSynthesize = vi.hoisted(() => vi.fn());
const mockExpandMacros = vi.hoisted(() => vi.fn(async (_stacks: unknown[]) => undefined));
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: mockSynthesize,
    expandMacrosForStacks: mockExpandMacros,
  })),
  synthesisStatusMessage: (_app: unknown, msg: string) => msg,
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  loadCdkJson: vi.fn(() => null),
  resolveApp: vi.fn(() => 'node app.ts'),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveUpdatePolicy: vi.fn(() => undefined),
  // The default naming (go-to-k/cdkd#7316).
  resolveSkipPrefix: vi.fn(() => true),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
}));

const inCloudFormation = vi.hoisted(() => new Set<string>());
const asked = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    s3: {},
    destroy: vi.fn(),
    cloudFormation: {
      send: vi.fn(async ({ input }: { input: { StackName: string } }) => {
        asked.push(input.StackName);
        if (inCloudFormation.has(input.StackName)) {
          return { Stacks: [{ StackStatus: 'CREATE_COMPLETE' }] };
        }
        throw Object.assign(new Error('Stack does not exist'), { name: 'ValidationError' });
      }),
    },
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({ destroy: vi.fn() })),
}));

vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

const STACK = 'TopStack';
const OLD_ID = 'stack-Fn-OLD';
const PERMISSION_PROPS = {
  Action: 'lambda:InvokeFunction',
  FunctionName: OLD_ID,
  Principal: 'sns.amazonaws.com',
};
const record = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[]
) => ({
  physicalId,
  resourceType,
  properties,
  observedProperties: properties,
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});
const state = vi.hoisted(() => ({ current: null as unknown }));
const warned = vi.hoisted(() => vi.fn());

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: vi.fn(async (name: string) =>
      name === 'TopStack' && state.current !== null ? { state: state.current, etag: 'e' } : null
    ),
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
    getProviderFor: vi.fn(() => ({ provider: {}, provisionedBy: 'sdk' })),
    ccRouteUnavailableReason: vi.fn(() => undefined),
  })),
}));

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { createDiffCommand } from '../../../src/cli/commands/diff.js';

let lastExitCode: number | undefined;
async function runDiff(argv: string[]): Promise<string> {
  lastExitCode = undefined;
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    lastExitCode = code;
    throw new Error('__process_exit__');
  }) as never);
  try {
    await createDiffCommand().parseAsync(argv, { from: 'user' });
  } catch (err) {
    if (!(err instanceof Error) || err.message !== '__process_exit__') throw err;
  } finally {
    exitSpy.mockRestore();
  }
  return mockLoggerError.mock.calls.map((c) => String(c[0])).join('\n');
}

const QUEUE = 'AWS::SQS::Queue';

function appStack(stackName: string, queueName: string, dependencyIds: string[] = [], displayName = stackName) {
  return {
    stackName,
    displayName,
    artifactId: stackName,
    template: { Resources: { Q: { Type: QUEUE, Properties: { QueueName: queueName } } } } as {
      Resources: Record<string, unknown>;
      Outputs?: Record<string, unknown>;
    },
    dependencyNames: [],
    dependencyIds,
    region: 'us-east-1',
  };
}

const said = (): string => informed.mock.calls.map((c) => String(c[0])).join('\n');

describe('cdkd diff takes the stacks a named one depends on, as cdkd deploy does (go-to-k/cdkd#9172)', () => {
  const synthesized = (...stacks: unknown[]): void => {
    mockSynthesize.mockResolvedValue({ stacks, manifest: {}, assemblyDir: '/tmp/cdk.out' });
  };

  beforeEach(() => {
    inCloudFormation.clear();
    asked.length = 0;
    // Only TopStack has a record: its queue is replaced by the rename.
    state.current = {
      version: 16,
      region: 'us-east-1',
      stackName: STACK,
      resources: { Q: record('q-old', QUEUE, { QueueName: 'old' }, []) },
      outputs: {},
      lastModified: 0,
    };
  });

  it.each(['destructive', 'any-change'])('fails --fail-on=%s on a change in a dependency', async (kind) => {
    synthesized(appStack('Consumer', 'c', ['Mid']), appStack('Mid', 'm', [STACK]), appStack(STACK, 'new'));
    const reported = await runDiff(['Consumer', '--fail-on', kind]);
    expect(lastExitCode).toBe(1);
    if (kind === 'destructive') expect(reported).toContain(`${STACK}: ${QUEUE}`);
    expect(said()).toContain('Including dependency stack Mid (required by Consumer)');
    expect(said()).toContain(`Including dependency stack ${STACK} (required by Mid)`);
  });

  it.each(['-e', '--exclusively'])('leaves the dependency out with %s', async (flag) => {
    synthesized(appStack('Consumer', 'c', [STACK]), appStack(STACK, 'new'));
    expect(await runDiff(['Consumer', flag, '--fail-on', 'destructive'])).toBe('');
    expect(lastExitCode).toBeUndefined();
    expect(said()).not.toContain('Including dependency stack');
  });

  it('takes the stack a dependency names when two regions share its stackName (#9975)', async () => {
    const twin = { ...appStack('Consumer', 'w', [], 'West'), artifactId: 'West', region: 'us-west-2' };
    const consumer = appStack('Consumer', 'c', ['West'], 'East');
    synthesized(consumer, twin);
    await runDiff(['East']);
    expect(said()).toContain('Including dependency stack Consumer (West) (required by Consumer (East))');
  });

  it('takes the producer of an Fn::ImportValue no dependency names', async () => {
    const producer = appStack(STACK, 'new');
    producer.template.Outputs = { O: { Value: 'v', Export: { Name: 'Exported' } } };
    const consumer = appStack('Consumer', 'c');
    consumer.template.Outputs = { I: { Value: { 'Fn::ImportValue': 'Exported' } } };
    synthesized(consumer, producer);
    await runDiff(['Consumer', '--fail-on', 'destructive']);
    expect(lastExitCode).toBe(1);
  });

  it('does not take a stack that depends on the named one', async () => {
    synthesized(appStack('Producer', 'p'), appStack(STACK, 'new', ['Producer']));
    await runDiff(['Producer', '--fail-on', 'destructive']);
    expect(lastExitCode).toBeUndefined();
  });

  it('--all takes a stage stack a top-level one depends on, and names only the others as left out', async () => {
    synthesized(
      appStack('Consumer', 'c', [STACK]),
      appStack(STACK, 'new', [], `Stage/${STACK}`),
      appStack('Unused', 'u', [], 'Stage/Unused')
    );
    await runDiff(['--all', '--fail-on', 'destructive']);
    expect(lastExitCode).toBe(1);
    const leftOut = said().split('\n').filter((line) => line.includes('Unused') && !line.includes('No changes'));
    expect(leftOut.join('\n')).not.toContain(STACK);
    expect(leftOut.length).toBeGreaterThan(0);
  });

  it('leaves out a dependency CloudFormation manages, with what only it needs, and says so', async () => {
    synthesized(appStack('Consumer', 'c', ['Mid']), appStack('Mid', 'm', [STACK]), appStack(STACK, 'new'));
    inCloudFormation.add('Mid');
    expect(await runDiff(['Consumer', '--fail-on', 'destructive'])).toBe('');
    expect(lastExitCode).toBeUndefined();
    expect(said()).toContain('Mid (us-east-1) stays with CloudFormation');
    expect(said()).not.toContain('Including dependency stack');
  });

  it('takes it under --no-cfn-fallback, whose deploy asks CloudFormation nothing', async () => {
    synthesized(appStack('Consumer', 'c', ['Mid']), appStack('Mid', 'm', [STACK]), appStack(STACK, 'new'));
    inCloudFormation.add('Mid');
    await runDiff(['Consumer', '--fail-on', 'destructive', '--no-cfn-fallback']);
    expect(lastExitCode).toBe(1);
    expect(asked).toEqual([]);
  });

  it('asks CloudFormation nothing with -e, or when every stack is named', async () => {
    synthesized(appStack('Consumer', 'c', [STACK]), appStack(STACK, 'new'));
    inCloudFormation.add(STACK);
    await runDiff(['Consumer', '-e']);
    await runDiff(['Consumer', STACK]);
    expect(asked).toEqual([]);
  });
});
