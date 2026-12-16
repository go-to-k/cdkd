/**
 * AWS Emulator mixed mode, `cdkd local run-task`: a container whose own
 * `--env-vars` section routes a different set of services is resolved against
 * the record of ITS exceptions. Two consequences pinned here, generated over
 * each container x its routing:
 *
 * - go-to-k/cdkd#8406: its drop warnings are its own pass's, at the container
 *   and on the task (what the runner prints), not the base pass's.
 * - go-to-k/cdkd#8417: the cross-stack post-pass resolves its same-stack half
 *   against that same record, so an `Fn::Join` of an `Fn::ImportValue` and a
 *   `Ref` names its own side's table. The import half comes from the producer
 *   exports of the AWS Emulator copy for every container: mixed mode reads
 *   cross-stack references from that copy only (`mixed-mode-state.ts`), so the
 *   one shared resolver is built from the base provider.
 * - a container whose own copy is missing drops its state-derived values
 *   rather than keep the other side's.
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
  prepareCrossStackPass,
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
/** The producer export, read from the emulator copy for every container. */
const EXPORT = 'emu-export';
const NAMES = ['web', 'worker', 'api'] as const;
const DROPPED = (k: string): string => `Environment '${k}' dropped: base pass reason`;
const TASK_LEVEL = 'a task-level warning that is no container own';
const BASE_CONTEXT = { stateResources: { Table: { physicalId: TABLE.emu } }, pseudoParameters: { region: 'us-east-1' } };

type Kind = Side | 'none';
/** A container both passes left with `MIXED` (cross-stack) unresolved; `LOCAL` resolved unless no record. */
function container(name: string, kind: Kind) {
  return {
    name,
    environment: kind === 'none' ? {} : { LOCAL: TABLE[kind] },
    secrets: kind === 'none' ? [] : [{ name: 'S', valueFrom: `arn-${kind}` }],
    droppedSecretNames: [`D_${kind}`],
    warnings: [DROPPED('PURE'), DROPPED('MIXED'), DROPPED(`ONLY_${kind.toUpperCase()}`)],
  };
}

/** The task as `resolveEcsTaskTarget` returns it: against `kind`'s record, or none. */
function task(kind: Kind) {
  const containers = NAMES.map((n) => container(n, kind));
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
            { Name: 'PURE', Value: { 'Fn::ImportValue': 'Shared' } },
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

/** A provider for one copy. `resources: undefined` = that copy is missing. */
function provider(resources: Record<string, unknown> | undefined) {
  return {
    load: vi.fn(async () => (resources ? { region: 'us-east-1', outputs: {}, resources } : undefined)),
    buildCrossStackResolver: vi.fn(async () => ({
      resolveImport: async () => EXPORT,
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

function route(excepting: readonly string[]): void {
  setActiveWorkloadAwsWiring(MIXED);
  setAwsEmulatorServiceRouting({
    realServices: ['DYNAMODB'],
    override: { endpoint: 'https://127.0.0.1:9381' },
    envOverrides: Object.fromEntries(excepting.map((n) => [n, { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' }])),
  });
}

/** Both passes as `local run-task` runs them, the base one against the emulator copy. */
async function runBoth(base: ReturnType<typeof task>, groupRecord: Record<string, unknown> | undefined) {
  const groupProviders: ReturnType<typeof provider>[] = [];
  mocks.createLocalStateProvider.mockImplementation(() => {
    const p = provider(groupRecord);
    groupProviders.push(p);
    return p;
  });
  const baseProvider = provider(BASE_CONTEXT.stateResources);
  const pass = await prepareCrossStackPass(base as never, baseProvider as never, 'us-east-1', {} as never);
  const routed = await applyPerContainerNames(
    base as never,
    'Svc/Task',
    [],
    { stackName: 'Svc', region: 'us-east-1' } as never,
    {} as never,
    BASE_CONTEXT as never,
    pass
  );
  await runCrossStackPostPass(base as never, BASE_CONTEXT as never, pass!, {} as never, { except: routed });
  return { routed, groupProviders, baseProvider };
}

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
    route(excepting);
    mocks.resolveEcsTaskTarget.mockImplementation(() => task('real'));
    const base = task('emu');

    const { routed, groupProviders, baseProvider } = await runBoth(base, { Table: { physicalId: TABLE.real } });

    expect([...routed].sort()).toEqual([...excepting].sort());
    // One producer resolver for the run, from the base provider.
    expect(baseProvider.buildCrossStackResolver).toHaveBeenCalledTimes(1);
    for (const p of groupProviders) expect(p.buildCrossStackResolver).not.toHaveBeenCalled();
    for (const name of NAMES) {
      const side: Side = (excepting as readonly string[]).includes(name) ? 'real' : 'emu';
      const c = base.containers.find((x) => x.name === name)!;
      // go-to-k/cdkd#8417: the same-stack half from its own record.
      expect(c.environment, name).toEqual({ LOCAL: TABLE[side], PURE: EXPORT, MIXED: `${EXPORT}/${TABLE[side]}` });
      expect(c.secrets, name).toEqual([{ name: 'S', valueFrom: `arn-${side}` }]);
      expect(c.droppedSecretNames, name).toEqual([`D_${side}`]);
      // go-to-k/cdkd#8406: its own pass's warnings, the resolved key's gone.
      expect(c.warnings, name).toEqual([DROPPED(`ONLY_${side.toUpperCase()}`)]);
      const onTask = base.warnings.filter((w) => w.startsWith(`Container '${name}': `));
      expect(onTask, name).toEqual([`Container '${name}': ${DROPPED(`ONLY_${side.toUpperCase()}`)}`]);
    }
    expect(base.warnings).toContain(TASK_LEVEL);
  });

  it('a value its own record cannot resolve stays dropped, never taken from the other side', async () => {
    route(['web']);
    mocks.resolveEcsTaskTarget.mockImplementation(() => task('real'));
    const base = task('emu');
    // web's own record lacks the table its value joins.
    await runBoth(base, {});
    const web = base.containers.find((c) => c.name === 'web')!;
    expect((web.environment as Record<string, string>)['MIXED']).toBeUndefined();
    expect(web.warnings).toContain(DROPPED('MIXED'));
    expect((web.environment as Record<string, string>)['PURE']).toBe(EXPORT);
    const worker = base.containers.find((c) => c.name === 'worker')!;
    expect((worker.environment as Record<string, string>)['MIXED']).toBe(`${EXPORT}/${TABLE.emu}`);
  });

  it('a container whose own copy is missing drops its state-derived values, never keeps the other side', async () => {
    route(['web']);
    mocks.resolveEcsTaskTarget.mockImplementation(() => task('none'));
    const base = task('emu');
    const { routed } = await runBoth(base, undefined);
    expect([...routed]).toEqual(['web']);
    // Resolved against no record...
    expect(mocks.resolveEcsTaskTarget.mock.calls[0]![2]).not.toHaveProperty('stateResources');
    const web = base.containers.find((c) => c.name === 'web')!;
    // ...so nothing of the emulator copy's stays. A pure import still resolves
    // (the producer exports are shared); the same-stack half stays dropped.
    expect(web.environment).toEqual({ PURE: EXPORT });
    expect(web.secrets).toEqual([]);
    expect(web.warnings).toEqual([DROPPED('MIXED'), DROPPED('ONLY_NONE')]);
    expect(base.containers.find((c) => c.name === 'worker')!.environment).toEqual({
      LOCAL: TABLE.emu,
      PURE: EXPORT,
      MIXED: `${EXPORT}/${TABLE.emu}`,
    });
  });
});
