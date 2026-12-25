/** What each next command does after a clean automatic rollback of a nested failure. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const printed = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const say = (message: unknown): void => void printed.push(String(message));
  const l = { debug: vi.fn(), info: say, warn: say, error: say, setLevel: vi.fn(), child: () => l };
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

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { buildDiffTree, diffTreeToJson } from '../../../src/cli/commands/diff-recursive.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { PARENT, World, type Fault, type Shape } from './_nested-failure-world.js';

const FAILURES = ['create', 'update refused', 'update applied', 'delete'] as const;
type Failure = (typeof FAILURES)[number];
const NEXT = ['previous', 'failed', 'third', 'rollback', 'rollback --revert-failed'] as const;
type Next = (typeof NEXT)[number];
const FAULTS: Record<Failure, Fault> = {
  create: 'refused',
  'update refused': 'refused',
  'update applied': 'applied',
  delete: 'delete',
};

let world: World;
beforeEach(() => {
  world = new World();
  cli.registry = world.registry;
  cli.setup = world.rollbackSetup();
  printed.length = 0;
});
afterEach(() => world.dispose());

const rollback = (flags: Record<string, unknown> = {}): Promise<void> =>
  rollbackCommand(PARENT, { statePrefix: 'cdkd', verbose: false, force: true, ...flags } as never);

type Setup = 'depth 1' | 'depth 2' | 'masked parameter';
const SETUPS: Setup[] = ['depth 1', 'depth 2', 'masked parameter'];

function shapes(failure: Failure, setup: Setup): Record<'previous' | 'failed' | 'third', Shape> {
  const base = { depth: setup === 'depth 2' ? 2 : 1, through: 'template' } as const;
  // The failed deploy moves the secret too: cdkd holds no value for an unchanged one.
  const secret = (value: string) => (setup === 'masked parameter' ? { secret: value } : {});
  const x = failure === 'create' ? {} : { x: 'one' };
  return {
    previous: { ...base, ...secret('first'), value: 'one', ...x },
    failed: { ...base, ...secret('second'), value: 'two', ...(failure !== 'delete' && { x: 'bad' }) },
    third: { ...base, ...secret('third'), value: 'three', ...x },
  };
}

async function run(command: () => Promise<unknown>): Promise<string> {
  const from = world.writes.length;
  const outcome = await command().then(
    () => 'ok',
    () => 'fails'
  );
  const values = [...world.aws].filter(([name]) => name !== '/s').map(([n, v]) => `${n}=${v}`);
  return [
    outcome,
    `wrote ${world.writes.slice(from).join(' ') || 'nothing'}`,
    `holds ${values.sort().join(' ')}`,
    `journals ${world.journals().join(' ') || 'none'}`,
  ].join('; ');
}

async function diffOf(shape: Shape): Promise<string> {
  const { parent, nested } = world.app(shape);
  const node = await buildDiffTree({
    stackName: PARENT,
    displayName: PARENT,
    region: 'us-east-1',
    template: parent,
    nestedTemplates: nested,
    recursive: true,
    stateBackend: world.backend,
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
  });
  return `diff ${diffTreeToJson(node).changes.map((c) => c.logicalId).join(' ') || 'nothing'}`;
}

/** Recorded by running this file on the version before the deploy read nested journals. */
const EXPECTED: Record<string, { fail: string } & Record<Next, string>> = {
  'create, depth 1': {
    fail:
      'fails; wrote /a=two /x=bad /a=one; holds /a=one; journals Parent Parent~Child | diff nothing',
    previous:
      'ok; wrote nothing; holds /a=one; journals none | ok; wrote nothing; holds /a=one; journals none',
    failed:
      'ok; wrote /a=two /x=bad; holds /a=two /x=bad; journals none | ok; wrote /a=one -/x; holds /a=one; journals none',
    third:
      'ok; wrote /a=three; holds /a=three; journals none | ok; wrote /a=one; holds /a=one; journals none',
    rollback:
      'ok; wrote nothing; holds /a=one; journals Parent~Child | ok; wrote nothing; holds /a=one; journals none',
    'rollback --revert-failed':
      'ok; wrote nothing; holds /a=one; journals Parent~Child | ok; wrote nothing; holds /a=one; journals none',
  },
  'create, depth 2': {
    fail:
      'fails; wrote /a=two /x=bad /a=one; holds /a=one; journals Parent Parent~Child Parent~Child~Grand | diff nothing',
    previous:
      'ok; wrote nothing; holds /a=one; journals none | ok; wrote nothing; holds /a=one; journals none',
    failed:
      'ok; wrote /a=two /x=bad; holds /a=two /x=bad; journals none | ok; wrote /a=one -/x; holds /a=one; journals none',
    third:
      'ok; wrote /a=three; holds /a=three; journals none | ok; wrote /a=one; holds /a=one; journals none',
    rollback:
      'ok; wrote nothing; holds /a=one; journals Parent~Child Parent~Child~Grand | ok; wrote nothing; holds /a=one; journals none',
    'rollback --revert-failed':
      'ok; wrote nothing; holds /a=one; journals Parent~Child Parent~Child~Grand | ok; wrote nothing; holds /a=one; journals none',
  },
  'create, masked parameter': {
    fail:
      'fails; wrote /s=second /a=two /x=bad /a=one /s=first; holds /a=one; journals Parent Parent~Child | diff nothing',
    previous:
      'ok; wrote nothing; holds /a=one; journals none | ok; wrote nothing; holds /a=one; journals none',
    failed:
      'ok; wrote /s=second /a=two /x=bad; holds /a=two /x=bad; journals none | ok; wrote /s=first /a=one -/x; holds /a=one; journals none',
    third:
      'ok; wrote /s=third /a=three; holds /a=three; journals none | ok; wrote /s=first /a=one; holds /a=one; journals none',
    rollback:
      'ok; wrote nothing; holds /a=one; journals Parent~Child | ok; wrote nothing; holds /a=one; journals none',
    'rollback --revert-failed':
      'ok; wrote nothing; holds /a=one; journals Parent~Child | ok; wrote nothing; holds /a=one; journals none',
  },
  'update refused, depth 1': {
    fail:
      'fails; wrote /a=two /x=bad /a=one; holds /a=one /x=one; journals Parent Parent~Child | diff nothing',
    previous:
      'ok; wrote nothing; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
    failed:
      'ok; wrote /a=two /x=bad; holds /a=two /x=bad; journals none | ok; wrote /a=one /x=one; holds /a=one /x=one; journals none',
    third:
      'ok; wrote /a=three; holds /a=three /x=one; journals none | ok; wrote /a=one; holds /a=one /x=one; journals none',
    rollback:
      'ok; wrote nothing; holds /a=one /x=one; journals Parent~Child | ok; wrote nothing; holds /a=one /x=one; journals none',
    'rollback --revert-failed':
      'ok; wrote nothing; holds /a=one /x=one; journals Parent~Child | ok; wrote nothing; holds /a=one /x=one; journals none',
  },
  'update refused, depth 2': {
    fail:
      'fails; wrote /a=two /x=bad /a=one; holds /a=one /x=one; journals Parent Parent~Child Parent~Child~Grand | diff nothing',
    previous:
      'ok; wrote nothing; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
    failed:
      'ok; wrote /a=two /x=bad; holds /a=two /x=bad; journals none | ok; wrote /a=one /x=one; holds /a=one /x=one; journals none',
    third:
      'ok; wrote /a=three; holds /a=three /x=one; journals none | ok; wrote /a=one; holds /a=one /x=one; journals none',
    rollback:
      'ok; wrote nothing; holds /a=one /x=one; journals Parent~Child Parent~Child~Grand | ok; wrote nothing; holds /a=one /x=one; journals none',
    'rollback --revert-failed':
      'ok; wrote nothing; holds /a=one /x=one; journals Parent~Child Parent~Child~Grand | ok; wrote nothing; holds /a=one /x=one; journals none',
  },
  'update refused, masked parameter': {
    fail:
      'fails; wrote /s=second /a=two /x=bad /a=one /s=first; holds /a=one /x=one; journals Parent Parent~Child | diff nothing',
    previous:
      'ok; wrote nothing; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
    failed:
      'ok; wrote /s=second /a=two /x=bad; holds /a=two /x=bad; journals none | ok; wrote /s=first /a=one /x=one; holds /a=one /x=one; journals none',
    third:
      'ok; wrote /s=third /a=three; holds /a=three /x=one; journals none | ok; wrote /s=first /a=one; holds /a=one /x=one; journals none',
    rollback:
      'ok; wrote nothing; holds /a=one /x=one; journals Parent~Child | ok; wrote nothing; holds /a=one /x=one; journals none',
    'rollback --revert-failed':
      'ok; wrote nothing; holds /a=one /x=one; journals Parent~Child | ok; wrote nothing; holds /a=one /x=one; journals none',
  },
  'update applied, depth 1': {
    fail:
      'fails; wrote /a=two /x=bad /x=one /a=one; holds /a=one /x=one; journals Parent | diff nothing',
    previous:
      'ok; wrote nothing; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
    failed:
      'ok; wrote /a=two /x=bad; holds /a=two /x=bad; journals none | ok; wrote /a=one /x=one; holds /a=one /x=one; journals none',
    third:
      'ok; wrote /a=three; holds /a=three /x=one; journals none | ok; wrote /a=one; holds /a=one /x=one; journals none',
    rollback:
      'ok; wrote nothing; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
    'rollback --revert-failed':
      'ok; wrote nothing; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
  },
  'update applied, depth 2': {
    fail:
      'fails; wrote /a=two /x=bad /x=one /a=one; holds /a=one /x=one; journals Parent Parent~Child | diff nothing',
    previous:
      'ok; wrote nothing; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
    failed:
      'ok; wrote /a=two /x=bad; holds /a=two /x=bad; journals none | ok; wrote /a=one /x=one; holds /a=one /x=one; journals none',
    third:
      'ok; wrote /a=three; holds /a=three /x=one; journals none | ok; wrote /a=one; holds /a=one /x=one; journals none',
    rollback:
      'ok; wrote nothing; holds /a=one /x=one; journals Parent~Child | ok; wrote nothing; holds /a=one /x=one; journals none',
    'rollback --revert-failed':
      'ok; wrote nothing; holds /a=one /x=one; journals Parent~Child | ok; wrote nothing; holds /a=one /x=one; journals none',
  },
  'update applied, masked parameter': {
    fail:
      'fails; wrote /s=second /a=two /x=bad /x=one /a=one /s=first; holds /a=one /x=one; journals Parent | diff nothing',
    previous:
      'ok; wrote nothing; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
    failed:
      'ok; wrote /s=second /a=two /x=bad; holds /a=two /x=bad; journals none | ok; wrote /s=first /a=one /x=one; holds /a=one /x=one; journals none',
    third:
      'ok; wrote /s=third /a=three; holds /a=three /x=one; journals none | ok; wrote /s=first /a=one; holds /a=one /x=one; journals none',
    rollback:
      'ok; wrote nothing; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
    'rollback --revert-failed':
      'ok; wrote nothing; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
  },
  'delete, depth 1': {
    fail:
      'ok; wrote /a=two -/x; holds /a=two /x=one; journals none | diff Child',
    previous:
      'ok; wrote /a=one; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
    failed:
      'ok; wrote -/x; holds /a=two; journals none | ok; wrote /a=one /x=one; holds /a=one /x=one; journals none',
    third:
      'ok; wrote /a=three; holds /a=three /x=one; journals none | ok; wrote /a=one; holds /a=one /x=one; journals none',
    rollback:
      'fails; wrote nothing; holds /a=two /x=one; journals none | ok; wrote /a=one; holds /a=one /x=one; journals none',
    'rollback --revert-failed':
      'fails; wrote nothing; holds /a=two /x=one; journals none | ok; wrote /a=one; holds /a=one /x=one; journals none',
  },
  'delete, depth 2': {
    fail:
      'ok; wrote /a=two -/x; holds /a=two /x=one; journals none | diff Child',
    previous:
      'ok; wrote /a=one; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
    failed:
      'ok; wrote -/x; holds /a=two; journals none | ok; wrote /a=one /x=one; holds /a=one /x=one; journals none',
    third:
      'ok; wrote /a=three; holds /a=three /x=one; journals none | ok; wrote /a=one; holds /a=one /x=one; journals none',
    rollback:
      'fails; wrote nothing; holds /a=two /x=one; journals none | ok; wrote /a=one; holds /a=one /x=one; journals none',
    'rollback --revert-failed':
      'fails; wrote nothing; holds /a=two /x=one; journals none | ok; wrote /a=one; holds /a=one /x=one; journals none',
  },
  'delete, masked parameter': {
    fail:
      'ok; wrote /s=second /a=two -/x; holds /a=two /x=one; journals none | diff S Child',
    previous:
      'ok; wrote /s=first /a=one; holds /a=one /x=one; journals none | ok; wrote nothing; holds /a=one /x=one; journals none',
    failed:
      'fails; wrote nothing; holds /a=two /x=one; journals Parent | ok; wrote /s=first /a=one; holds /a=one /x=one; journals none',
    third:
      'ok; wrote /s=third /a=three; holds /a=three /x=one; journals none | ok; wrote /s=first /a=one; holds /a=one /x=one; journals none',
    rollback:
      'fails; wrote nothing; holds /a=two /x=one; journals none | ok; wrote /s=first /a=one; holds /a=one /x=one; journals none',
    'rollback --revert-failed':
      'fails; wrote nothing; holds /a=two /x=one; journals none | ok; wrote /s=first /a=one; holds /a=one /x=one; journals none',
  },
};

const cases = FAILURES.flatMap((failure) =>
  SETUPS.flatMap((setup) => NEXT.map((next) => ({ failure, setup, next })))
);

it.each(cases)('$failure, $setup, then $next', async ({ failure, setup, next }) => {
  const shape = shapes(failure, setup);
  const step = (what: Next): Promise<string> =>
    run(() =>
      what === 'rollback' || what === 'rollback --revert-failed'
        ? rollback({ revertFailed: what !== 'rollback' })
        : world.deploy(shape[what])
    );
  await world.deploy(shape.previous);
  world.fault = FAULTS[failure];
  const failed = await run(() => world.deploy(shape.failed));
  world.fault = undefined;
  const expected = EXPECTED[`${failure}, ${setup}`]!;
  expect(`${failed} | ${await diffOf(shape.previous)}`).toBe(expected.fail);
  printed.length = 0;
  const first = await step(next);
  expect(`${first} | ${await step('previous')}`).toBe(expected[next]);
  expect(printed.join('\n')).not.toContain('left its update unfinished');
  expect(printed.join('\n')).not.toContain('hidden-');
});
