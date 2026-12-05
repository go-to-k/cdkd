/**
 * Property tests of the deploy engine's per-resource save chain and the
 * force-quit flush, driven through the real `DeployEngine.deploy`, checking
 * the invariants the TLA+ model `specs/tla/dag/CdkdDag.tla` checks on its
 * abstraction:
 * - NoLostLearnedResource (CdkdDag.tla:459): when the process exits (the
 *   force-quit flush is done, or the deploy settled), every resource whose
 *   create RETURNED in-process -- with its id, or failing with an id it
 *   carries -- and that nothing deleted is in the last saved `state.json` or
 *   in a rollback-journal segment, by its physical id.
 * - SaveMonotone (CdkdDag.tla:463): until the first delete, no successful save
 *   persists fewer records than an earlier one.
 * fast-check's scheduler releases each create, each post-create await (the
 * #7525 window), each `state.json` save and the force quit in a random order,
 * over random dependency graphs, failing creates and failing saves.
 *
 * The run goes past the DAG to the success path's end (the outputs, the
 * flush's takeOver and the final save), which the model covers only under
 * `SuccessTail`. That is where this test found #7700: a record a failed
 * per-resource save left out of `state.json` was lost when the final save
 * failed too, or when a force-quit landed after the takeOver (configs
 * `dag/S10` / `dag/S10-prefix`).
 *
 * Failures print fast-check's `{ seed, path, endOnFailure: true }`. To replay
 * one, paste that object into the failing `fc.assert`'s parameters; the
 * counterexample is already shrunk. CI runs the fixed SEED below; set
 * CDKD_PBT_SEED to explore another seed and CDKD_PBT_RUNS to raise the run
 * count.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import fc from 'fast-check';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { buildEngine, lid, scenarioArb, snapshot, TYPE, STACK, type Observed } from './_save-chain-harness.js';
import { ctl } from './_save-chain-hooks.js';

import type { ResourceChange, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

/** The run's scheduler, and the nodes whose post-create await it holds open (`_save-chain-hooks.ts`). */
vi.mock('../../../src/deployment/deploy-engine/noecho.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/deploy-engine/noecho.js')>();
  const { ctl } = await import('./_save-chain-hooks.js');
  return {
    ...actual,
    establishNoEchoEchoFidelity: (...args: Parameters<typeof actual.establishNoEchoEchoFidelity>) => {
      const logicalId = args[2] as string;
      if (ctl.s === undefined || !ctl.windows.has(logicalId)) {
        return actual.establishNoEchoEchoFidelity(...args);
      }
      return ctl.s.schedule(Promise.resolve(), `window ${logicalId}`).then(() => undefined);
    },
  };
});

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  return value;
}
const SEED = intEnv('CDKD_PBT_SEED', 7700);
const NUM_RUNS = intEnv('CDKD_PBT_RUNS', 500);
const RUN_TIMEOUT_MS = 3000;
const SHRINK_BUDGET_MS = 120_000;

describe('deploy engine save chain and force-quit flush properties (specs/tla/dag/CdkdDag.tla)', () => {
  beforeEach(() => {
    void startForceQuitFlushes().done;
    ctl.s = undefined;
    ctl.windows = new Set();
  });

  it('no resource a create returned is lost at exit, and saves never regress', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, fc.scheduler(), async (sc, s) => {
        void startForceQuitFlushes().done;
        ctl.s = s;
        ctl.windows = new Set(sc.window.flatMap((w, i) => (w ? [lid(i)] : [])));
        const o: Observed = {
          returned: new Set(),
          deleted: new Set(),
          saves: [],
          segments: [],
          hardSaveFailures: 0,
          saveCalls: 0,
        };
        const template: CloudFormationTemplate = {
          Resources: Object.fromEntries(
            Array.from({ length: sc.n }, (_, i) => [lid(i), { Type: TYPE, Properties: {} }])
          ),
        };

        let atExit: ReturnType<typeof snapshot> | undefined;
        let flushDone: Promise<void> | undefined;
        if (sc.forceQuit) {
          // The second Ctrl+C lands between any two releases; the CLI exits
          // once every flush is done, so that is when the invariant is read.
          void s.schedule(Promise.resolve(), 'force-quit').then(() => {
            flushDone = startForceQuitFlushes().done.then(() => {
              atExit = snapshot(o);
            });
          });
        }
        let deployError: unknown;
        const deploying = buildEngine(sc, s, o)
          .deploy(STACK, template)
          .then(
            () => true,
            (error: unknown) => {
              deployError = error;
              return false;
            }
          );
        await s.waitFor(deploying.then(async () => flushDone));
        atExit ??= snapshot(o);

        const lost = [...atExit.returned].filter(
          (p) => !atExit!.deleted.has(p) && !atExit!.persisted.has(p) && !atExit!.journal.has(p)
        );
        expect(lost, 'NoLostLearnedResource: created, never deleted, in neither state.json nor the journal').toEqual([]);

        // A save whose answer was lost is no failure, unless it is the LAST
        // save call: the final save (whose error the deploy reports) or the
        // re-save's own retry (the deploy then journals and fails although
        // state landed, conservatively). Otherwise, with every create made and
        // no save refused by S3 itself, the deploy succeeds.
        const finalAnswerLost = sc.lostAck !== null && sc.lostAck === o.saveCalls - 1;
        if (
          !sc.forceQuit &&
          sc.create.every((c) => c === 'ok') &&
          o.hardSaveFailures === 0 &&
          !finalAnswerLost
        ) {
          expect(
            await deploying,
            `a deploy with no failure succeeds; it threw: ${deployError instanceof Error ? deployError.message : String(deployError)}`
          ).toBe(true);
        }

        const forward = o.saves.filter((x) => !x.afterDelete);
        for (let k = 1; k < forward.length; k++) {
          const dropped = [...forward[k - 1]!.ids].filter((p) => !forward[k]!.ids.has(p));
          expect(dropped, `SaveMonotone: save ${k} dropped records an earlier save persisted`).toEqual([]);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS, timeout: RUN_TIMEOUT_MS }
    );
  }, SHRINK_BUDGET_MS);
});
