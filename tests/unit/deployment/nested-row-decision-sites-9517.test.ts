/**
 * A nested stack's row can read the same while its child holds work. Every command that decides on
 * the row runs, shows or reverts the child for each way that happens, and leaves an unchanged
 * child alone.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
const registry = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => registry.current),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

import { markNestedRowsForNextDeploy } from '../../../src/cli/commands/nested-child-record-mark.js';
import { runRollbackReplay } from '../../../src/cli/commands/rollback/replay.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { getLogger } from '../../../src/utils/logger.js';
import { aws, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { REGION, warnings, World } from './_held-reference-world.js';
import { DRIVERS, type Driver } from './_nested-row-decision-sites.js';

const store = new Map<string, string>();
let tags: Record<string, string> = {};
beforeEach(() => {
  resetDoubles();
  store.clear();
  store.set('/feed', 'one');
  tags = {};
  const ssm = aws.ssm;
  aws.ssm = async (command: { input?: { Name?: string } }) => {
    const value = store.get(command.input?.Name ?? '');
    if (value === undefined) throw Object.assign(new Error(''), { name: 'ParameterNotFound' });
    return { Parameter: { Value: value, Type: 'String', Version: 1 } };
  };
  return () => {
    aws.ssm = ssm;
  };
});

const topic = (DisplayName: unknown, extra: Bag = {}): Bag => ({
  Type: 'AWS::SNS::Topic',
  Properties: { DisplayName },
  ...extra,
});
const run = (runId: string, more: Bag = {}): Bag => ({
  stackTags: tags,
  eventRecorder: { runId, record: () => undefined, flush: async () => undefined },
  ...more,
});
let runs = 0;
const deploy = (w: World, template: Bag, more: Bag = {}) => w.deploy(template, run(`run-${++runs}`, more));
const diff = (w: World, template: Bag, recursive = true) =>
  w.diff(template, { stackTags: tags, recursive });

type Build = (child: Bag, passed?: Bag) => Bag;
const DEPTHS: Record<string, { stack: string; rows: string[]; build: (w: World) => Build }> = {
  child: {
    stack: 'R~C',
    rows: ['R/C'],
    build: (w) => (child, passed) => ({ Resources: { C: w.nested(child, passed) } }),
  },
  grandchild: {
    stack: 'R~C~D',
    rows: ['R/C', 'R~C/D'],
    build: (w) => (child, passed) => ({
      Resources: { C: w.nested({ Resources: { D: w.nested(child, passed) } }) },
    }),
  },
};

interface Input {
  child: Bag;
  passed?: Bag;
  /** Gives the child work its row does not show; `undefined` for an input with none. */
  move?: (w: World, stack: string, build: Build) => Promise<void>;
  /** What the deploy after `move` sends below the row. */
  sent: string[];
  /** CloudFormation reads the input again on every update, so every deploy runs the child. */
  everyDeploy?: true;
  /** `cdkd rollback` leaves an earlier failed deploy below the row to `--revert-failed`. */
  revertFailed?: true;
}

const SSM_TYPED = { Type: 'AWS::SSM::Parameter::Value<String>' };
const plain = { Resources: { T: topic('fixed') } };
const INPUTS: Record<string, Input> = {
  'a value its own template reads from outside moved': {
    child: { Resources: { T: topic('{{resolve:ssm:/feed}}') } },
    move: async () => void store.set('/feed', 'two'),
    sent: ['update T'],
  },
  'a value its row passes by SSM parameter key moved': {
    child: { Parameters: { P: SSM_TYPED }, Resources: { T: topic({ Ref: 'P' }) } },
    passed: { P: '/feed' },
    move: async () => void store.set('/feed', 'two'),
    sent: ['update T'],
    everyDeploy: true,
  },
  'the stack tags changed': {
    child: plain,
    move: async () => void (tags = { team: 'b' }),
    sent: ['update T'],
  },
  'another command changed its own record': {
    child: plain,
    move: async (w, stack) => {
      delete w.states.get(stack)!.resources['T'];
      const marked = await markNestedRowsForNextDeploy(stack, REGION, {
        stateBackend: w.backend as never,
        lockManager: { acquireLock: async () => true, releaseLock: async () => undefined } as never,
        owner: 'me',
        operation: 'test',
      });
      expect(marked).toEqual({});
    },
    sent: ['create T'],
  },
  'an earlier deploy left its update unfinished': {
    child: { Resources: { T: topic('fixed'), X: topic('x', { DependsOn: 'T' }) } },
    move: async (w, _stack, build) => {
      w.failing.add('X');
      const half = { Resources: { T: topic('moved'), X: topic('bad', { DependsOn: 'T' }) } };
      expect(await deploy(w, build(half), { noRollback: true })).toBeInstanceOf(Error);
    },
    sent: ['update T'],
    revertFailed: true,
  },
  'nothing moved': { child: plain, sent: [] },
};

async function ranBelow(work: () => Promise<unknown>): Promise<{ error: unknown; ran: string[] }> {
  const spy = vi.spyOn(DeployEngine.prototype, 'deploy');
  try {
    const error = await work();
    return { error, ran: spy.mock.calls.map(([name]) => name).filter((name) => name !== 'R') };
  } finally {
    spy.mockRestore();
  }
}
const sentIds = (w: World): string[] => w.sent.map(({ op, id }) => `${op} ${id}`);

/** Deploys the input's stack and gives its child the input's work. */
async function settled(depth: string, name: string) {
  const { stack, rows, build } = DEPTHS[depth]!;
  const input = INPUTS[name]!;
  const w = new World();
  const b = build(w);
  const template = b(input.child, input.passed);
  tags = { team: 'a' };
  expect(await deploy(w, template)).toBeUndefined();
  await input.move?.(w, stack, b);
  return { w, template, stack, rows, input, below: rows.map((row) => row.replace('/', '~')) };
}

type Case = Awaited<ReturnType<typeof settled>> & { depth: string; name: string };

/** Each command, run once the child holds the input's work, against the child's own evidence. */
const CHECKS: Record<Driver, (c: Case) => Promise<void>> = {
  diff: async ({ w, template, input }) => {
    expect((await diff(w, template, false)).changed).toEqual(input.move ? ['R/C'] : []);
  },
  'diff --recursive': async ({ w, template, stack, rows, input }) => {
    const { changed } = await diff(w, template);
    if (input.move) expect(changed).toEqual(expect.arrayContaining([...rows, `${stack}/T`]));
    else expect(changed).toEqual([]);
  },
  deploy: async ({ w, template, rows, input, below, depth, name }) => {
    const { error, ran } = await ranBelow(() => deploy(w, template));
    expect(error).toBeUndefined();
    expect(ran).toEqual(input.move ? below : []);
    expect(sentIds(w)).toEqual(input.sent);
    expect((await diff(w, template)).changed).toEqual(input.everyDeploy ? rows : []);
    const quiet = await readsBelow(w, () => ranBelow(() => deploy(w, template)));
    expect(quiet.result).toEqual({ error: undefined, ran: input.everyDeploy ? below : [] });
    expect(w.sent).toEqual([]);
    expect(quiet.reads).toEqual(QUIET_READS[name]![depth]);
  },
  'automatic rollback': (c) => rolledBack(c, true),
  'cdkd rollback': (c) => rolledBack(c, false),
};

/** Cells whose command does not yet agree with the child; each fails until its issue is fixed. */
const OPEN: Record<string, number> = {
  'grandchild|the stack tags changed|automatic rollback': 9538,
  'grandchild|the stack tags changed|cdkd rollback': 9538,
};

describe.each(Object.keys(DEPTHS))('a nested stack as a %s', (depth) => {
  describe.each(Object.keys(INPUTS))('%s', (name) => {
    it.each(DRIVERS)('%s', async (driver) => {
      const check = async () => CHECKS[driver]({ ...(await settled(depth, name)), depth, name });
      const open = OPEN[`${depth}|${name}|${driver}`];
      if (open === undefined) await check();
      else await expect(check(), `#${open}`).rejects.toThrow();
    });
  });
});

/** A deploy fails after the child ran; the rollback puts the child back and leaves its work. */
async function rolledBack(c: Case, automatic: boolean): Promise<void> {
  const { w, template, stack, input, below } = c;
  const before = structuredClone({ record: w.states.get(stack)!.resources, live: w.live.get('T') });
  w.failing.add('Boom');
  const failing = {
    Resources: { ...(template['Resources'] as Bag), Boom: topic('b', { DependsOn: 'C' }) },
  };
  const { error, ran } = await ranBelow(() => deploy(w, failing, { noRollback: !automatic }));
  expect(String(error)).toContain('Boom');
  expect(ran).toEqual(input.move ? below : []);
  if (!automatic && input.revertFailed) {
    await expect(cdkdRollback(w)).rejects.toThrow('--revert-failed');
    await expect(cdkdRollback(w, { revertFailed: true })).rejects.toThrow('1 skipped');
    expect(warnings().filter((line) => line.includes('Rollback'))).toEqual([
      expect.stringContaining('failed CREATE of Boom'),
    ]);
    expect(warnings().join('\n')).not.toContain('is not a function');
    expect(w.live.get('T')?.['DisplayName']).toBe('fixed');
    expect(await deploy(w, template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    return;
  }
  if (!automatic) await cdkdRollback(w);
  expect(w.states.get(stack)!.resources).toEqual(before.record);
  expect(w.live.get('T')).toEqual(before.live);
  expect(await deploy(w, template)).toBeUndefined();
  expect(sentIds(w)).toEqual(input.sent);
}

/** The records and journals of nested stacks a run reads, by stack. */
async function readsBelow<T>(w: World, work: () => Promise<T>) {
  const records = vi.spyOn(w.backend, 'getState');
  const journals = vi.spyOn(w.backend, 'loadRollbackJournal');
  try {
    const result = await work();
    const below = (spy: typeof records | typeof journals) =>
      spy.mock.calls.map(([name]) => name).filter((name) => name !== 'R').length;
    return { result, reads: { records: below(records), journals: below(journals) } };
  } finally {
    records.mockRestore();
    journals.mockRestore();
  }
}

/** What a deploy with nothing left to do reads below the root today; it may only fall. */
const PLAIN_READS = { child: { records: 2, journals: 1 }, grandchild: { records: 4, journals: 2 } };
const QUIET_READS: Record<string, Record<string, { records: number; journals: number }>> = {
  'a value its own template reads from outside moved': {
    child: { records: 3, journals: 1 },
    grandchild: { records: 6, journals: 2 },
  },
  'a value its row passes by SSM parameter key moved': {
    child: { records: 4, journals: 2 },
    grandchild: { records: 8, journals: 4 },
  },
  'the stack tags changed': PLAIN_READS,
  'another command changed its own record': PLAIN_READS,
  'an earlier deploy left its update unfinished': PLAIN_READS,
  'nothing moved': PLAIN_READS,
};

async function cdkdRollback(w: World, flags: Bag = {}): Promise<void> {
  registry.current = w.providerRegistry();
  const lockManager = {
    acquireLockWithRetry: async () => true,
    releaseLock: async () => undefined,
    getLockInfo: async () => null,
  };
  await runRollbackReplay({
    providerClasses: {} as never,
    setup: {
      stateBackend: journalWriter(w),
      lockManager,
      awsClients: {},
      region: REGION,
      bucket: 'b',
      prefix: 'cdkd',
      dispose: () => undefined,
    } as never,
    options: { statePrefix: 'cdkd', verbose: false, force: true, ...flags } as never,
    logger: getLogger() as never,
    stackName: 'R',
    region: REGION,
    crossPrefixScan: Promise.resolve({ kind: 'clear' }) as never,
    finalSnapshotClients: {} as never,
    skipConfirmation: true,
  });
}

/** The journal rewrites `cdkd rollback` makes, over the world's journals. */
function journalWriter(w: World) {
  const rewrite = async (name: string, change: (segments: RollbackJournalSegment[]) => number) => {
    const journal = w.journals.get(name);
    if (journal === undefined) return 0;
    const changed = change(journal.segments);
    if (journal.segments.length === 0) w.journals.delete(name);
    return changed;
  };
  const dropFailed = (segment: RollbackJournalSegment, drop: (op: FailedOperation) => boolean) => {
    const kept = (segment.failedOperations ?? []).filter((op) => !drop(op));
    const dropped = (segment.failedOperations?.length ?? 0) - kept.length;
    if (kept.length === 0) delete segment.failedOperations;
    else segment.failedOperations = kept;
    return dropped;
  };
  return {
    ...w.backend,
    putRawObject: async () => undefined,
    dropRollbackJournalSegments: (name: string, _r: string, drop: (s: RollbackJournalSegment) => boolean) =>
      rewrite(name, (segments) => {
        const before = segments.length;
        segments.splice(0, before, ...segments.filter((segment) => !drop(segment)));
        return before - segments.length;
      }),
    dropRollbackJournalFailedOperations: (
      name: string,
      _r: string,
      drop: (op: FailedOperation, segment: RollbackJournalSegment) => boolean
    ) =>
      rewrite(name, (segments) =>
        segments.reduce((sum, segment) => sum + dropFailed(segment, (op) => drop(op, segment)), 0)
      ),
    setRollbackJournalFailedOperations: (name: string, _r: string, remaining: FailedOperation[]) =>
      rewrite(name, (segments) => {
        const newest = segments[segments.length - 1];
        if (newest === undefined) return 0;
        if (remaining.length === 0) delete newest.failedOperations;
        else newest.failedOperations = remaining;
        return 1;
      }),
  };
}
