/**
 * A nested stack's row can read the same while its child holds work. Every command that decides on
 * the row runs, shows or reverts the child for each way that happens, and leaves an unchanged
 * child alone.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { type RollbackJournalApi, rollbackJournalFake } from '../_rollback-journal-fake.js';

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
vi.mock('../../../src/provisioning/provider-registry.js', async (actual) => ({
  ...(await actual<object>()),
  ProviderRegistry: vi.fn(() => registry.current),
}));
const templateReads = vi.hoisted(() => ({ count: 0 }));
vi.mock('node:fs', async (actual) => {
  const fs = await actual<typeof import('node:fs')>();
  const readFileSync = vi.fn((...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]).includes('cdkd-held-noecho-')) templateReads.count++;
    return fs.readFileSync(...args);
  });
  return { ...fs, default: { ...fs, readFileSync }, readFileSync };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

import { markNestedRowsForNextDeploy } from '../../../src/cli/commands/nested-child-record-mark.js';
import { runRollbackReplay } from '../../../src/cli/commands/rollback/replay.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { carrySupersededIds } from '../../../src/state/s3-state-backend/shared.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { getLogger } from '../../../src/utils/logger.js';
import { aws, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { REGION, warnings, World } from './_held-reference-world.js';
import { DRIVERS, type Driver } from './_nested-row-decision-sites.js';
import { READS } from './_nested-outside-read-kinds.js';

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
  /** Sets up what the child reads before the first deploy. */
  before?: (w: World) => void;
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
const ZONE = 'AWS::Route53::HostedZone';
const GUARDED = {
  Name: 'example.com.',
  HostedZoneFeatures: { ChangeGuardrails: [{ Name: 'NS_OCCLUSION_CHECK', Status: 'ENABLED' }] },
};
const produce = (w: World, value: string): void => {
  w.states.set('Prod', {
    version: 8,
    stackName: 'Prod',
    region: REGION,
    resources: { X: { physicalId: 'x', resourceType: 'AWS::SNS::Topic', properties: {} } },
    outputs: { V: value, 'prod-v': value },
    lastModified: 1,
  } as never);
};
const OTHER_STACK_READS: Record<string, Bag> = {
  'Fn::ImportValue': { 'Fn::ImportValue': 'prod-v' },
  'Fn::GetStackOutput': { 'Fn::GetStackOutput': { StackName: 'Prod', OutputName: 'V' } },
};
const INPUTS: Record<string, Input> = {
  ...Object.fromEntries(
    Object.entries(READS).map(([kind, { child, passed }]): [string, Input] => [
      `a value read through ${kind} moved`,
      {
        child,
        ...(passed && { passed }),
        move: async () => void store.set('/feed', 'two'),
        sent: ['update T'],
      },
    ])
  ),
  ...Object.fromEntries(
    Object.entries(OTHER_STACK_READS).map(([kind, node]): [string, Input] => [
      `another stack's value read through ${kind} moved`,
      {
        child: { Resources: { T: topic(node) } },
        before: (w) => produce(w, 'one'),
        move: async (w) => produce(w, 'two'),
        sent: ['update T'],
      },
    ])
  ),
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
  '--prefer-sdk-route no longer names its property': {
    child: { Resources: { T: { Type: ZONE, Properties: GUARDED } } },
    before: (w) =>
      void (w.preferSdkRoute = { types: [ZONE], keys: new Set([`${ZONE}:HostedZoneFeatures`]) }),
    move: async (w) => {
      // Its SDK provider never sent the member.
      const { HostedZoneFeatures: _unsent, ...sent } = w.live.get('T')!;
      w.live.set('T', sent);
      w.preferSdkRoute = { types: [ZONE], keys: new Set() };
    },
    sent: ['update T'],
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
  input.before?.(w);
  expect(await deploy(w, template)).toBeUndefined();
  await input.move?.(w, stack, b);
  return { w, template, stack, rows, input, below: rows.map((row) => row.replace('/', '~')) };
}

type Case = Awaited<ReturnType<typeof settled>> & { depth: string; name: string; driver: Driver };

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
    const [records, journals, parameters, templates] = QUIET_READS[name]![depth === 'child' ? 0 : 1];
    expect(quiet.reads).toEqual({ records, journals, parameters, templates });
  },
  'automatic rollback': (c) => rolledBack(c, true),
  'cdkd rollback': (c) => rolledBack(c, false),
};

describe.each(Object.keys(DEPTHS))('a nested stack as a %s', (depth) => {
  describe.each(Object.keys(INPUTS))('%s', (name) => {
    it.each(DRIVERS)('%s', async (driver) => {
      await CHECKS[driver]({ ...(await settled(depth, name)), depth, name, driver });
    });
  });
});

/** A deploy fails after the child ran; the rollback puts the child back and leaves its work. */
async function rolledBack(c: Case, automatic: boolean): Promise<void> {
  const { w, template, stack, input, below } = c;
  const before = structuredClone({ record: w.states.get(stack)!.resources, live: w.live.get('T') });
  const ids = physicalIds(w);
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
    // A child journal left behind holds only ops already reverted: rolling it back sends nothing.
    w.sent = [];
    for (const child of [...w.journals.keys()]) await cdkdRollback(w, {}, child);
    expect(w.sent).toEqual([]);
    expect(ids.deleted).toEqual(ids.created);
    expect(await deploy(w, template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    return;
  }
  if (!automatic) await cdkdRollback(w);
  expect(w.states.get(stack)!.resources).toEqual(before.record);
  expect(w.live.get('T')).toEqual(before.live);
  expect(ids.deleted).toEqual(ids.created);
  if (!automatic) expect([...w.journals.keys()]).toEqual([]);
  expect(await deploy(w, template)).toBeUndefined();
  expect(sentIds(w)).toEqual(input.sent);
}

/** The physical ids a deploy or rollback creates and deletes below the root, from now on. */
function physicalIds(w: World): { created: string[]; deleted: string[] } {
  const ids = { created: [] as string[], deleted: [] as string[] };
  type Provider = {
    create: (...args: unknown[]) => Promise<{ physicalId: string }>;
    delete: (...args: unknown[]) => Promise<unknown>;
  };
  type Registry = {
    getProvider: (type: string) => Provider;
    getProviderFor: (input: { resourceType: string }) => { provider: Provider };
  };
  const own = World.prototype.providerRegistry.bind(w) as unknown as () => Registry;
  w.providerRegistry = (() => {
    const registry = own();
    const watched = (type: string): Provider => {
      const provider = registry.getProvider(type);
      if (type === 'AWS::CloudFormation::Stack') return provider;
      return {
        ...provider,
        create: async (...args) => {
          const result = await provider.create(...args);
          ids.created.push(result.physicalId);
          return result;
        },
        delete: async (...args) => {
          ids.deleted.push(String(args[1]));
          return provider.delete(...args);
        },
      };
    };
    return {
      ...registry,
      getProvider: watched,
      getProviderFor: (input: { resourceType: string }) => ({
        ...registry.getProviderFor(input),
        provider: watched(input.resourceType),
      }),
    };
  }) as never;
  return ids;
}

/** How many nested-stack records, journals and template files, and SSM parameters, a run reads. */
async function readsBelow<T>(w: World, work: () => Promise<T>) {
  const records = vi.spyOn(w.backend, 'getState');
  const journals = vi.spyOn(w.backend, 'loadRollbackJournal');
  const ssm = aws.ssm;
  let parameters = 0;
  const templatesBefore = templateReads.count;
  aws.ssm = async (command: { input?: { Name?: string } }) => (parameters++, ssm(command));
  try {
    const result = await work();
    const below = (spy: typeof records | typeof journals) =>
      spy.mock.calls.map(([name]) => name).filter((name) => name !== 'R').length;
    const templates = templateReads.count - templatesBefore;
    return { result, reads: { records: below(records), journals: below(journals), parameters, templates } };
  } finally {
    aws.ssm = ssm;
    records.mockRestore();
    journals.mockRestore();
  }
}

type Counts = [records: number, journals: number, parameters: number, templates: number];
/** What a deploy with nothing left to do reads today, as a child and as a grandchild. */
const QUIET_READS: Record<string, [child: Counts, grandchild: Counts]> = {
  'a value read through an inline reference moved': [[3, 1, 1, 3], [6, 2, 1, 6]],
  'a value read through an SSM-typed parameter with its own Default moved': [[3, 1, 1, 3], [6, 2, 1, 6]],
  'a value read through a reference beside a value the parent passes moved': [[3, 1, 1, 3], [6, 2, 1, 6]],
  'a value read through a reference assembled by Fn::Sub moved': [[3, 1, 1, 3], [6, 2, 1, 6]],
  'a value read through a reference in a plain parameter Default moved': [[4, 1, 2, 3], [8, 2, 2, 6]],
  'a value read through a reference in a mapping moved': [[4, 1, 2, 3], [8, 2, 2, 6]],
  'a value read through a condition that picks a property branch moved': [[3, 1, 1, 3], [6, 2, 1, 6]],
  'a value read through a value beside AWS::StackName moved': [[3, 1, 1, 3], [6, 2, 1, 6]],
  "another stack's value read through Fn::ImportValue moved": [[4, 1, 0, 3], [7, 2, 0, 6]],
  "another stack's value read through Fn::GetStackOutput moved": [[4, 1, 0, 3], [7, 2, 0, 6]],
  'a value its row passes by SSM parameter key moved': [[4, 2, 1, 4], [8, 4, 1, 11]],
  'the stack tags changed': [[2, 1, 0, 3], [4, 2, 0, 6]],
  'another command changed its own record': [[2, 1, 0, 3], [4, 2, 0, 6]],
  'an earlier deploy left its update unfinished': [[2, 1, 0, 3], [4, 2, 0, 6]],
  '--prefer-sdk-route no longer names its property': [[3, 1, 0, 3], [6, 2, 0, 6]],
  'nothing moved': [[2, 1, 0, 3], [4, 2, 0, 6]],
};

async function cdkdRollback(w: World, flags: Bag = {}, stackName = 'R'): Promise<void> {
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
    stackName,
    region: REGION,
    crossPrefixScan: Promise.resolve({ kind: 'clear' }) as never,
    finalSnapshotClients: {} as never,
    skipConfirmation: true,
  });
}

/** The journal rewrites `cdkd rollback` makes, over the world's journals, as the S3 backend does. */
function journalWriter(w: World) {
  const rewrite = async (name: string, change: (segments: RollbackJournalSegment[]) => number) => {
    const journal = w.journals.get(name) ?? { segments: [] as RollbackJournalSegment[] };
    const changed = change(journal.segments);
    if (journal.segments.length === 0) w.journals.delete(name);
    return changed;
  };
  const dropFailed = (segment: RollbackJournalSegment, drop: (op: FailedOperation) => boolean) => {
    if (segment.failedOperations === undefined) return 0;
    const kept = segment.failedOperations.filter((op) => !drop(op));
    const dropped = segment.failedOperations.length - kept.length;
    if (kept.length === 0) delete segment.failedOperations;
    else segment.failedOperations = kept;
    return dropped;
  };
  return {
    ...rollbackJournalFake(),
    ...w.backend,
    putRawObject: async () => undefined,
    ...({
    dropRollbackJournalSegments: (
      name: string,
      _region: string,
      drop: (segment: RollbackJournalSegment) => boolean
    ) =>
      rewrite(name, (segments) => {
        const kept: RollbackJournalSegment[] = [];
        for (const segment of segments) {
          if (!drop(segment)) kept.push(segment);
          else carrySupersededIds(segment, kept[kept.length - 1]);
        }
        const removed = segments.length - kept.length;
        segments.splice(0, segments.length, ...kept);
        return removed;
      }),
    dropRollbackJournalFailedOperations: (
      name: string,
      _region: string,
      drop: (op: FailedOperation, segment: RollbackJournalSegment) => boolean
    ) =>
      rewrite(name, (segments) =>
        segments.reduce((sum, segment) => sum + dropFailed(segment, (op) => drop(op, segment)), 0)
      ),
    setRollbackJournalFailedOperations: async (
      name: string,
      _region: string,
      remaining: FailedOperation[],
      segmentMatch?: (segment: RollbackJournalSegment) => boolean
    ) => {
      await rewrite(name, (segments) => {
        const newest = segments[segments.length - 1];
        if (segmentMatch !== undefined && (!newest || !segmentMatch(newest))) {
          throw new Error('the rollback journal no longer ends with the expected segment');
        }
        if (!newest || (segmentMatch === undefined && !newest.failedOperations)) return 0;
        if (remaining.length === 0) delete newest.failedOperations;
        else newest.failedOperations = remaining;
        return 1;
      });
    },
    } satisfies Partial<RollbackJournalApi>),
  };
}
