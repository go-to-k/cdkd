import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { cmdArb, runWorld } from './_journal-harness.js';

const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const inert = await (
    await import('../deployment/_inert-cloudformation-client.js')
  ).withInertCloudFormationClient(importOriginal);
  return {
    ...inert,
    AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn(() => 0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn(() => ({})),
    evaluateConditions: vi.fn(() => Promise.resolve({})),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', async () => {
  const { journalHooks } = await import('./_journal-hooks.js');
  return {
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: journalHooks.provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
  };
});
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn(() => Promise.resolve()) }),
}));

vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  const { journalHooks } = await import('./_journal-hooks.js');
  return { ...actual, setupStateBackend: () => Promise.resolve(journalHooks.setupNext) };
});

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  return value;
}
const SEED = intEnv('CDKD_PBT_SEED', 7524);
const NUM_RUNS = intEnv('CDKD_PBT_RUNS', 500);
const RUN_TIMEOUT_MS = 5_000;
const SHRINK_BUDGET_MS = 240_000;

describe('journal crash consistency (specs/tla/journal/CdkdJournal.tla)', () => {
  it(
    'kill -9 between any two steps keeps NoUntrackedOrphan, NoStaleReplay, PopOnce, NoStaleJournal and DeployConverges',
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.array(cmdArb, { minLength: 1, maxLength: 7 }), fc.boolean(), async (cmds, base) => {
          const world = await runWorld(cmds, base);
          expect(world.s3.unexpected).toEqual([]);
          expect(world.violations).toEqual([]);
        }),
        { seed: SEED, numRuns: NUM_RUNS, timeout: RUN_TIMEOUT_MS }
      );
    },
    SHRINK_BUDGET_MS
  );

  it('a rolled-back first deploy keeps the ledger that alone names a later killed create (#7704)', async () => {
    const world = await runWorld(
      [
        { kind: 'deploy', change: [false, false, false], failOn: 1, crashAt: 0, deleteFails: false },
        // `crashAt` counts steps: 1 kills the deploy right after the create, before any save.
        { kind: 'deploy', change: [false, false, false], failOn: -1, crashAt: 1, deleteFails: false },
        { kind: 'rollback', crashAt: 0 },
      ],
      false
    );
    expect(world.s3.unexpected).toEqual([]);
    expect(world.violations).toEqual([]);
  });

  it('a create re-made after a killed rollback stays named (every kill point)', async () => {
    for (const failMode of ['early', 'plain', 'partial'] as const)
    for (let k = 1; k <= 12; k++) {
      for (let j = 1; j <= 8; j++) {
        const world = await runWorld(
          [
            { kind: 'deploy', change: [true, true, false], failOn: 1, failMode, crashAt: 0, deleteFails: false },
            { kind: 'rollback', crashAt: k },
            { kind: 'deploy', change: [true, true, false], failOn: -1, crashAt: j, deleteFails: false },
            { kind: 'rollback', crashAt: 0 },
          ],
          false
        );
        const at = `failMode ${failMode}, rollback killed at ${k}, deploy at ${j}`;
        expect(world.s3.unexpected, at).toEqual([]);
        expect(world.violations, at).toEqual([]);
      }
    }
  }, 120_000);

  it('a destroy after a killed deploy leaks nothing (every kill point, #7710)', async () => {
    for (const base of [false, true]) {
      for (let j = 1; j <= 10; j++) {
        const world = await runWorld(
          [
            { kind: 'deploy', change: [true, true, true], failOn: -1, crashAt: j, deleteFails: false },
            { kind: 'destroy', crashAt: 0 },
          ],
          base
        );
        const at = `base ${base}, deploy killed at ${j}`;
        expect(world.s3.unexpected, at).toEqual([]);
        expect(world.violations, at).toEqual([]);
        // With no record, destroy skips the stack and the ledger keeps naming the resources, so
        // AWS is not empty.
        if (!world.trace.includes('d1:no record')) {
          expect([...world.aws.keys()], `${at}\n${world.trace.join('\n')}`).toEqual([]);
        }
      }
    }
  }, 60_000);

  it('a destroy killed inside deleteState leaves no journal without its record (every kill point, #9215)', async () => {
    let killedAfterRecordDelete = 0;
    for (let j = 1; j <= 8; j++) {
      for (let k = 1; k <= 14; k++) {
        const world = await runWorld(
          [
            { kind: 'deploy', change: [true, true, true], failOn: 0, failMode: 'plain', crashAt: 0, deleteFails: false },
            { kind: 'deploy', change: [true, true, true], failOn: 1, failMode: 'plain', crashAt: j, deleteFails: false },
            { kind: 'destroy', crashAt: k },
          ],
          false
        );
        const at = `deploy killed at ${j}, destroy at ${k}\n${world.trace.join('\n')}`;
        expect(world.s3.unexpected, at).toEqual([]);
        expect(world.violations, at).toEqual([]);
        if (world.state() === undefined) expect(world.segments(), at).toEqual([]);
        if (world.state() === undefined && world.trace.includes('d2:KILL')) killedAfterRecordDelete++;
        const after = await runWorld(
          [
            { kind: 'deploy', change: [true, true, true], failOn: 0, failMode: 'plain', crashAt: 0, deleteFails: false },
            { kind: 'deploy', change: [true, true, true], failOn: 1, failMode: 'plain', crashAt: j, deleteFails: false },
            { kind: 'destroy', crashAt: k },
            { kind: 'deploy', change: [true, true, true], failOn: -1, crashAt: 0, deleteFails: false },
          ],
          false
        );
        expect(after.violations, `${at}\nthen a deploy`).toEqual([]);
      }
    }
    // Floor: some kill lands after the record's delete, the window this case exists for.
    expect(killedAfterRecordDelete).toBeGreaterThan(0);
  }, 120_000);

  it('a destroy killed before an incremental save, then a rollback that re-sends its delete, keeps every invariant (every kill point)', async () => {
    for (const failOn of [0, 1]) {
      for (let k = 1; k <= 14; k++) {
        const world = await runWorld(
          [
            { kind: 'deploy', change: [true, true, true], failOn, failMode: 'plain', crashAt: 0, deleteFails: false },
            { kind: 'destroy', crashAt: k },
            { kind: 'rollback', crashAt: 0 },
          ],
          false
        );
        const at = `failOn ${failOn}, destroy killed at ${k}\n${world.trace.join('\n')}`;
        expect(world.s3.unexpected, at).toEqual([]);
        expect(world.violations, at).toEqual([]);
      }
    }
  }, 60_000);

  it('a deploy after a killed destroy re-creates what the destroy deleted (every kill point, #9194)', async () => {
    let recreated = 0;
    for (let k = 1; k <= 12; k++) {
      const world = await runWorld(
        [
          { kind: 'deploy', change: [true, true, true], failOn: -1, crashAt: 0, deleteFails: false },
          { kind: 'destroy', crashAt: k },
          { kind: 'deploy', change: [false, false, false], failOn: -1, crashAt: 0, deleteFails: false },
        ],
        false
      );
      const at = `destroy killed at ${k}\n${world.trace.join('\n')}`;
      expect(world.s3.unexpected, at).toEqual([]);
      expect(world.violations, at).toEqual([]);
      const record = world.state();
      expect(record, at).toBeDefined();
      for (const r of ['A', 'B', 'C']) {
        const pid = (record!.resources[r] as { physicalId?: string } | undefined)?.physicalId;
        expect(pid !== undefined && world.aws.has(pid), `${r} recorded live: ${at}`).toBe(true);
      }
      const last = world.trace.findLastIndex((step) => step.startsWith('d2:start'));
      if (world.trace.slice(last).some((step) => step.startsWith('d2:create '))) recreated++;
    }
    // Floor: kills after each of the three deletes and their saves re-create something.
    expect(recreated).toBeGreaterThanOrEqual(3);
  }, 60_000);

  it('a deploy killed after its first save, after a killed destroy, still leaves the next one converged (#9194)', async () => {
    for (let k = 1; k <= 12; k++) {
      for (let j = 1; j <= 6; j++) {
        const world = await runWorld(
          [
            { kind: 'deploy', change: [true, true, true], failOn: -1, crashAt: 0, deleteFails: false },
            { kind: 'destroy', crashAt: k },
            { kind: 'deploy', change: [false, false, false], failOn: -1, crashAt: j, deleteFails: false },
            { kind: 'deploy', change: [false, false, false], failOn: -1, crashAt: 0, deleteFails: false },
          ],
          false
        );
        const at = `destroy killed at ${k}, deploy at ${j}\n${world.trace.join('\n')}`;
        expect(world.s3.unexpected, at).toEqual([]);
        expect(world.violations, at).toEqual([]);
        for (const r of ['A', 'B', 'C']) {
          const pid = (world.state()?.resources[r] as { physicalId?: string } | undefined)?.physicalId;
          expect(pid !== undefined && world.aws.has(pid), `${r} recorded live: ${at}`).toBe(true);
        }
      }
    }
  }, 120_000);
});
