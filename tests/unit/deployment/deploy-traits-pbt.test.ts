/**
 * Property test of cdkd's create, automatic rollback, destroy-then-create /
 * create-then-delete replacement and destroy under AWS timing traits: the
 * invariants the TLA+ model `specs/tla/traits/CdkdTraits.tla` checks on one
 * producer / consumer pair, checked against the REAL code over random graphs
 * of up to 5 resources. A random command sequence runs real
 * `DeployEngine.deploy` processes (automatic rollback on) and real
 * `runDestroyForStack` (`cdkd destroy`) over the REAL `S3StateBackend`, on an
 * in-memory S3 (`../state/_journal-s3.ts`) and a fake AWS whose resources
 * reference their producers' physical ids (`Ref`) and carry the model's traits
 * (CdkdTraits.tla:83-106), each one's window drawn per resource:
 *
 * - prop: a consumer's create / update is refused while its producer's
 *   principal propagates (IAM's `cannot be assumed`), trait 1;
 * - asyncDel: a deleted resource stays DELETING, holding its name (a re-create
 *   is refused with SQS's `wait 60 seconds`) and its references, trait 2;
 * - pend: a producer is Pending after its create; a consumer is refused with
 *   Lambda's `currently in the following state: Pending`, trait 3;
 * - inuse: a producer's delete is refused (`DependencyViolation`) while a
 *   consumer references it: transient while that consumer is only DELETING,
 *   permanent while it is live, trait 4;
 * - refuse / refuseRead: a replacement's create refuses its template, before
 *   any call (`refuseCreate`) or after a read (`refuseCreateAfterReads`), trait
 *   5 / 6; armed for the new copy (the deploy arms) or the old copy (the
 *   rollback's reversal);
 * - conf: an `AWS::BedrockAgentCore::Evaluator` delete is refused with
 *   `ConflictException: Concurrent Modification of Evaluator` for its window
 *   after the command's first accepted sibling delete, through the REAL
 *   `AgentCoreEvaluatorProvider.delete` and its re-send (#7653), trait 7.
 *
 * The error shapes are AWS's, so cdkd's own classifiers decide each retry
 * (the first case below pins how they classify each shape).
 *
 * Time is the model's (CdkdTraits.tla:108-110): it advances only by the
 * retry sleeps cdkd takes (`withRetry`'s, the destroy loop's and the
 * superseded copy's in-use loop's, recorded, not slept) and by environment
 * ticks fast-check's scheduler interleaves with every AWS call. A SHORT window
 * (<= 12 s) clears within every retry budget, as the model's `Bound`; a LONG
 * one never does, so a budget runs out (a quarter of the runs allow one).
 *
 * Model invariant -> what is checked here, after every command:
 * - P1 (CdkdTraits.tla:300) and, beyond the model, NoUntracked: every
 *   resource live in AWS (pending / active) is named by state.json or by a
 *   rollback-journal segment, by its physical id.
 * - P2 (CdkdTraits.tla:303), on the outcome: a command whose only AWS
 *   refusals are SHORT-window traits ends as if they never fired -- a deploy
 *   with nothing failing succeeds; a deploy whose sibling fails is rolled back
 *   to exactly the copies recorded before it (nothing it made is live, every
 *   earlier record is live and recorded); a destroy succeeds and leaves
 *   nothing live.
 * - P3rb (CdkdTraits.tla:305): after a rolled-back deploy (under the Bound),
 *   no recorded resource references a producer that has no record and no
 *   live copy. Read by logical id, as the model's `st`.
 * - ReaderOnLiveCopy (CdkdTraits.tla, go-to-k/cdkd#7723): after a rolled-back
 *   deploy or a `cdkd rollback`, no reader is left on a deleted physical id of
 *   a producer the rollback recorded under a new one (`staleReaders`), unless
 *   AWS refused something for good in that command (the replay reports it and
 *   leaves that reader for the re-run) or an earlier command left it.
 * - KeptForFailedReader (go-to-k/cdkd#7724, beyond the model): after a
 *   `cdkd rollback` run whose reverts onto the re-adopted old copies were
 *   refused (`staleOld`), no reader references a deleted copy of a
 *   create-first producer: its re-adopt keeps the copy a reader whose revert
 *   failed still uses, for the re-run.
 * - P3destroy (CdkdTraits.tla:308): a destroy that reports success leaves
 *   nothing live.
 * - RefusedReplacementKeepsOld (CdkdTraits.tla:316): once a replacement's
 *   create refused its template, the resource still has a live copy, and it
 *   is the recorded one -- unless it had none live when the deploy started,
 *   or its create had already failed for an AWS reason after the delete (the
 *   accepted risk of destroy-then-create, CdkdTraits.tla:313-315).
 * - P4 (CdkdTraits.tla:319): every command ends within the per-run timeout.
 *
 * The diff double resolves each `Ref` against the record, as the real one
 * does: a reader recorded on another id than its producer's is updated.
 *
 * A `--no-rollback` deploy is followed by `cdkd rollback`, its first run
 * maybe under an outage (nothing it creates propagates), then maybe a re-run
 * once AWS accepts again (`heal`). The deploy may run over older segments a
 * failed automatic rollback kept (`overKeptSegments`, go-to-k/cdkd#7726),
 * which the rollback replays too. The re-run must converge
 * (go-to-k/cdkd#7723, #7725): it never sends AWS an id a rollback replaced by
 * a live copy (in an update, or in the failed-op replay's re-create of a
 * failed delete-first replacement's old copy), and leaves no reader on a
 * deleted copy, whichever command left it.
 *
 * Beyond the model (one pair, one path per run): up to 5 resources with
 * random edges, concurrent creates and deletes in a random order, several
 * commands per run (a replacement after a rolled-back create, a destroy after
 * a failed one), both replacement orders (create-first, and delete-first for
 * a `DELETE_FIRST_REPLACEMENT_TYPES` type), the rollback's reversal of a
 * delete-first replacement, and the consumers' in-place update onto the new
 * copy. The mutation probes this was checked against: `deleteWithRollbackRetry`
 * as one call (#7532), no `refuseCreateBeforeDelete` (#7619 / #7627), no
 * `refuseCreateAfterReadsBeforeDelete` (#7632), no evaluator re-send (#7653):
 * each fails this property.
 *
 * Failures print fast-check's `{ seed, path, endOnFailure: true }`. To replay
 * one, paste that object into the `fc.assert` parameters (there is no env knob
 * for `path`); the counterexample is already shrunk. CI runs the fixed SEED
 * below; set CDKD_PBT_SEED to explore another seed and CDKD_PBT_RUNS to raise
 * the run count.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { ConflictException } from '@aws-sdk/client-bedrock-agentcore-control';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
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
    // The evaluator provider reads its SDK client here; every other client is inert.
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

/**
 * Every `withRetry` wait is recorded on the fake AWS clock, not slept: the
 * classification and the budgets are the subject (as rollback-delete-retry-7532).
 */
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

/** `Ref` to a recorded resource's physical id; everything else as written. */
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

// What `cdkd rollback` builds for itself: `cli` in `_traits-hooks.ts`.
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
/** Per run; a command that never ends fails the property (P4) instead of the test. */
const RUN_TIMEOUT_MS = 10_000;
/** Room for fast-check to shrink a counterexample. */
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
    // The propagation window's other wordings: #8534's policy stage, #8803's role-less first refusal.
    expect(transient(awsSdkError('Not authorized to perform DescribeSecurityGroups', 'InvalidInputException'))).toBe(true);
    expect(
      transient(awsSdkError('Unable to validate provided Kinesis Data Stream.', 'InvalidRequestException'))
    ).toBe(true);
    expect(transient(awsSdkError('DependencyViolation: resource x has a dependent object', 'DependencyViolation'))).toBe(
      true
    );
    // Permanent: a missing producer, the injected sibling failure.
    expect(
      transient(awsSdkError('Invalid request: the referenced resource x was not found', 'InvalidRequestException'))
    ).toBe(false);
    expect(transient(awsSdkError('1 validation error detected: Value at injected failure', 'ValidationException'))).toBe(
      false
    );
    // No engine classifier matches the evaluator's refusal: only the provider retries it (#7653).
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
          // go-to-k/cdkd#7723: no reader left on a deleted copy of a producer
          // the rollback re-created under a new physical id.
          expect(world.staleReaders).toEqual([]);
        }),
        { seed: SEED, numRuns: NUM_RUNS, timeout: RUN_TIMEOUT_MS }
      );
      if (process.env['CDKD_PBT_REACH'] !== undefined) console.log('REACH', JSON.stringify([...reached]));
      // The floors, at the CI seed and run count (measured 16 / 10 / 18 / 34 /
      // 3). #7736's kept CREATE is reached only past 300 runs (3 in 2000 at
      // seed 1): its pinned cases below carry it.
      if (SEED === 7653 && NUM_RUNS >= 300) {
        for (const [shape, count] of reached) {
          // #7735's settled skip is no longer reached: the shapes that made it
          // now read the newer segment's copy (#7746); its case (C) is pinned.
          if (shape.includes('#7736') || shape.includes('#7735')) continue;
          expect(count, shape).toBeGreaterThan(0);
        }
      }
    },
    SHRINK_BUDGET_MS
  );

  // go-to-k/cdkd#7723, FOUND by this property (staleReaders) on main before
  // the fix, at every seed tried. A delete-first replacement (a
  // DELETE_FIRST_REPLACEMENT_TYPES type, or `--replace` after a name
  // collision) deletes the old copy and creates the new one; a later failure
  // rolls it back: the reversal deletes the new copy and re-creates the old
  // one, which AWS hands a NEW physical id wherever the id is AWS-generated
  // (an association id, `sg-`, `lt-`). Before the fix its readers were not
  // moved onto it: one the forward never reached kept the id the forward
  // deleted, and one the forward updated was reverted onto that deleted id
  // (AWS refused it). CdkdTraits.tla missed it: its `st` was per logical id;
  // it now carries the generation (`ReaderOnLiveCopy`, the `R-7723` configs).
  // Each case runs on both rollback drivers: the automatic one, and `cdkd
  // rollback` of a `--no-rollback` deploy's journal.
  const immediate = {
    schedule: <T>(p: Promise<T>) => p,
    waitFor: <T>(p: Promise<T>) => p,
  } as unknown as fc.Scheduler;
  const none: Traits = { prop: 0, pend: 0, asyncDel: 0, inuse: false, conf: 0 };
  /** R0 (delete-first) replaced, a new sibling failing; `deps` / `kinds` as given. */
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
  /** The live copy a reader's AWS configuration names for each producer. */
  const liveRefs = (world: World, logicalId: string): string[] => {
    const id = world.recorded().get(logicalId)!;
    return world.aws.live.get(id)!.refs;
  };
  const updatesIn = (world: World, from: number, logicalId: string): number =>
    world.aws.updates.slice(from).filter((u) => u === logicalId).length;

  for (const driver of ['auto', 'cli'] as const) {
    it(`${driver}: an unreached reader is re-pointed from the deleted id onto the re-created one (a)`, async () => {
      // The sibling fails before R1's update runs.
      const world = await runWorld(reversalCase(driver, 2, []), immediate);
      expect(world.violations).toEqual([]);
      expect(world.staleReaders).toEqual([]);
      expect(world.trace.find((t) => t.startsWith('d1:'))).toMatch(/^d1:error/);
      if (driver === 'cli') expect(world.trace.at(-1)).toMatch(/^r2:ok/);
      expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
      expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
    });

    it(`${driver}: an updated reader is reverted onto the re-created id, not the deleted one (b)`, async () => {
      // The sibling fails after R1's update onto the new copy.
      const world = await runWorld(reversalCase(driver, 1, [0]), immediate);
      expect(world.violations).toEqual([]);
      // Its revert never sent AWS the deleted id (which AWS refuses).
      expect(world.trace.join('\n')).not.toMatch(/missingProducer/);
      expect(world.staleReaders).toEqual([]);
      expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
      expect(world.state()!.resources['R1']!.properties['Refs']).toEqual([world.recorded().get('R0')]);
    });

    it(`${driver}: a re-point AWS refuses is reported, and the reader named as left`, async () => {
      // The re-created R0's principal never propagates: R1's update is refused.
      const sc = reversalCase(driver, 2, []);
      const warn = logger['warn'] as ReturnType<typeof vi.fn>;
      warn.mockClear();
      const world = newWorld(sc);
      world.aws.sched = immediate;
      await runCommands(world, { ...sc, cmds: sc.cmds.slice(0, 1) }, immediate);
      // From now on R0's copies never finish propagating.
      sc.traits[0] = { ...none, prop: LONG };
      await runCommands(world, { ...sc, cmds: sc.cmds.slice(1) }, immediate);
      const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toMatch(/R1 still reference the one it replaced/);
      if (driver === 'cli') expect(world.trace.at(-1)).toMatch(/^r1:error Rollback completed with 1 fa/);
      expect(world.trace.join('\n')).toMatch(/prop/);
    });

    it(`${driver}: a reader of a reader is left alone; only the direct reader moves`, async () => {
      // R2 reads R1, which reads R0: R1's physical id never changes.
      const sc = reversalCase(driver, 2, [], [[], [0], [1]], ['deleteFirst', 'generic', 'generic']);
      const world = newWorld(sc);
      world.aws.sched = immediate;
      // Run the first deploy, then count the updates of the failing one and its rollback.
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
    // R1 and R2 read R0 and the failed deploy reached neither: both are
    // re-pointed after R0's reversal, its last op. Ctrl-C lands after R1's.
    const sc = reversalCase('cli', 2, [], [[], [0], [0]], ['deleteFirst', 'generic', 'generic']);
    const world = newWorld(sc);
    world.aws.sched = immediate;
    await runCommands(world, { ...sc, cmds: sc.cmds.slice(0, 2) }, immediate);
    const sigint = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    world.aws.onUpdate = () => {
      world.aws.onUpdate = undefined;
      // `cdkd rollback`'s own SIGINT handler, the last one registered.
      (process.listeners('SIGINT').at(-1) as () => void)();
    };
    try {
      await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    } finally {
      sigint.mockRestore();
    }
    expect(world.trace.at(-1)).toMatch(/^r0:error .*interrupted/i);
    expect(world.json<{ segments: unknown[] }>(world.journalKey)?.segments.length).toBeGreaterThan(0);
    // The re-run finishes the move.
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
    expect(liveRefs(world, 'R2')).toEqual([world.recorded().get('R0')]);
  });

  it('cli: a re-run after a reader revert failed moves that reader onto the re-created id (b)', async () => {
    // The first `cdkd rollback` re-creates R0 under a new id, but R1's revert
    // is refused (R0's principal never propagates): R1 stays on the deleted
    // forward copy. The re-run reads R0 as done; it must still send R1 the
    // re-created id, never the one AWS deleted.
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

/**
 * Shapes the property surfaced, each minimised to its smallest command
 * sequence and pinned on its correct outcome. The generator reaches them
 * through `chainArb` (floors asserted at the CI seed above); #7736's kept
 * CREATE only past 300 runs, so these cases carry it. #7735's two-segment
 * skip exists only under `cdkd rollback` (the automatic rollback replays its
 * own segment alone), so it has no automatic-rollback case.
 */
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

  // (A) go-to-k/cdkd#7725, the failed-op replay's re-create of a failed
  // delete-first replacement's old copy. R0 and R1 are delete-first, R1 reads
  // R0; one deploy replaces both: R0's old copy is deleted and a new one made
  // (a completed op), R1's old copy is deleted and its new one's create is
  // refused (R1's name is held: a failed op flagged `oldDeletedBeforeCreate`).
  // Before the fix `cdkd rollback` re-created R1 before R0's reversal, sending
  // R0's deleted id as journaled, which AWS refused on every re-run. Now that
  // re-create runs after the completed ops (`failedOpsAfterCompleted`) and is
  // sent the id R0's reversal recorded (`withMovedDependencyValues`).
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
        // Time has passed: R1's name is free again.
        { kind: 'rollback', heal: true },
      ],
    };
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^r2:ok/);
    expect(liveRefs(world, 'R1')).toEqual([world.recorded().get('R0')]);
  });

  // (A, second half) Its re-created copy gets a new physical id. Before the
  // fix no reader moved onto it, and R1 was left on R0's deleted copy while
  // `cdkd rollback` reported success. The re-create now notes its move
  // (`noteRecreatedOldMove`) and the reader sweep re-points R1.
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

  // (A) on a re-run: the first `cdkd rollback` re-creates R0's old copy, but
  // R1's re-point is refused (the re-created copy's principal never
  // propagates). The re-run finds R0 already re-created: the move lives only
  // in memory, so it is rebuilt there (the handled op is kept on the kept
  // segment), and R1 is moved.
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

  // (A) on the automatic rollback: a name held past the deploy's create
  // budget (`asyncDel` below), freed within the rollback re-create's retries,
  // so the deploy fails after the delete and its own rollback re-creates the
  // old copy.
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
    // R1's record still names its deleted old copy until its re-create runs:
    // the sweep after R0's reversal leaves it (`heldReaders`), never updating
    // a copy AWS no longer holds.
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

  // (C) Found once the generator ran `--no-rollback` over kept segments
  // (go-to-k/cdkd#7726). R0 and R1 are delete-first, R1 reads R0. Deploy 1
  // replaces both and fails; its automatic rollback re-creates R1 but R0's
  // reversal is refused, so R1 stays on R0's forward copy and the segment is
  // kept. Deploy 2 (`--no-rollback`) replaces R1 again and fails. `cdkd
  // rollback` reverses R1 from the newer segment; the older segment's R1 op
  // then meets the copy that replay put back. #7735 found the sweep holding
  // R1 for a re-run that never comes (the op skipped as a later attempt's);
  // since #7746 the op reads that copy as its own (the replay moved an id to
  // it), so R1 moves with the reversal. The settled skip #7735 fixed is pinned
  // where no move explains the record (rollback-late-recreate-order-7725.test.ts).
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

  // go-to-k/cdkd#7724. R0's create-first replacement left its old copy A
  // live (its delete waits for the deploy to succeed); R1 was updated onto
  // the new copy B before a sibling failed. `cdkd rollback` re-adopts A, but
  // R1's revert onto A is refused (A re-propagates: `staleOld`). Before the
  // fix the re-adopt deleted B anyway, leaving R1 on a deleted copy. It now
  // leaves B and the record to the re-run, which reverts R1, then deletes B.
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
    // The re-run, once A has propagated: R1 back on A, B deleted.
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback', heal: true }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:ok/);
    expect(world.recorded().get('R0')).toBe('R0-000001');
    expect(liveRefs(world, 'R1')).toEqual(['R0-000001']);
    expect(world.aws.existing().map((l) => l.physicalId)).not.toContain(b);
  });

  // go-to-k/cdkd#7724, with a delete-first producer under the kept copy: R1
  // (create-first) reads R0 (delete-first), R2 reads R1. R2's revert onto
  // R1's old copy is refused, so R1's re-adopt keeps its new copy, which
  // still names R0's new copy; R0's reversal deletes that one and re-creates
  // R0. The kept copy stays recorded and live, so the sweep moves it onto
  // the re-created R0 rather than leaving it on a deleted id until the re-run.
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

  // go-to-k/cdkd#7747 on the automatic rollback (#7736's shape). A `cdkd
  // rollback` under an outage loses R3, so R4 stays on R3's deleted copy. A
  // later deploy creates R3 again, moves R4 onto it and fails. R4's old record
  // names the lost copy, so its revert is settled as unrecoverable and the
  // created R3 is kept for it, recorded, never deleted under R4.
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
    // Tried, refused for good, settled: never the #7736 keep that waits for a
    // re-run.
    expect(warned).toMatch(/not reverting R4: .*cdkd deploy/);
    expect(warned).not.toMatch(/Not deleting created R3 yet/);
    const r3 = world.recorded().get('R3');
    expect(r3).toBeDefined();
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(r3);
    expect(liveRefs(world, 'R4')).toEqual([r3]);
    expect(world.violations).toEqual([]);
    // A `cdkd rollback` of the segments still kept (an earlier no-rollback
    // deploy's) ends once, with nothing left to re-run.
    world.pairActive = true;
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:error Rollback completed with \d+ skipped\/unrecoverable/);
    expect(world.json(world.journalKey)).toBeUndefined();
    await runCommands(world, { ...sc, cmds: [{ kind: 'rollback' }] }, immediate);
    expect(world.trace.at(-1)).toMatch(/^r0:error Nothing to roll back/);
    expect(liveRefs(world, 'R4')).toEqual([world.recorded().get('R3')]);
  });

  // go-to-k/cdkd#7739. R0 and R1 are delete-first, R1 reads R0; R2
  // (create-first) reads R1 and R4 reads R2. The first `cdkd rollback`
  // re-creates R0 and R1 under new ids (R1 sent R0's new id) and keeps R2's
  // new copy for R4, whose revert is refused (`staleOld`). The re-run must
  // read R1 as already reversed, with the id its re-create was sent, and
  // rebuild its move: before the fix it read R1's record as a later
  // attempt's, rebuilt nothing, and R2 re-adopted onto R1's deleted copy.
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

  // go-to-k/cdkd#7724 on the automatic rollback: R0's old copy re-propagates
  // from before the failing deploy, so its rollback's revert of R1 onto it is
  // refused while R0 re-adopts it. The new copy R1 still uses is kept.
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

  // The property's P3rb excuse (`danglingRefs`): an outage run loses R3 and
  // leaves R4 re-adopted onto R3's deleted copy. A later deploy fails and its
  // rollback restores exactly that state, which P3rb does not count against
  // it (found at seed 9 before the generator grew `chainArb`).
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
    const world = await runWorld(sc, immediate);
    expect(world.trace.at(-1)).toMatch(/^d4:error/);
    // R4 references R3's deleted copy before and after deploy 4.
    expect(world.danglingRefs().size).toBeGreaterThan(0);
    expect(world.violations).toEqual([]);
  });

  // (F) go-to-k/cdkd#7746. Two segments replace R0 (delete-first) while R1
  // reads it: deploy 1's automatic rollback refuses R0's old copy and keeps its
  // segment (R0 on the new copy B), then a `--no-rollback` deploy 2 replaces B
  // by D and fails. `cdkd rollback` reverses the newer segment first: R0 is
  // re-created from B's record under a new id B', and R1 moves to it. Before
  // the fix the older segment's R0 op (A -> B) read B' as a later attempt's
  // record and skipped it, so R1's revert was sent R0's deleted original id A
  // on every re-run. B' holds exactly B's recorded properties: it is that op's
  // new copy re-created, and is reversed (plan/classify.ts `recreatedNewCopy`),
  // so R1 reverts onto the re-created A in the same run.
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
    // Never a settle in place of a reversal (#7747's arm must not hide a classify regression).
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|skipped\/unrecoverable/);
  });

  // (F) interrupted: Ctrl-C at `cdkd rollback`'s k-th update. The newer
  // segment may have popped with R0 on the copy B' it re-created; the moves
  // that tell the older segment B' is its own copy go onto the older segment
  // in the same write as the pop (`restoredMoves`), so the re-run still reads
  // B' as its new copy, reverses it, and R1 converges onto the re-created
  // original, exactly as an uninterrupted run (never settled as "lost").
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
          (process.listeners('SIGINT').at(-1) as () => void)();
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

  // (F) with the newer segment's rollback the AUTOMATIC one: deploy 2 fails
  // and its own rollback re-creates R0 from B's record as B', then pops its
  // segment, carrying the move B -> B' onto deploy 1's kept segment in the same
  // write (settle.ts settleJournalAfterCleanRollback). `cdkd rollback` of that
  // segment then reads B' as its own new copy and converges, never #7746's
  // loop (and a second run has nothing left).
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
    // Deploy 1's kept segment carries the move deploy 2's rollback made.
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

  // (F) killed after the newer segment's replay, before its pop (the pop's
  // write never lands). The re-run replays that segment again: R0's op finds
  // B' already put back (skip-already-done) and rebuilds B -> B' from the
  // record (reversedEarlier), so its pop then carries it onto the older
  // segment, which converges onto the re-created original.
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

  // (F, second shape) go-to-k/cdkd#7746. R1 (delete-first) reads R0 and R3
  // reads R1. Deploy 1 replaces both and fails; its automatic rollback
  // re-creates R1's old copy but R0's reversal is refused (segment kept).
  // Deploy 2 (`--no-rollback`) replaces R1 again and fails. The newer
  // segment's replay re-creates R1 as the old copy deploy 2 started from: the
  // older segment's R1 op finds a record that differs from its old one only by
  // R0's moved id. It reads as already restored once the replay's moves are
  // applied to both sides (plan/classify.ts `moved`), and the plan orders R3
  // after that step (plan/replay-order.ts), so R1's move is rebuilt and R3
  // reverts onto the live copy, never R1's deleted original.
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
    // Never a settle in place of a reversal (#7747's arm must not hide a classify regression).
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/not reverting|skipped\/unrecoverable/);
  });

  // (G) go-to-k/cdkd#7747. #7736's keep waited for a reader whose revert can
  // never succeed: its old record names a copy an earlier outage run lost (R3's
  // original), so every `cdkd rollback` re-run printed the same two failures
  // and kept the journal, promising a re-run would finish it. The revert of a
  // record that depends on a resource the segment CREATED is now settled as
  // unrecoverable (that resource had no record before the deploy): R4 stays on
  // the created R3, which is kept for it, the run says `cdkd deploy`
  // re-converges them, and the journal pops.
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
    // Nothing is left to re-run, and nothing was dropped or deleted under R4.
    expect(world.json(world.journalKey)).toBeUndefined();
    const r3 = world.recorded().get('R3');
    expect(world.aws.existing().map((l) => l.physicalId)).toContain(r3);
    expect(liveRefs(world, 'R4')).toEqual([r3]);
  });

  // (B) go-to-k/cdkd#7726. Two segments, each with the SAME failed delete-first replacement of
  // R0 (its name held past every budget): the automatic rollback of deploy 1
  // fails and keeps its segment, then a `--no-rollback` deploy 2 fails the
  // same way on top (CdkdJournal.tla DeployStart: the journal is advisory).
  // Once AWS frees the name, `cdkd rollback` replays the newest segment and
  // re-creates R0 under a new id. Before the fix the older segment's op fell
  // through to the `--revert-failed`-only force-revert, which recorded the
  // deleted id over the live copy (P1). It is now skipped as already
  // re-created (`classifyFailedOp`).
  it("(B) an older segment's failed replacement of a resource a newer segment re-created leaves it tracked", async () => {
    const sc: Scenario = {
      n: 1,
      deps: [[]],
      kinds: ['deleteFirst'],
      traits: [{ ...none, asyncDel: LONG }],
      concurrency: 1,
      cmds: [
        plain([false]),
        // Fails; its automatic rollback fails too (the name is still held).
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
