/**
 * AWS Emulator mixed mode, `cdkd local run-task`: a container whose own
 * `--env-vars` section routes a different set of services is resolved against
 * the record of ITS exceptions. Two consequences pinned here, generated over
 * each container x its routing:
 *
 * - go-to-k/cdkd#8406: its drop warnings are its own pass's, at the container
 *   and on the task (what the runner prints), not the base pass's.
 * - go-to-k/cdkd#8417: the cross-stack post-pass resolves it against that same
 *   record and its producer resolver, so an `Fn::Join` of an `Fn::ImportValue`
 *   and a `Ref` gets both halves from its own side.
 *
 * The state providers and the target resolver are doubled; the cross-stack
 * post-pass (`applyCrossStackResolverToTask`) runs for real.
 */
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  createLocalStateProvider: vi.fn(),
  resolveEcsTaskTarget: vi.fn(),
}));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createLocalStateProvider: mocks.createLocalStateProvider,
}));
vi.mock('../../../src/local/ecs-task-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveEcsTaskTarget: mocks.resolveEcsTaskTarget,
}));

import { setActiveWorkloadAwsWiring, setAwsEmulatorServiceRouting, type WorkloadAwsWiring } from 'cdk-local/internal';
import {
  applyPerContainerNames,
  runCrossStackPostPass,
} from '../../../src/cli/commands/local-run-task/per-container.js';

const MIXED = {
  mode: 'forward',
  env: {},
  scrubEnvKeys: [],
  mounts: [],
  loopbackPorts: [],
  probeHealth: true,
  dispose: () => {},
  mixed: {
    realServices: ['DYNAMODB'],
    emulatorCredentials: { accessKeyId: 'EMULATORKEY000000000', secretAccessKey: 'e' },
    emulatorEndpoint: { url: 'https://127.0.0.1:9381', hostname: '127.0.0.1', port: 9381, loopback: true },
    resignPort: 47297,
    resignEndpoint: 'https://127.0.0.1:47297',
    resignConfigHostPath: '/tmp/x/resign.json',
    emulatorClientOverride: { endpoint: 'https://127.0.0.1:9381' },
  },
} as WorkloadAwsWiring;

type Side = 'real' | 'emu';
const TABLE: Record<Side, string> = { real: 'Real-Table', emu: 'Emu-Table' };
const EXPORT: Record<Side, string> = { real: 'real-export', emu: 'emu-export' };
const NAMES = ['web', 'worker', 'api'] as const;
const DROPPED = (k: string): string => `Environment '${k}' dropped: base pass reason`;
const TASK_LEVEL = 'a task-level warning that is no container own';

/** A container both passes left with `MIXED` (cross-stack) unresolved and `LOCAL` resolved. */
function container(name: string, side: Side, ownWarnings: string[]) {
  return {
    name,
    environment: { LOCAL: TABLE[side] },
    secrets: [],
    warnings: ownWarnings,
  };
}

/** The task as `resolveEcsTaskTarget` returns it, against `side`'s record. */
function task(side: Side) {
  const containers = NAMES.map((n) => container(n, side, [DROPPED('MIXED'), DROPPED(`ONLY_${side.toUpperCase()}`)]));
  return {
    stack: { stackName: 'Svc', region: 'us-east-1' },
    taskDefinitionLogicalId: 'Task',
    resource: {
      Type: 'AWS::ECS::TaskDefinition',
      Properties: {
        ContainerDefinitions: NAMES.map((n) => ({
          Name: n,
          Environment: [
            { Name: 'LOCAL', Value: { Ref: 'Table' } },
            { Name: 'MIXED', Value: { 'Fn::Join': ['/', [{ 'Fn::ImportValue': 'Shared' }, { Ref: 'Table' }]] } },
          ],
        })),
      },
    },
    containers,
    warnings: [
      TASK_LEVEL,
      ...containers.flatMap((c) => c.warnings.map((w) => `Container '${c.name}': ${w}`)),
    ],
  };
}

/** A provider reading `side`'s copy: its record and its producer exports. */
function provider(side: Side, exported = true) {
  return {
    side,
    load: vi.fn(async () => ({ region: 'us-east-1', outputs: {}, resources: { Table: { physicalId: TABLE[side] } } })),
    buildCrossStackResolver: vi.fn(async () => ({
      resolveImport: async () => (exported ? EXPORT[side] : undefined),
      resolveGetStackOutput: async () => undefined,
    })),
    resolveTemplateSsmParameters: vi.fn(async () => ({ values: {}, secureStringLogicalIds: [] })),
    dispose: vi.fn(),
  };
}

afterEach(() => {
  setActiveWorkloadAwsWiring(undefined);
  setAwsEmulatorServiceRouting(undefined);
  for (const m of Object.values(mocks)) m.mockReset();
});

/** Every assignment of web / worker / api to excepting DynamoDB in its own section. */
const ROUTINGS = Array.from({ length: 1 << NAMES.length }, (_, bits) =>
  NAMES.filter((_, i) => bits & (1 << i))
);

describe('local run-task mixed mode: a container routed apart is its own record end to end', () => {
  it('covers every routing of three containers (population floor)', () => {
    expect(ROUTINGS).toHaveLength(8);
    expect(new Set(ROUTINGS.map((r) => r.join(','))).size).toBe(8);
  });

  it.each(ROUTINGS.map((r) => [r.join(',') || 'none', r] as const))('excepted: %s', async (_label, excepting) => {
    setActiveWorkloadAwsWiring(MIXED);
    setAwsEmulatorServiceRouting({
      realServices: ['DYNAMODB'],
      override: { endpoint: 'https://127.0.0.1:9381' },
      envOverrides: Object.fromEntries(excepting.map((n) => [n, { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' }])),
    });
    mocks.createLocalStateProvider.mockImplementation(() => provider('real'));
    mocks.resolveEcsTaskTarget.mockImplementation(() => task('real'));
    const base = task('emu');
    const baseContext = { stateResources: { Table: { physicalId: TABLE.emu } }, pseudoParameters: { region: 'us-east-1' } };
    const pass = { stateRecordRegion: 'us-east-1' };

    const routed = await applyPerContainerNames(
      base as never,
      'Svc/Task',
      [],
      { stackName: 'Svc', region: 'us-east-1' } as never,
      {} as never,
      baseContext as never,
      pass
    );
    await runCrossStackPostPass(base as never, provider('emu') as never, baseContext as never, pass, {} as never, {
      except: routed,
    });

    expect([...routed].sort()).toEqual([...excepting].sort());
    for (const name of NAMES) {
      const side: Side = (excepting as readonly string[]).includes(name) ? 'real' : 'emu';
      const c = base.containers.find((x) => x.name === name)!;
      // go-to-k/cdkd#8417: both halves of the cross-stack value from its own side.
      expect(c.environment, name).toEqual({ LOCAL: TABLE[side], MIXED: `${EXPORT[side]}/${TABLE[side]}` });
      // go-to-k/cdkd#8406: its own pass's warnings, the resolved key's gone.
      expect(c.warnings, name).toEqual([DROPPED(`ONLY_${side.toUpperCase()}`)]);
      const onTask = base.warnings.filter((w) => w.startsWith(`Container '${name}': `));
      expect(onTask, name).toEqual([`Container '${name}': ${DROPPED(`ONLY_${side.toUpperCase()}`)}`]);
    }
    expect(base.warnings).toContain(TASK_LEVEL);
  });

  it('a value its own side cannot resolve stays dropped, never taken from the other side', async () => {
    setActiveWorkloadAwsWiring(MIXED);
    setAwsEmulatorServiceRouting({
      realServices: ['DYNAMODB'],
      override: { endpoint: 'https://127.0.0.1:9381' },
      envOverrides: { web: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' } },
    });
    // The real copy of the producer exports nothing.
    mocks.createLocalStateProvider.mockImplementation(() => provider('real', false));
    mocks.resolveEcsTaskTarget.mockImplementation(() => task('real'));
    const base = task('emu');
    const baseContext = { stateResources: { Table: { physicalId: TABLE.emu } }, pseudoParameters: { region: 'us-east-1' } };
    const pass = { stateRecordRegion: 'us-east-1' };
    const routed = await applyPerContainerNames(
      base as never,
      'Svc/Task',
      [],
      { stackName: 'Svc', region: 'us-east-1' } as never,
      {} as never,
      baseContext as never,
      pass
    );
    await runCrossStackPostPass(base as never, provider('emu') as never, baseContext as never, pass, {} as never, {
      except: routed,
    });
    const web = base.containers.find((c) => c.name === 'web')!;
    expect(web.environment).toEqual({ LOCAL: TABLE.real });
    expect(web.warnings).toContain(DROPPED('MIXED'));
    // worker, on the emulator copy, still resolves.
    expect((base.containers.find((c) => c.name === 'worker')!.environment as Record<string, string>)['MIXED']).toBe(`${EXPORT.emu}/${TABLE.emu}`);
  });
});
