/**
 * Trace validation of specs/tla/journal/CdkdJournal.tla: real deploy,
 * `cdkd rollback` and `cdkd destroy` processes on the journal crash-
 * consistency harness (`_journal-harness.ts`), with kill -9 at random steps,
 * record each observable effect in the model's vocabulary (`JournalEvent`).
 * With `CDKD_TLA_TRACE_DIR` set, the traces are written to `<dir>/journal/`
 * (TraceData.tla, plus one ndjson file per run); `specs/tla/run.sh trace
 * <dir>` then has TLC check that each is a behavior of CdkdJournal
 * (CdkdJournalTrace.tla). Deterministic: fixed seeds, a fixed run count.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { runWorld, type Cmd, type JournalEvent } from './_journal-harness.js';
import { writeJournalTraces } from './_journal-trace-data.js';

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
    // `cdkd rollback` builds a stack-region client set and installs it.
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
  // A class: the rollback's guard read asks `instanceof` of it.
  CloudControlProvider: class {
    static isSupportedResourceType = vi.fn(() => true);
  },
}));

// The running command's fake AWS provider (`cdkd rollback` builds its own
// registry) and its state setup: `_journal-hooks.ts`, set by the harness.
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


const RES = ['A', 'B'];
const SEEDS = [7704, 7710, 7524];
const RUNS_PER_SEED = 40;

const crashArb = fc.oneof({ weight: 1, arbitrary: fc.constant(0) }, { weight: 3, arbitrary: fc.integer({ min: 1, max: 14 }) });
/** The property test's commands over A and B (its `partial` create is not in the model: no post-create failure). */
const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('deploy' as const),
      change: fc.array(fc.boolean(), { minLength: 2, maxLength: 2 }),
      failOn: fc.integer({ min: -1, max: 1 }),
      failMode: fc.constantFrom<'early' | 'plain'>('early', 'plain'),
      crashAt: crashArb,
      deleteFails: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('rollback' as const), crashAt: crashArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('destroy' as const), crashAt: crashArb }) }
);

describe('journal trace validation runs (specs/tla/journal/CdkdJournalTrace.tla)', () => {
  it('records each run in the model vocabulary', async () => {
    const traces: JournalEvent[][] = [];
    for (const seed of SEEDS) {
      for (const cmds of fc.sample(fc.array(cmdArb, { minLength: 1, maxLength: 6 }), { seed, numRuns: RUNS_PER_SEED })) {
        const world = await runWorld(cmds, false, RES, true);
        expect(world.violations).toEqual([]);
        traces.push(world.events!);
      }
    }
    // A failed deploy's journal, then a deploy that succeeds killed at each
    // step of its tail (its ledger forget comes before its journal delete),
    // then a rollback: the settle the kill cuts short keeps the journal.
    for (let j = 1; j <= 16; j++) {
      const world = await runWorld(
        [
          { kind: 'deploy', change: [true, true], failOn: 1, failMode: 'plain', crashAt: 0, deleteFails: false },
          { kind: 'deploy', change: [true, true], failOn: -1, crashAt: j, deleteFails: false },
          { kind: 'rollback', crashAt: 0 },
        ],
        false,
        RES,
        true
      );
      expect(world.violations).toEqual([]);
      traces.push(world.events!);
    }
    // A destroy killed at each step (between a delete and its save, inside
    // deleteState), then a rollback that may re-send a delete the record still
    // names, or a deploy (#9215).
    for (const next of [{ kind: 'rollback' as const, crashAt: 0 }, { kind: 'deploy' as const, change: [true, true], failOn: -1, crashAt: 0, deleteFails: false }]) {
      for (let k = 1; k <= 12; k++) {
        const world = await runWorld(
          [
            { kind: 'deploy', change: [true, true], failOn: 0, failMode: 'plain', crashAt: 0, deleteFails: false },
            { kind: 'deploy', change: [true, true], failOn: 1, failMode: 'plain', crashAt: 0, deleteFails: false },
            { kind: 'destroy', crashAt: k },
            next,
          ],
          false,
          RES,
          true
        );
        expect(world.violations).toEqual([]);
        traces.push(world.events!);
      }
    }
    writeJournalTraces('journal', traces);
    // The runs reach what the trace spec must explain (a floor, so a harness
    // change that stops reaching one fails here, not by leaving TLC easy traces).
    const all = traces.flat();
    for (const k of ['start', 'state', 'journal', 'ledger', 'aws', 'kill', 'end', 'delfail'] as const) {
      expect(all.some((e) => e.k === k), k).toBe(true);
    }
  }, 120_000);
});
