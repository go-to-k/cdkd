/**
 * Property twin of `specs/tla/unfinished-child/CdkdUnfinishedChild.tla` (`SuccessIsDeployed`): over
 * any order of deploys that fail in a nested stack, automatic rollbacks and `cdkd rollback`, a
 * deploy that succeeds leaves its template's values in AWS and no journal, at each nested depth.
 */
import fc from 'fast-check';
import { expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => l };
  return { getLogger: () => l };
});
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-clients.js')>()),
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(
          Object.assign(new Error('not authorized'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        ),
    },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
const cli = vi.hoisted(() => ({ registry: undefined as unknown, setup: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => cli.registry),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/cli/commands/state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/commands/state.js')>()),
  setupStateBackend: async () => cli.setup,
}));

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { unfinishedNestedChildrenInBackend } from '../../../src/deployment/unfinished-nested-children.js';
import { PARENT, REGION, World } from './_nested-failure-world.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 9311);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 150);

const value = fc.constantFrom('one', 'two');
const step = fc.oneof(
  { weight: 3, arbitrary: fc.record({ do: fc.constant('deploy' as const), value, withX: fc.boolean() }) },
  {
    weight: 3,
    arbitrary: fc.record({
      do: fc.constant('fail' as const),
      value,
      fault: fc.constantFrom('refused' as const, 'applied' as const),
      noRollback: fc.boolean(),
    }),
  },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('rollback' as const), revertFailed: fc.boolean() }) }
);

it('a successful deploy leaves its values in AWS, whatever failed before it', async () => {
  const seen = { editedBetween: 0, revertedItself: 0, failedThenDeployed: 0, reverted: 0, refused: 0 };
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(1 as const, 2 as const),
      fc.constantFrom('parameter' as const, 'template' as const),
      fc.array(step, { minLength: 2, maxLength: 4 }),
      value,
      async (depth, through, steps, last) => {
        const world = new World();
        cli.registry = world.registry;
        cli.setup = world.rollbackSetup();
        try {
          let failed = false;
          // Failed deploys since the last success; undefined once a rollback ran.
          let failures: number | undefined = 0;
          const succeed = async (target: string, withX: boolean): Promise<void> => {
            await world.deploy({ depth, through, value: target, ...(withX && { x: target }) });
            expect(Object.fromEntries(world.aws)).toEqual({
              '/a': target,
              ...(withX && { '/x': target }),
            });
            expect(world.journals()).toEqual([]);
            if (failed) seen.failedThenDeployed++;
            failed = false;
            failures = 0;
          };
          await succeed('one', true);
          for (const s of steps) {
            if (s.do === 'deploy') await succeed(s.value, s.withX);
            else if (s.do === 'fail') {
              world.fault = s.fault;
              await expect(
                world.deploy({ depth, through, value: s.value, x: 'bad' }, { noRollback: s.noRollback })
              ).rejects.toThrow();
              world.fault = undefined;
              if (!s.noRollback && !failed) {
                const { state } = (await world.backend.getState(PARENT, REGION))!;
                const { parent } = world.templates({ depth, through, value: s.value, x: 'bad' });
                const unfinished = await unfinishedNestedChildrenInBackend({
                  state,
                  template: parent,
                  stackName: PARENT,
                  region: REGION,
                  loadJournal: (name, region) => world.backend.loadRollbackJournal(name, region),
                  loadState: async (name, region) => (await world.backend.getState(name, region))?.state,
                });
                expect([...unfinished], 'the automatic rollback reverted it').toEqual([]);
                seen.revertedItself++;
              }
              failed = true;
              if (failures !== undefined) failures++;
            } else {
              if (s.revertFailed && failures === 1) {
                // A run that reverts `/x`, then fails on `/a`; `/x` is changed by hand.
                const from = world.writes.length;
                world.refuse = '/a';
                await rollbackCommand(PARENT, {
                  statePrefix: 'cdkd',
                  verbose: false,
                  force: true,
                  revertFailed: true,
                } as never).catch(() => undefined);
                world.refuse = undefined;
                if (world.writes.slice(from).some((w) => w.startsWith('/x='))) {
                  world.edited = world.aws.get('/x');
                  world.aws.set('/x', 'mine');
                  seen.editedBetween++;
                }
              }
              failures = undefined;
              const edited = world.aws.get('/x') === 'mine';
              const ran = await rollbackCommand(PARENT, {
                statePrefix: 'cdkd',
                verbose: false,
                force: true,
                revertFailed: s.revertFailed,
              } as never).then(
                () => true,
                () => false
              );
              if (edited) {
                expect(world.aws.get('/x'), 'a later change is kept').toBe('mine');
                world.aws.set('/x', world.edited!);
              }
              if (failed) seen[ran ? 'reverted' : 'refused']++;
            }
          }
          await succeed(last, true);
        } finally {
          world.dispose();
        }
      }
    ),
    {
      seed: SEED,
      numRuns: NUM_RUNS,
      // The shortest order in which a plain rollback forgets the child; random orders rarely hit it.
      examples: [
        [
          1,
          'parameter',
          [
            { do: 'fail', value: 'one', fault: 'applied', noRollback: true },
            { do: 'rollback', revertFailed: false },
          ],
          'one',
        ],
      ],
    }
  );
  expect(seen.failedThenDeployed).toBeGreaterThan(30);
  expect(seen.editedBetween).toBeGreaterThan(5);
  expect(seen.revertedItself).toBeGreaterThan(20);
  expect(seen.reverted).toBeGreaterThan(2);
  expect(seen.refused).toBeGreaterThan(10);
}, 60_000);
