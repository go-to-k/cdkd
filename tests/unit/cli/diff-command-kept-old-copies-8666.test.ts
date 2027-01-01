/**
 * COMMAND level for go-to-k/cdkd#8666: `cdkd diff` reads the run's stacks
 * (the named ones plus their dependencies) and hands each top-level stack the
 * consumer-held check, so an old copy a stack outside the run still names is
 * kept, not destructive, and one inside the run is listed to delete.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';

/** The real selection, watched for what the command hands it. */
const selections = vi.hoisted(() => [] as { profile?: string; cfnFallback: boolean }[]);
vi.mock('../../../src/cli/commands/deploy/cfn-managed-dependencies.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../src/cli/commands/deploy/cfn-managed-dependencies.js')
    >();
  return {
    ...actual,
    selectDeployStacks: (input: Parameters<typeof actual.selectDeployStacks>[0]) => {
      selections.push(input as { profile?: string; cfnFallback: boolean });
      return actual.selectDeployStacks(input);
    },
  };
});

const inCloudFormation = vi.hoisted(() => new Set<string>());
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
const listStacks = vi.hoisted(() =>
  vi.fn(async () =>
    ['Prod', 'Cons'].map((stackName) => ({ stackName, region: 'us-east-1' }))
  )
);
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
    cloudFormation: {
      send: async ({ input }: { input: { StackName: string } }) => {
        if (inCloudFormation.has(input.StackName)) {
          return { Stacks: [{ StackStatus: 'CREATE_COMPLETE' }] };
        }
        throw Object.assign(new Error('Stack does not exist'), { name: 'ValidationError' });
      },
    },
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
    listStacks,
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

const OLD = '/app/param-old';
const param = (physicalId: string, value: string) => ({
  physicalId,
  resourceType: 'AWS::SSM::Parameter',
  properties: { Type: 'String', Value: value },
  attributes: {},
  dependencies: [],
});
const template = (value: string) => ({
  Resources: {
    P: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: value } },
  },
});
const stack = (stackName: string, value: string, dependencyIds: string[] = []) => ({
  stackName,
  displayName: stackName,
  artifactId: stackName,
  region: 'us-east-1',
  template: template(value),
  dependencyNames: [],
  dependencyIds,
  assets: [],
});

async function runDiff(argv: string[]): Promise<{ out: string; code: number | undefined }> {
  let out = '';
  let code: number | undefined;
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => {
    code = c;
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
  return { out, code };
}

describe('cdkd diff and an old copy a consumer holds (go-to-k/cdkd#8666)', () => {
  beforeEach(() => {
    getState.mockClear();
    listStacks.mockClear();
    mockSynthesize.mockResolvedValue({
      // `Dep` depends on `Cons`, which imports `Prod`'s outputs.
      stacks: [stack('Prod', 'v'), stack('Cons', 'v'), stack('Dep', 'v', ['Cons'])],
    });
    const base = { region: 'us-east-1', version: 18, outputs: {}, lastModified: 0 };
    states.byName = {
      Prod: {
        ...base,
        stackName: 'Prod',
        resources: { P: param('/app/param-new', 'v') },
        supersededResources: [
          { logicalId: 'P', supersededAt: 1, state: param(OLD, 'v'), heldForConsumers: true },
        ],
      } as unknown as StackState,
      Cons: {
        ...base,
        stackName: 'Cons',
        resources: { P: param('/app/cons', 'v'), Q: param('/app/cons-q', OLD) },
        imports: [{ sourceStack: 'Prod', sourceRegion: 'us-east-1', exportName: 'Prod:P' }],
      } as unknown as StackState,
      Dep: { ...base, stackName: 'Dep', resources: { P: param('/app/dep', 'v') } } as StackState,
    };
  });

  const oldCopies = (node: { destructiveChanges: { logicalId: string; oldCopy?: true }[] }) =>
    node.destructiveChanges.filter((c) => c.oldCopy === true).map((c) => c.logicalId);

  it('of the producer alone: kept for the consumer, and --fail-on destructive passes', async () => {
    const { out, code } = await runDiff([
      'Prod',
      '--state-bucket',
      'b',
      '--json',
      '--fail-on',
      'destructive',
    ]);
    const [prod] = JSON.parse(out);
    expect(oldCopies(prod)).toEqual([]);
    expect(prod.keptOldCopies).toEqual([
      { logicalId: 'P', resourceType: 'AWS::SSM::Parameter', heldBy: ['Cons'] },
    ]);
    expect(code ?? 0).toBe(0);
  }, 30_000);

  it('of the producer and a stack depending on the consumer: listed to delete', async () => {
    const { out, code } = await runDiff([
      'Prod',
      'Dep',
      '--state-bucket',
      'b',
      '--json',
      '--fail-on',
      'destructive',
    ]);
    const prod = JSON.parse(out).find((n: { stack: string }) => n.stack === 'Prod');
    expect(oldCopies(prod)).toEqual(['P']);
    expect(prod.keptOldCopies).toBeUndefined();
    expect(code).toBe(1);
  }, 30_000);

  it.each([
    ['CloudFormation manages the stack between them: kept', ['Mid'], []],
    ['nobody manages it: listed to delete', [], ['P']],
  ])('of the producer and a stack two steps from the consumer, %s', async (_name, live, listed) => {
    for (const name of live) inCloudFormation.add(name);
    mockSynthesize.mockResolvedValue({
      stacks: [
        stack('Prod', 'v'),
        stack('Cons', 'v'),
        stack('Mid', 'v', ['Cons']),
        stack('Dep', 'v', ['Mid']),
      ],
    });
    try {
      const { out } = await runDiff(['Prod', 'Dep', '--state-bucket', 'b', '--json']);
      const prod = JSON.parse(out).find((n: { stack: string }) => n.stack === 'Prod');
      expect(oldCopies(prod)).toEqual(listed);
    } finally {
      inCloudFormation.clear();
    }
  }, 30_000);

  it.each([
    [[], true],
    [['--no-cfn-fallback'], false],
  ])('picks the run with the flags of the diff: %j', async (flags, cfnFallback) => {
    selections.length = 0;
    await runDiff(['Prod', 'Dep', '--state-bucket', 'b', '--json', '--profile', 'dev', ...flags]);
    expect(selections.map((s) => [s.profile, s.cfnFallback])).toEqual([['dev', cfnFallback]]);
  }, 30_000);

  it('under -e: kept, as `cdkd deploy -e` leaves the consumer out of its run', async () => {
    const { out, code } = await runDiff([
      'Prod',
      'Dep',
      '-e',
      '--state-bucket',
      'b',
      '--json',
      '--fail-on',
      'destructive',
    ]);
    const nodes = JSON.parse(out);
    expect(nodes.map((n: { stack: string }) => n.stack).sort()).toEqual(['Dep', 'Prod']);
    const prod = nodes.find((n: { stack: string }) => n.stack === 'Prod');
    expect(oldCopies(prod)).toEqual([]);
    expect(prod.keptOldCopies).toHaveLength(1);
    expect(code ?? 0).toBe(0);
  }, 30_000);

  it('reads no other stack when no entry is held', async () => {
    const prod = states.byName['Prod']!;
    prod.supersededResources = prod.supersededResources!.map(
      ({ heldForConsumers: _held, ...entry }) => entry
    );
    const { out } = await runDiff(['Prod', '--state-bucket', 'b', '--json']);
    expect(oldCopies(JSON.parse(out)[0])).toEqual(['P']);
    expect(listStacks).not.toHaveBeenCalled();
  }, 30_000);
});
