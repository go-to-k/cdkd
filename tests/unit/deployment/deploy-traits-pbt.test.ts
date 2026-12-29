/** SHORT trait windows (<= 12 s) must clear within every retry budget; LONG ones never clear. */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { ConflictException } from '@aws-sdk/client-bedrock-agentcore-control';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { isInterruptWatchSigintListener } from '../../../src/provisioning/interrupt-watch.js';
import {
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import { awsSdkError } from '../_aws-sdk-error.js';
import {
  LONG,
  World,
  chainArb,
  countReach,
  newWorld,
  reached,
  runCommands,
  runWorld,
  scenarioArb,
  type Cmd,
  type Kind,
  type Scenario,
  type Traits,
} from './_traits-harness.js';
import { logger } from './_traits-hooks.js';

vi.mock('../../../src/utils/logger.js', async () => {
  const { logger } = await import('./_traits-hooks.js');
  return { getLogger: () => logger };
});

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const inert = await (
    await import('./_inert-cloudformation-client.js')
  ).withInertCloudFormationClient(importOriginal);
  const { fakeRef } = await import('./_traits-hooks.js');
  return {
    ...inert,
    getAwsClients: (...args: Parameters<typeof inert.getAwsClients>) =>
      new Proxy(inert.getAwsClients(...args), {
        get: (target, key) =>
          key === 'bedrockAgentCoreControl'
            ? {
                send: (command: unknown) => fakeRef.aws!.evaluatorClient.send(command),
                config: { region: () => Promise.resolve('us-east-1') },
              }
            : (Reflect.get(target, key) as unknown),
      }),
    AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  };
});

/** `withRetry` waits are recorded on the fake AWS clock, not slept. */
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  const { fakeRef } = await import('./_traits-hooks.js');
  return {
    ...actual,
    withRetry: (operation: () => Promise<unknown>, logicalId: string, opts: Record<string, unknown> = {}) =>
      actual.withRetry(operation, logicalId, {
        ...opts,
        sleep: async (ms: number) => {
          fakeRef.aws?.sleep(ms);
          await Promise.resolve();
        },
      }),
  };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => {
  const resolveRefs = (value: unknown, resources: Record<string, { physicalId: string }>): unknown => {
    if (Array.isArray(value)) return value.map((v) => resolveRefs(v, resources));
    if (value !== null && typeof value === 'object') {
      const ref = (value as { Ref?: unknown }).Ref;
      if (typeof ref === 'string' && Object.keys(value).length === 1) {
        const record = resources[ref];
        if (record === undefined) throw new Error(`test resolver: ${ref} is not recorded`);
        return record.physicalId;
      }
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(v, resources)]));
    }
    return value;
  };
  return {
    IntrinsicFunctionResolver: vi.fn(() => ({
      getPhysicalIdFallbackCount: vi.fn(() => 0),
      resetPhysicalIdFallbackCount: vi.fn(),
      resolve: vi.fn((value: unknown, context: { resources?: Record<string, { physicalId: string }> }) =>
        Promise.resolve(resolveRefs(value, context?.resources ?? {}))
      ),
      resolveParameters: vi.fn(() => ({})),
      evaluateConditions: vi.fn(() => Promise.resolve({})),
    })),
  };
});

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn(() => Promise.resolve()) }),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', async () => {
  const { cli } = await import('./_traits-hooks.js');
  return { ProviderRegistry: vi.fn(() => cli.registry) };
});
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  const { cli } = await import('./_traits-hooks.js');
  return { ...actual, setupStateBackend: () => Promise.resolve(cli.setup) };
});

function intEnv(name: string, fallback: number, min = Number.MIN_SAFE_INTEGER): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer of at least ${min}, got ${JSON.stringify(raw)}`);
  }
  return value;
}
const SEED = intEnv('CDKD_PBT_SEED', 7653);
const NUM_RUNS = intEnv('CDKD_PBT_RUNS', 300, 1);
const RUN_TIMEOUT_MS = 10_000;
const SHRINK_BUDGET_MS = 300_000;

describe('cdkd under AWS timing traits (specs/tla/traits/CdkdTraits.tla)', () => {
  it('the error shapes the fake AWS throws are classified as the traits need', () => {
    const transient = (e: Error) => isRetryableTransientError(e, retryClassificationText(e));
    expect(
      transient(
        awsSdkError('The role defined for R1 cannot be assumed by Lambda.', 'InvalidParameterValueException')
      )
    ).toBe(true);
    expect(
      transient(
        awsSdkError(
          'The operation cannot be performed at this time. The function is currently in the following state: Pending',
          'ResourceConflictException'
        )
      )
    ).toBe(true);
    expect(transient(awsSdkError('Not authorized to perform DescribeSecurityGroups', 'InvalidInputException'))).toBe(true);
    expect(
      transient(awsSdkError('Unable to validate provided Kinesis Data Stream.', 'InvalidRequestException'))
    ).toBe(true);
    expect(transient(awsSdkError('DependencyViolation: resource x has a dependent object', 'DependencyViolation'))).toBe(
      true
    );
    expect(
      transient(awsSdkError('Invalid request: the referenced resource x was not found', 'InvalidRequestException'))
    ).toBe(false);
    expect(transient(awsSdkError('1 validation error detected: Value at injected failure', 'ValidationException'))).toBe(
      false
    );
    const conflict = new ConflictException({
      $metadata: { httpStatusCode: 409 },
      message: 'Concurrent Modification of Evaluator, please wait and try again',
    });
    expect(transient(conflict)).toBe(false);
  });

  it(
    'creates, rollbacks, replacements and destroys keep P1, P2, P3rb, P3destroy and RefusedReplacementKeepsOld',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.oneof({ weight: 4, arbitrary: scenarioArb }, { weight: 1, arbitrary: chainArb }),
          fc.scheduler(),
          async (sc, s) => {
          const world = await runWorld(sc, s);
          countReach();
          expect(world.s3.unexpected).toEqual([]);
          expect(world.violations).toEqual([]);
          expect(world.staleReaders).toEqual([]);
        }),
        { seed: SEED, numRuns: NUM_RUNS, timeout: RUN_TIMEOUT_MS }
      );
      if (process.env['CDKD_PBT_REACH'] !== undefined) console.log('REACH', JSON.stringify([...reached]));
      // These floors hold at the CI seed and run count. The kept CREATE shape is reached only past
      // 300 runs, and #7746's only through #9401 before its fix, so pinned cases below cover them.
      if (SEED === 7653 && NUM_RUNS >= 300) {
        for (const [shape, count] of reached) {
          if (shape.includes('#7736') || shape.includes('#7735') || shape.includes('#7746')) continue;
          expect(count, shape).toBeGreaterThan(0);
        }
      }
    },
    SHRINK_BUDGET_MS
  );

  const immediate = {
    schedule: <T>(p: Promise<T>) => p,
    waitFor: <T>(p: Promise<T>) => p,
  } as unknown as fc.Scheduler;
  const none: Traits = { prop: 0, pend: 0, asyncDel: 0, inuse: false, conf: 0 };
  const reversalCase = (
    driver: 'auto' | 'cli',
    concurrency: number,
    failDeps: number[],
    deps: number[][] = [[], [0]],
    kinds: Kind[] = ['deleteFirst', 'generic']
  ): Scenario => {
    const n = deps.length;
    const keep = Array.from({ length: n }, () => false);
    return {
      n,
      deps,
      kinds,
      traits: Array.from({ length: n }, () => none),
      concurrency,
      cmds: [
        { kind: 'deploy', replace: keep, fail: false, failDeps: [], refuse: null, envTicks: [] },
        {
          kind: 'deploy',
          replace: keep.map((_, i) => i === 0),
          fail: true,
          failDeps,
          refuse: null,
          envTicks: [],
          ...(driver === 'cli' && { noRollback: true as const }),
        },
        ...(driver === 'cli' ? [{ kind: 'rollback' as const }] : []),
      ],
    };
  };
  const liveRefs = (world: World, logicalId: string): string[] => {
    const id = world.recorded().get(logicalId)!;
    return world.aws.live.get(id)!.refs;
  };
  const updatesIn = (world: World, from: number, logicalId: string): number =>
    world.aws.updates.slice(from).filter((u) => u === logicalId).length;

  for (const driver of ['auto', 'cli'] as const) {
    it(`${driver}: an unreached reader is re-pointed from the deleted id onto the re-created one (a)`, async () => {
      const world = await runWorld(reversalCase(driver, 2, []), immediate);
      expect(world.violations).toEqual([]);
      expect(world.staleReaders).toEqual([]);
      expect(world.trace.find((t) => t.startsWith('d1:'))).toMatch(/^d1:error/);
      if (driver === 'cli') expect(world.trace.at(-1)).toMatch(/^r2:ok/);
      expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
      expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
    });

    it(`${driver}: an updated reader is reverted onto the re-created id, not the deleted one (b)`, async () => {
      const world = await runWorld(reversalCase(driver, 1, [0]), immediate);
      expect(world.violations).toEqual([]);
      expect(world.trace.join('\n')).not.toMatch(/missingProducer/);
      expect(world.staleReaders).toEqual([]);
      expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
      expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
    });

    it(`${driver}: a re-point AWS refuses is reported, and the reader named as left`, async () => {
      const sc = reversalCase(driver, 2, []);
      const warn = logger['warn'] as ReturnType<typeof vi.fn>;
      warn.mockClear();
      const world = newWorld(sc);
      world.aws.sched = immediate;
      await runCommands(world, { ...sc, cmds: sc.cmds.slice(0, 1) }, immediate);
      sc.traits[0] = { ...none, prop: LONG };
      await runCommands(world, { ...sc, cmds: sc.cmds.slice(1) }, immediate);
      const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toMatch(/R1 still reference the one it replaced/);
      if (driver === 'cli') expect(world.trace.at(-1)).toMatch(/^r1:error Rollback completed with 1 fa/);
      expect(world.trace.join('\n')).toMatch(/prop/);
    });

    it(`${driver}: a reader of a reader is left alone; only the direct reader moves`, async () => {
      const sc = reversalCase(driver, 2, [], [[], [0], [1]], ['deleteFirst', 'generic', 'generic']);
      const world = newWorld(sc);
      world.aws.sched = immediate;
      await runCommands(world, { ...sc, cmds: sc.cmds.slice(0, 1) }, immediate);
      const from = world.aws.updates.length;
      await runCommands(world, { ...sc, cmds: sc.cmds.slice(1) }, immediate);
      expect(world.violations).toEqual([]);
      expect(world.staleReaders).toEqual([]);
      expect(updatesIn(world, from, 'R2')).toBe(0);
      expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    });
  }

  it('cli: Ctrl-C while the last sweep re-points readers keeps the journal for a re-run', async () => {
    const sc = reversalCase('cli', 2, [], [[], [0], [0]], ['deleteFirst', 'generic', 'generic']);
    const world = newWorld(sc);
    world.aws.sched = immediate;
    await runCommands(world, { ...sc, cmds: sc.cmds.slice(0, 2) }, immediate);
    const sigint = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    world.aws.onUpdate = () => {
      world.aws.onUpdate = undefined;
      // `cdkd rollback`'s own SIGINT handler is the last one registered.
      (
            process.listeners('SIGINT').filter((l) => !isInterruptWatchSigintListener(l)).at(-1) as () => void
          )();
    };
    try {
      await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    } finally {
      sigint.mockRestore();
    }
    expect(world.trace.at(-1)).toMatch(/^r0:error .*interrupted/i);
    expect(world.json<{ segments: unknown[] }>(world.journalKey)?.segments.length).toBeGreaterThan(0);
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(liveRefs(world, 'R2')).toEqual([world.recorded().get('R0')]);
  });

  it('cli: a re-run after a reader revert failed moves that reader onto the re-created id (b)', async () => {
    const sc = reversalCase('cli', 1, [0]);
    const world = newWorld(sc);
    world.aws.sched = immediate;
    await runCommands(world, { ...sc, cmds: sc.cmds.slice(0, 2) }, immediate);
    sc.traits[0] = { ...none, prop: LONG };
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:error/);
    sc.traits[0] = none;
    world.aws.sleep(LONG);
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:ok refusals=\[\]$/);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
  });
});

describe('traits property: minimised shapes', () => {
  const immediate = {
    schedule: <T>(p: Promise<T>) => p,
    waitFor: <T>(p: Promise<T>) => p,
  } as unknown as fc.Scheduler;
  const none: Traits = { prop: 0, pend: 0, asyncDel: 0, inuse: false, conf: 0 };
  const plain = (replace: boolean[]): Extract<Cmd, { kind: 'deploy' }> => ({
    kind: 'deploy',
    replace,
    fail: false,
    failDeps: [],
    refuse: null,
    envTicks: [],
  });
  const liveRefs = (world: World, logicalId: string): string[] | undefined =>
    world.aws.live.get(world.recorded().get(logicalId)!)?.refs;

  it('(A) a re-created old copy names its producer as the rollback restored it, not the id the forward deleted', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'deleteFirst'],
      traits: [none, { ...none, asyncDel: LONG }],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, true]), noRollback: true },
        { kind: 'rollback', heal: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r2:ok/);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
  });

  it('(A) readers of a re-created old copy are moved onto its new id', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [{ ...none, asyncDel: LONG }, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, false]), noRollback: true },
        { kind: 'rollback', heal: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r2:ok/);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
  });

  it('cli: (A) a re-run moves the reader a refused re-point left on the deleted copy', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [{ ...none, asyncDel: LONG }, none],
      concurrency: 1,
      cmds: [plain([false, false]), { ...plain([true, false]), noRollback: true }],
    };
    const world = newWorld(sc);
    world.aws.sched = immediate;
    await runCommands(world, sc, immediate);
    sc.traits[0] = { ...none, prop: LONG };
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback', heal: true }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:error/);
    expect(world.recorded().get('R0')).not.toBe('R0-000001');
    expect(liveRefs(world, 'R1')).toEqual(['R0-000001']);
    sc.traits[0] = none;
    world.aws.sleep(LONG);
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:ok refusals=\[\]$/);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
  });

  // Holds the name past the deploy's create budget, but frees it within the rollback re-create's
  // retries.
  const PAST_FORWARD_BUDGET = 1_000_000;
  it('auto: (A) a re-created old copy names its producer as the rollback restored it', async () => {
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    warn.mockClear();
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'deleteFirst'],
      traits: [none, { ...none, asyncDel: PAST_FORWARD_BUDGET }],
      concurrency: 1,
      cmds: [plain([false, false]), plain([true, true])],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^d1:error/);
    expect(world.trace.join('\n')).not.toMatch(/missingProducer/);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/Rollback failed for R1/);
    expect(world.recorded().get('R0')).not.toBe('R0-000001');
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
  });

  it('auto: (A) readers of a re-created old copy are moved onto its new id', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [{ ...none, asyncDel: PAST_FORWARD_BUDGET }, none],
      concurrency: 1,
      cmds: [plain([false, false]), plain([true, false])],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^d1:error/);
    expect(world.recorded().get('R0')).not.toBe('R0-000001');
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
  });

  it('(C) a reader skipped as replaced by a later attempt is still moved by the sweep', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'deleteFirst'],
      traits: [none, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, true]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
        { ...plain([false, false]), fail: true, noRollback: true, overKeptSegments: true },
        { kind: 'rollback' },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r3:/);
    expect(world.staleReaders).toEqual([]);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
  });

  it('cli: a re-adopt keeps the new copy a reader whose revert failed still uses', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['generic', 'generic'],
      traits: [none, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, false]), fail: true, failDeps: [1], noRollback: true },
        { kind: 'rollback', staleOld: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r2:error/);
    expect(world.staleReaders).toEqual([]);
    const b = world.recorded().get('R0')!;
    expect(b).not.toBe('R0-000001');
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(b);
    expect(liveRefs(world, 'R1')).toEqual([b]);
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback', heal: true }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:ok/);
    expect(world.recorded().get('R0')).toBe('R0-000001');
    expect(liveRefs(world, 'R1')).toEqual(['R0-000001']);
    expect(world.aws.existing().map((l) => l.physicalId)).not.toContain(b);
  });

  it('cli: a re-adopt kept for a reader still has its own references moved', async () => {
    const sc: Scenario = {
      n: 3,
      deps: [[], [0], [1]],
      kinds: ['deleteFirst', 'generic', 'generic'],
      traits: [none, none, none],
      concurrency: 1,
      cmds: [
        plain([false, false, false]),
        { ...plain([true, true, false]), fail: true, failDeps: [2], noRollback: true },
        { kind: 'rollback', staleOld: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r2:error/);
    expect(world.violations).toEqual([]);
    expect(world.recorded().get('R1')).not.toBe('R1-000002');
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(liveRefs(world, 'R2')).toEqual([world.recorded().get('R1')]);
  });

  it('auto: a created resource a reader on a lost copy still uses is kept, and the reader settled', async () => {
    const sc: Scenario = {
      n: 5,
      deps: [[], [], [], [2], [3]],
      kinds: ['generic', 'generic', 'deleteFirst', 'deleteFirst', 'generic'],
      traits: [none, none, none, none, none],
      concurrency: 1,
      cmds: [
        plain([false, false, false, false, false]),
        { ...plain([false, false, true, true, false]), fail: true, noRollback: true },
        { kind: 'rollback', outage: true },
        { kind: 'rollback', heal: true },
        { ...plain([false, false, false, false, false]), fail: true },
      ],
    };
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^d4:error/);
    const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toMatch(/not reverting R4: .*cdkd deploy/);
    expect(warned).not.toMatch(/Not deleting created R3 yet/);
    const r3 = world.recorded().get('R3');
    expect(r3).toBeDefined();
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(r3);
    expect(liveRefs(world, 'R4')).toEqual([r3]);
    expect(world.violations).toEqual([]);
    world.pairActive = true;
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:error Rollback completed with \d+ skipped\/unrecoverable/);
    expect(world.json(world.journalKey)).toBeUndefined();
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:error Nothing to roll back/);
    expect(liveRefs(world, 'R4')).toEqual([world.recorded().get('R3')]);
  });

  it('cli: a re-run reads a reversal whose re-create was sent moved ids as done', async () => {
    const sc: Scenario = {
      n: 5,
      deps: [[], [0], [1], [], [2]],
      kinds: ['deleteFirst', 'deleteFirst', 'generic', 'generic', 'generic'],
      traits: [none, none, none, none, none],
      concurrency: 1,
      cmds: [
        plain([false, false, false, false, false]),
        { ...plain([true, true, true, false, false]), fail: true, noRollback: true },
        { kind: 'rollback', staleOld: true },
        { kind: 'rollback', heal: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r3:ok/);
    expect(world.staleReaders).toEqual([]);
    expect(liveRefs(world, 'R2')).toEqual([world.recorded().get('R1')]);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
  });

  it('auto: a re-adopt keeps the new copy a reader whose revert failed still uses', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['generic', 'generic'],
      traits: [none, none],
      concurrency: 1,
      cmds: [plain([false, false]), { ...plain([true, false]), fail: true, failDeps: [1] }],
    };
    const world = newWorld(sc);
    world.aws.sched = immediate;
    await runCommands(world, { ...sc, cmds: sc.cmds.slice(0, 1) }, immediate);
    const a = world.aws.live.get('R0-000001')!;
    a.propUntil = world.aws.clock + LONG;
    a.stale = true;
    await runCommands(world, { ...sc, cmds: sc.cmds.slice(1) }, immediate);
    expect(world.trace.at(-1)).toMatch(/^d0:error/);
    const b = world.recorded().get('R0')!;
    expect(b).not.toBe('R0-000001');
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(b);
    expect(liveRefs(world, 'R1')).toEqual([b]);
  });

  // At the CI seed only #9401 reached this shape: a reader re-created onto a producer whose
  // reversal failed. The case #7746 names reaches it here.
  it("a re-run reads the copy a newer segment's replay re-created as the older op's (#7746, #7739)", async () => {
    const key = "a copy an earlier replay put back read as this op's (#7746, #7739)";
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [none, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, false]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
        { ...plain([true, false]), fail: true, noRollback: true, overKeptSegments: true },
        { kind: 'rollback' },
      ],
    };
    const before = reached.get(key)!;
    const world = await runWorld(sc, immediate);
    countReach();
    expect(reached.get(key)).toBe(before + 1);
    expect(world.trace.at(-1)).toMatch(/^r3:ok/);
    expect(world.violations).toEqual([]);
  });

  it("an older segment's replacement leaves the copy a newer reversal held for a listed reader (#9446)", async () => {
    const key = 'reversal held for a kept copy reading its new one (#9446)';
    const failing = (replace: boolean[]): Extract<Cmd, { kind: 'deploy' }> => ({
      ...plain(replace),
      fail: true,
      failDeps: [0, 1],
      noRollback: true,
      overKeptSegments: true,
    });
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'evaluator'],
      traits: [none, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        failing([true, false]),
        failing([true, true]),
        { ...failing([true, false]), back: true },
        { kind: 'rollback' },
      ],
    };
    const before = reached.get(key)!;
    const world = await runWorld(sc, immediate);
    countReach();
    expect(reached.get(key)).toBe(before + 1);
    expect(world.violations).toEqual([]);
    expect(world.recorded().get('R0')).toBe('R0-000006');
  });

  it('a rollback that restores a reference already dangling before its deploy is not a P3rb violation', async () => {
    const t = (asyncDel: number, pend = 0, prop = 0): Traits => ({ prop, pend, asyncDel, inuse: false, conf: 0 });
    const sc: Scenario = {
      n: 5,
      deps: [[], [], [], [2], [3]],
      kinds: ['generic', 'generic', 'deleteFirst', 'deleteFirst', 'generic'],
      traits: [t(500, 0, 500), t(500, 500, 500), none, none, t(500, 500)],
      concurrency: 1,
      cmds: [
        plain([false, false, false, false, false]),
        { ...plain([false, false, true, true, true]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' }, noRollback: true },
        { kind: 'rollback', outage: true },
        { kind: 'rollback', heal: true },
        { ...plain([false, false, false, false, false]), fail: true },
      ],
    };
    // What each deploy reads as dangling when it starts: the last deploy's is the shape.
    const atStart: Array<{ at: number; refs: Set<string> }> = [];
    const world = await runWorld(sc, immediate, (w) => {
      const read = w.danglingRefs.bind(w);
      w.danglingRefs = () => {
        const refs = read();
        atStart.push({ at: w.trace.length, refs });
        return refs;
      };
    });
    expect(world.trace.at(-1)).toMatch(/^d4:error/);
    // R3's re-create failed after its new copy was deleted, so R4 stays on that copy (#9401).
    expect(atStart.find((s) => s.at === 4)?.refs).toEqual(new Set(['R4->R3-000007']));
    expect(world.violations).toEqual([]);
  });

  it('(F) an older segment reverses its replacement from the copy a newer segment re-created, and its reader converges', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [none, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, false]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
        { ...plain([true, false]), fail: true, noRollback: true, overKeptSegments: true },
        { kind: 'rollback' },
      ],
    };
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r3:ok/);
    expect(world.violations).toEqual([]);
    expect(world.recorded().get('R0')).not.toBe('R0-000001');
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(world.json(world.journalKey)).toBeUndefined();
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|skipped\/unrecoverable/);
  });

  for (const k of [1, 2, 3]) {
    it(`(F) a Ctrl-C at the rollback's update ${k} still converges on the re-run`, async () => {
      const sc: Scenario = {
        n: 2,
        deps: [[], [0]],
        kinds: ['deleteFirst', 'generic'],
        traits: [none, none],
        concurrency: 1,
        cmds: [
          plain([false, false]),
          { ...plain([true, false]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
          { ...plain([true, false]), fail: true, noRollback: true, overKeptSegments: true },
        ],
      };
      const warn = logger['warn'] as ReturnType<typeof vi.fn>;
      const world = await runWorld(sc, immediate);
      let n = 0;
      const sigint = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      world.aws.onUpdate = () => {
        if (++n === k) {
          world.aws.onUpdate = undefined;
          (
            process.listeners('SIGINT').filter((l) => !isInterruptWatchSigintListener(l)).at(-1) as () => void
          )();
        }
      };
      try {
        await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
      } finally {
        sigint.mockRestore();
        world.aws.onUpdate = undefined;
      }
      warn.mockClear();
      if (world.json(world.journalKey) !== undefined) {
        await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
        expect(world.trace.at(-1)).toMatch(/^r0:ok/);
      }
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|lost before/);
      expect(world.json(world.journalKey)).toBeUndefined();
      expect(world.recorded().get('R0')).toBe('R0-000006');
      expect(liveRefs(world, 'R1')).toEqual(['R0-000006']);
      expect(world.violations).toEqual([]);
    });
  }

  it('(F) after the automatic rollback popped the newer segment, cdkd rollback converges', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [none, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, false]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
        { ...plain([true, false]), fail: true },
      ],
    };
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    const world = await runWorld(sc, immediate);
    const kept = world.json<{ segments: Array<{ restoredMoves?: Record<string, Record<string, string>> }> }>(
      world.journalKey
    )!.segments[0]!;
    expect(kept.restoredMoves?.['R0']?.['R0-000003']).toBe(world.recorded().get('R0'));
    warn.mockClear();
    world.pairActive = true;
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:ok/);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|physical id changed/);
    expect(world.json(world.journalKey)).toBeUndefined();
    const r0 = world.recorded().get('R0')!;
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(r0);
    expect(liveRefs(world, 'R1')).toEqual([r0]);
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:error Nothing to roll back/);
  });

  it('(F) a kill before the newer segment\'s pop still converges on the re-run', async () => {
    const sc: Scenario = {
      n: 2,
      deps: [[], [0]],
      kinds: ['deleteFirst', 'generic'],
      traits: [none, none],
      concurrency: 1,
      cmds: [
        plain([false, false]),
        { ...plain([true, false]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
        { ...plain([true, false]), fail: true, noRollback: true, overKeptSegments: true },
      ],
    };
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    const world = await runWorld(sc, immediate);
    const pop = vi
      .spyOn(S3StateBackend.prototype, 'popRollbackJournalSegment')
      .mockRejectedValueOnce(new Error('killed before the pop landed'));
    try {
      await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    } finally {
      pop.mockRestore();
    }
    expect(world.trace.at(-1)).toMatch(/^r0:error/);
    expect(world.json<{ segments: unknown[] }>(world.journalKey)?.segments.length).toBe(2);
    warn.mockClear();
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:ok/);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|lost before/);
    expect(world.json(world.journalKey)).toBeUndefined();
    expect(world.recorded().get('R0')).toBe('R0-000006');
    expect(liveRefs(world, 'R1')).toEqual(['R0-000006']);
  });

  it("(F) an older segment's op reads its old copy put back with moved ids as done, and its reader converges", async () => {
    const sc: Scenario = {
      n: 4,
      deps: [[], [0], [0], [1]],
      kinds: ['deleteFirst', 'deleteFirst', 'generic', 'generic'],
      traits: [none, none, none, none],
      concurrency: 1,
      cmds: [
        plain([false, false, false, false]),
        { ...plain([true, true, false, false]), fail: true, refuse: { target: 0, copy: 'old', mode: 'sync' } },
        { ...plain([false, false, false, false]), fail: true, noRollback: true, overKeptSegments: true },
        { kind: 'rollback' },
      ],
    };
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r3:ok/);
    expect(world.violations).toEqual([]);
    expect(liveRefs(world, 'R3')).toEqual([world.recorded().get('R1')]);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|skipped\/unrecoverable/);
  });

  it('(G) a rollback whose reader can never revert ends, keeping what it uses and naming `cdkd deploy`', async () => {
    const sc: Scenario = {
      n: 5,
      deps: [[], [], [], [2], [3]],
      kinds: ['generic', 'generic', 'deleteFirst', 'deleteFirst', 'generic'],
      traits: [none, none, none, none, none],
      concurrency: 1,
      cmds: [
        plain([false, false, false, false, false]),
        { ...plain([false, false, true, true, false]), fail: true, noRollback: true },
        { kind: 'rollback', outage: true },
        { kind: 'rollback', heal: true },
        { ...plain([false, false, false, false, false]), fail: true, noRollback: true, overKeptSegments: true },
        { kind: 'rollback' },
      ],
    };
    const warn = logger['warn'] as ReturnType<typeof vi.fn>;
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r5:error Rollback completed with \d+ skipped\/unrecoverable/);
    const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toMatch(/not reverting R4: its previous configuration names a copy of R3 lost before this deploy.*cdkd deploy/);
    expect(warned).toMatch(/keeping created R3/);
    expect(warned).not.toMatch(/Not deleting created R3 yet/);
    expect(world.json(world.journalKey)).toBeUndefined();
    const r3 = world.recorded().get('R3');
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(r3);
    expect(liveRefs(world, 'R4')).toEqual([r3]);
  });

  it("(B) an older segment's failed replacement of a resource a newer segment re-created leaves it tracked", async () => {
    const sc: Scenario = {
      n: 1,
      deps: [[]],
      kinds: ['deleteFirst'],
      traits: [{ ...none, asyncDel: LONG }],
      concurrency: 1,
      cmds: [
        plain([false]),
        plain([true]),
        { ...plain([false]), noRollback: true, overKeptSegments: true },
        { kind: 'rollback', heal: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r3:ok/);
    expect(world.violations).toEqual([]);
    const recorded = world.recorded().get('R0')!;
    expect(world.aws.existing().map((l) => l.physicalId)).toEqual([recorded]);
  });
});
