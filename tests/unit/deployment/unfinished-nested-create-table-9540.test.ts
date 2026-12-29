/**
 * go-to-k/cdkd#9540: how a nested create ended x the next command x the cdkd that recorded it x
 * depth, over the real engine, nested provider, destroy runner, rollback and diff.
 */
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

import { rewriteResourceReferences } from '../../../src/analyzer/orphan-rewriter.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  buildDiffTree,
  diffTreeToJson,
  treeDestructiveChanges,
  treeHasChanges,
} from '../../../src/cli/commands/diff-recursive.js';
import { buildProgram } from '../../../src/cli/program.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { destroyChildSentence } from '../../../src/deployment/retained-nested-child.js';
import { setPasteableRunFlags } from '../../../src/utils/pasteable-run-context.js';
import { runDriftForStack } from '../../../src/cli/commands/drift/detect.js';
import { buildImportPlan } from '../../../src/cli/commands/export/import-plan.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { disownNestedCreates } from '../../../src/deployment/unfinished-nested-creates.js';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import { TemplateNoEchoReresolver } from '../../../src/deployment/noecho-delete-reresolution.js';
import { withNestedStackContext } from '../../../src/provisioning/nested-stack-context.js';
import {
  CHILD_RECORD_CHANGED_KEY,
  unfinishedCreateRow,
  withChildRecordChanged,
} from '../../../src/state/nested-child-record.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';
import { refuseKeptChildRecord } from '../../../src/provisioning/providers/nested-stack/kept-child-create.js';
import { InterruptedError } from '../../../src/deployment/deploy-engine.js';
import { PARENT, REGION, World } from './_nested-failure-world.js';

const ENDS = ['failed', 'ctrl-c', 'force quit', 'killed', 'killed early', 'rolled back', 'rollback left some'] as const;
type End = (typeof ENDS)[number];
const POLICIES = [undefined, 'Retain', 'RetainExceptOnCreate'] as const;
type Policy = (typeof POLICIES)[number];
type Depth = 1 | 2;
type Recorded = 'now' | 'before';

const NESTED = 'AWS::CloudFormation::Stack';
const param = (name: string, value: string, extra: object = {}) => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Name: name, Type: 'String', Value: value },
  ...extra,
});

let world: World;
beforeEach(() => {
  world = new World();
  cli.registry = world.registry;
  cli.setup = world.rollbackSetup();
  printed.length = 0;
});
afterEach(() => world.dispose());

type App = { parent: CloudFormationTemplate; nested: Record<string, string> };

function app(depth: Depth, policy: Policy, x: string): App {
  const inner = { Resources: { A: param('/a', 'one'), X: param('/x', x, { DependsOn: 'A' }) } };
  const row = (name: string, extra: object = {}) => ({
    Type: NESTED,
    Properties: { TemplateURL: `https://s3.amazonaws.com/a/${name}-${x}.json` },
    ...extra,
  });
  const file =
    depth === 1
      ? world.file('child', inner)
      : (world.file('grand', inner),
        world.file('child', {
          Resources: { Grand: row('grand', { Metadata: { 'aws:asset:path': 'grand.json' } }) },
        }));
  const child = row('child', { DependsOn: 'P', ...(policy && { DeletionPolicy: policy }) });
  return {
    parent: { Resources: { P: param('/p', 'one'), Child: child } } as unknown as CloudFormationTemplate,
    nested: { Child: file },
  };
}
const without = (): App => ({
  parent: { Resources: { P: param('/p', 'one') } } as unknown as CloudFormationTemplate,
  nested: {},
});

async function end(how: End, depth: Depth, policy: Policy): Promise<void> {
  world.fault = 'refused';
  const good = app(depth, policy, 'ok');
  if (how === 'killed' || how === 'killed early') {
    const leaf = depth === 1 ? 'Child' : 'Child~Grand';
    // Early: before the record of the stack that made it names `/a`.
    world.killAfter =
      how === 'killed early'
        ? (w) => w === 'aws:/a'
        : (w) => w === `cdkd/${PARENT}~${leaf}/${REGION}/state.json` && world.aws.has('/a') && recordOf(`${PARENT}~${leaf}`)?.resources['A'] !== undefined;
    return world.killed(() => world.deployApp(good));
  }
  if (how === 'ctrl-c' || how === 'force quit') {
    world.onWrite = (w) => {
      if (w !== 'aws:/a') return;
      world.onWrite = undefined;
      const before = process.listeners('SIGINT') as Array<(s: 'SIGINT') => void>;
      for (const listener of before) if (!builtin.has(listener)) listener('SIGINT');
      if (how === 'force quit') flush = startForceQuitFlushes().done;
    };
    let flush: Promise<unknown> | undefined;
    const builtin = new Set(process.listeners('SIGINT') as Array<(s: 'SIGINT') => void>);
    await expect(world.deployApp(good, { noRollback: true })).rejects.toThrow();
    await flush;
    return;
  }
  if (how === 'rollback left some') world.keep.add('/a');
  await expect(
    world.deployApp(app(depth, policy, 'bad'), { noRollback: how === 'failed' })
  ).rejects.toThrow();
  world.keep.clear();
}

function recordOf(stack: string): StackState | undefined {
  const body = world.s3.body(`cdkd/${stack}/${REGION}/state.json`);
  return body === undefined ? undefined : (JSON.parse(body) as StackState);
}
const records = (): string[] =>
  [...world.s3.objects.keys()].filter((k) => k.endsWith('/state.json')).map((k) => k.split('/')[1]!).sort();

/**
 * What a cdkd before #9540 left: no row, and a failed CREATE with no id, or with a `proven` one when
 * only the read of the child's outputs failed.
 */
function asBefore(proven = false): void {
  for (const [key, object] of world.s3.objects) {
    if (key.endsWith('/state.json')) {
      const state = JSON.parse(object.body) as StackState;
      for (const [id, row] of Object.entries(state.resources)) {
        if (row.properties?.[CHILD_RECORD_CHANGED_KEY] === 'creating') delete state.resources[id];
      }
      object.body = JSON.stringify(state);
    } else if (key.endsWith('/rollback-journal.json')) {
      const journal = JSON.parse(object.body) as {
        segments: Array<{ failedOperations?: Array<Record<string, unknown>> }>;
      };
      for (const segment of journal.segments) {
        for (const op of segment.failedOperations ?? []) {
          if (op['resourceType'] !== NESTED || op['changeType'] !== 'CREATE') continue;
          if (proven) op['physicalIdRecoveredFromError'] = true;
          else delete op['physicalId'];
        }
      }
      // It journaled a create that left nothing too, which this version does not.
      const last = journal.segments.at(-1)!;
      const ofChild = journal.segments.flatMap((s) => s.failedOperations ?? []);
      if (key.includes(`/${PARENT}/`) && !ofChild.some((op) => op['logicalId'] === 'Child')) {
        const bare = { logicalId: 'Child', changeType: 'CREATE', resourceType: NESTED };
        last.failedOperations = [...(last.failedOperations ?? []), bare];
      }
      object.body = JSON.stringify(journal);
    }
  }
}

/** `cdkd destroy` with the app, or `cdkd state destroy` without one. */
async function destroy(synth: App | undefined): Promise<void> {
  const read = await world.backend.getState(PARENT, REGION);
  if (read === null) return;
  const ctx = {
    stateBackend: world.backend,
    lockManager: world.lockManager,
    providerRegistry: world.registry,
    baseAwsClients: {},
    baseRegion: REGION,
    stateBucket: 'b',
    skipConfirmation: true,
    exportIndexStore: world.exportIndexStore,
    ...(synth
      ? {
          noEchoReresolver: new TemplateNoEchoReresolver({
            stackName: PARENT,
            region: REGION,
            template: synth.parent,
            nestedTemplates: synth.nested,
          }),
        }
      : { stateDestroy: true }),
  };
  const result = await withNestedStackContext(
    {
      stateBackend: world.backend,
      lockManager: world.lockManager,
      providerRegistry: world.registry,
      parentStackName: PARENT,
      parentRegion: REGION,
      accountId: '123456789012',
      awsClients: {},
      stateBucket: 'b',
      exportIndexStore: world.exportIndexStore,
      destroyOptions: { skipConfirmation: true },
    } as never,
    () => runDestroyForStack(PARENT, read.state, ctx as never)
  );
  if (result.errorCount > 0 || !result.stateDeleted) throw new Error('destroy incomplete');
}

const diffTree = ({ parent, nested }: App) =>
  buildDiffTree({
    stackName: PARENT,
    displayName: PARENT,
    region: REGION,
    template: parent,
    nestedTemplates: nested,
    recursive: true,
    stateBackend: world.backend,
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
  } as never);

async function diffRows(shape: App): Promise<string> {
  const node = await diffTree(shape);
  return [...node.changes.values()]
    .filter((c) => c.changeType !== 'NO_CHANGE')
    .map((c) => `${c.changeType} ${c.logicalId}`)
    .sort()
    .join(', ');
}

const rollback = (flags: Record<string, unknown> = {}): Promise<void> =>
  rollbackCommand(PARENT, { statePrefix: 'cdkd', verbose: false, force: true, ...flags } as never);

const NEXT = [
  'destroy',
  'state destroy',
  'deploy same',
  'deploy without',
  'diff same',
  'diff without',
  'rollback',
  'rollback --revert-failed',
] as const;
type Next = (typeof NEXT)[number];

interface Case {
  recorded: Recorded;
  depth: Depth;
  policy: Policy;
  next: Next;
}

/** Exit, planned rows, `/a` still in AWS, the parent's nested row, and whether the child is named. */
interface Cell {
  exit: 'ok' | 'fails';
  plan?: string;
  a: boolean;
  row: 'none' | 'creating' | 'finished';
  named: boolean;
}

function expected(how: End, { recorded, depth, policy, next }: Case): Cell {
  // Killed before the child's record named `/a`: nothing knows it, as for any resource.
  const untracked = how === 'killed early';
  const clean = how === 'rolled back';
  const killed = how === 'killed' || untracked;
  // CloudFormation (measured): only the rollback of the create deletes under RetainExceptOnCreate.
  const reverts = next === 'rollback --revert-failed';
  const keeps = policy === 'Retain' || (policy === 'RetainExceptOnCreate' && !reverts);
  const row = recorded === 'now' && !clean ? 'creating' : 'none';
  // Without a row, only the journal of a deploy that was not killed names the child.
  const journaled = recorded === 'before' && !killed && !clean;
  const noParent = clean || how === 'rollback left some';
  const kid = (verb: string): string => 
    [`${verb} Child`, ...(noParent ? ['CREATE P'] : [])].sort().join(', ');
  const removed = (known: boolean): Cell => {
    const deletes = known && !keeps && !untracked;
    return {
      exit: 'ok',
      a: !clean && !deletes,
      row: 'none',
      // Killed early, only a grandchild's create leaves a record: the child's, with its row.
      named: !clean && !deletes && (!untracked || (known && keeps && depth === 2)),
    };
  };
  switch (next) {
    case 'destroy':
    case 'state destroy':
      return removed(row === 'creating');
    case 'deploy without': {
      const cell = removed(row === 'creating');
      // A kill journals nothing, so a record from before has no evidence to name the child by.
      return recorded === 'before' && killed ? { ...cell, named: false } : cell;
    }
    case 'deploy same':
      return how === 'killed' && recorded === 'before'
        ? { exit: 'fails', a: true, row: 'none', named: true }
        : { exit: 'ok', a: true, row: 'finished', named: false };
    case 'diff same': {
      const plan = clean ? 'CREATE Child, CREATE P' : kid(row === 'creating' ? 'UPDATE' : 'CREATE');
      return { exit: 'ok', plan, a: !clean, row, named: false };
    }
    case 'diff without': {
      const p = noParent ? 'CREATE P' : '';
      const plan = row === 'creating' ? kid('DELETE') : p;
      return { exit: 'ok', plan, a: !clean, row, named: journaled };
    }
    case 'rollback':
      return { exit: killed ? 'fails' : 'ok', a: !clean, row, named: false };
    default: {
      if (killed) return { exit: 'fails', a: true, row, named: false };
      if (clean && recorded === 'now') return { exit: 'ok', a: false, row, named: false };
      if (row === 'none') return { exit: 'fails', a: !clean, row, named: false };
      return { exit: 'ok', a: keeps, row: 'none', named: keeps };
    }
  }
}

async function run(next: Next, same: App): Promise<{ exit: 'ok' | 'fails'; plan?: string }> {
  const steps: Record<Next, () => Promise<unknown>> = {
    destroy: () => destroy(same),
    'state destroy': () => destroy(undefined),
    'deploy same': () => world.deployApp(same),
    'deploy without': () => world.deployApp(without()),
    'diff same': () => diffRows(same),
    'diff without': () => diffRows(without()),
    rollback: () => rollback(),
    'rollback --revert-failed': () => rollback({ revertFailed: true }),
  };
  return steps[next]().then(
    (result) => ({ exit: 'ok' as const, ...(typeof result === 'string' && { plan: result }) }),
    () => ({ exit: 'fails' as const })
  );
}

function rowOf(stack: string, id: string): Cell['row'] {
  const row = recordOf(stack)?.resources[id];
  if (row === undefined) return 'none';
  return row.properties[CHILD_RECORD_CHANGED_KEY] === 'creating' ? 'creating' : 'finished';
}
const named = (): boolean => /cdkd state destroy '?Parent~Child/.test(printed.join('\n'));

describe.each(ENDS)('a nested create that ended: %s', (how) => {
  const cells = (['now', 'before'] as const).flatMap((recorded) =>
    ([1, 2] as const).flatMap((depth) =>
      POLICIES.flatMap((policy) => NEXT.map((next) => ({ recorded, depth, policy, next })))
    )
  );
  it.each(cells)('recorded $recorded, depth $depth, $policy, then $next', async (c) => {
    await end(how, c.depth, c.policy);
    world.fault = undefined;
    if (c.recorded === 'before') asBefore();
    printed.length = 0;
    const same = app(c.depth, c.policy, 'ok');
    const outcome = await run(c.next, same);
    expect({
      ...outcome,
      a: world.aws.has('/a'),
      row: rowOf(PARENT, 'Child'),
      named: named(),
    }).toEqual(expected(how, c));
    if (c.next === 'destroy' || c.next === 'state destroy') {
      expect([...world.aws.keys()].filter((k) => k !== '/a')).toEqual([]);
      // A record is left exactly when the message names it.
      expect(records().length > 0).toBe(named());
    }
    if (c.next === 'deploy same' && outcome.exit === 'ok') {
      expect(await diffRows(same)).toBe('');
      expect(rowOf(`${PARENT}~Child`, 'Grand')).toBe(c.depth === 2 ? 'finished' : 'none');
      // Finished, it is an ordinary row: either policy that retains keeps it.
      if (c.policy === undefined) {
        await destroy(same);
        expect([[...world.aws.keys()], records()]).toEqual([[], []]);
      }
    }
  });
});

describe('what an unfinished row must not do', () => {
  const CHILD_KEY = `cdkd/${PARENT}~Child/${REGION}/state.json`;

  /** A child a Retain policy kept before #9241: its record holds `/a`, no row names it. */
  async function keptChild(): Promise<App> {
    const same = app(1, undefined, 'ok');
    await world.deployApp(same);
    const key = `cdkd/${PARENT}/${REGION}/state.json`;
    const state = JSON.parse(world.s3.body(key)!) as StackState;
    delete state.resources['Child'];
    world.s3.objects.get(key)!.body = JSON.stringify(state);
    return same;
  }

  it('a create refused over a kept child records no row, and no command deletes the child', async () => {
    const same = await keptChild();
    await expect(world.deployApp(same, { noRollback: true })).rejects.toThrow();
    expect(printed.join('\n')).toContain('already holds resources');
    expect(rowOf(PARENT, 'Child')).toBe('none');
    await destroy(same);
    expect([...world.aws.keys()].sort()).toEqual(['/a', '/x']);
    expect(named()).toBe(true);
  });

  it('nor does a state destroy after that, or a deploy without the row', async () => {
    const same = await keptChild();
    await expect(world.deployApp(same, { noRollback: true })).rejects.toThrow();
    await destroy(undefined);
    expect(named()).toBe(true);
    await world.deployApp(without());
    expect([...world.aws.keys()].sort()).toEqual(['/a', '/p', '/x']);
  });

  it('a deploy does not name a record of that name that is another stack\'s child', async () => {
    await end('failed', 1, undefined);
    asBefore();
    world.fault = undefined;
    const object = world.s3.objects.get(CHILD_KEY)!;
    object.body = JSON.stringify({ ...JSON.parse(object.body), parentStack: 'Another' });
    printed.length = 0;
    await world.deployApp(without());
    expect(named()).toBe(false);
  });

  it('a failed CREATE journaled by a run that never reached the kept child proves nothing', async () => {
    const same = await keptChild();
    await world.backend.appendRollbackJournalSegment(PARENT, REGION, {
      timestamp: Date.now(),
      runId: 'another-run',
      reason: 'no-rollback',
      operations: [],
      failedOperations: [{ logicalId: 'Child', changeType: 'CREATE', resourceType: NESTED }],
    } as never);
    expect(await diffRows(same)).toBe('CREATE Child');
    await destroy(same);
    expect([...world.aws.keys()].sort()).toEqual(['/a', '/x']);
  });

  it('a force quit before the child started journals no create of it', async () => {
    const same = await keptChild();
    let flush: Promise<unknown> | undefined;
    const read = world.backend.getState.bind(world.backend);
    vi.spyOn(world.backend, 'getState').mockImplementation(async (name, region, options) => {
      if (name === `${PARENT}~Child` && flush === undefined) await (flush = startForceQuitFlushes().done);
      return read(name, region, options);
    });
    await expect(world.deployApp(same, { noRollback: true })).rejects.toThrow();
    await flush;
    const journal = await world.backend.loadRollbackJournal(PARENT, REGION);
    const ops = (journal?.segments ?? []).flatMap((s) => s.failedOperations ?? []);
    expect(ops.filter((op) => op.logicalId === 'Child')).toEqual([]);
  });

  it.each([
    ['its child fails and rolls back', 'bad', undefined],
    ['its child fails under --no-rollback', 'bad', true],
  ] as const)('a later run that continues it where %s keeps it unfinished', async (_n, x, noRollback) => {
    await end('killed', 1, undefined);
    world.fault = 'refused';
    await expect(world.deployApp(app(1, undefined, x), { noRollback })).rejects.toThrow();
    world.fault = undefined;
    expect(rowOf(PARENT, 'Child')).toBe('creating');
    expect([...world.aws.keys()].sort()).toEqual(['/a', '/p']);
    await destroy(app(1, undefined, 'ok'));
    expect([[...world.aws.keys()], records()]).toEqual([[], []]);
  });

  it('a later run that completed it, then rolled back for a sibling, restores it as unfinished', async () => {
    await end('killed', 1, undefined);
    world.fault = 'refused';
    const same = app(1, undefined, 'ok');
    const more = { ...same.parent.Resources, Z: param('/z', 'bad', { DependsOn: 'Child' }) };
    const next = { ...same, parent: { Resources: more } as unknown as CloudFormationTemplate };
    await expect(world.deployApp(next)).rejects.toThrow();
    world.fault = undefined;
    expect(rowOf(PARENT, 'Child')).toBe('creating');
    expect([...world.aws.keys()].sort()).toEqual(['/a', '/p']);
    expect(await diffRows(same)).toBe('UPDATE Child');
    await destroy(same);
    expect([[...world.aws.keys()], records()]).toEqual([[], []]);
  });

  it('a kill between the finished child and the parent save is finished by a deploy that changes nothing', async () => {
    const same = app(1, undefined, 'ok');
    world.killAfter = (w) => {
      const child = recordOf(`${PARENT}~Child`);
      return w === CHILD_KEY && child?.resources['X'] !== undefined;
    };
    await world.killed(() => world.deployApp(same));
    expect(rowOf(PARENT, 'Child')).toBe('creating');
    const writes = world.writes.length;
    await world.deployApp(same);
    expect(world.writes.length).toBe(writes);
    expect(rowOf(PARENT, 'Child')).toBe('finished');
    expect(await diffRows(same)).toBe('');
  });

  it('a diff without it lists every resource the child holds as a delete', async () => {
    await end('killed', 1, undefined);
    const { children } = await diffTree(without());
    expect(children.map((c) => c.stackName)).toEqual([`${PARENT}~Child`]);
    const inside = [...children[0]!.changes.values()].map((c) => `${c.changeType} ${c.logicalId}`);
    expect(inside).toEqual(['DELETE A']);
  });

  describe('its readers', () => {
    const reader = (): App => {
      const same = app(1, undefined, 'ok');
      const R = param('/r', { 'Fn::GetAtt': ['Child', 'Outputs.O'] } as never);
      const parent = { Resources: { ...same.parent.Resources, R } };
      return { ...same, parent: parent as unknown as CloudFormationTemplate };
    };

    it('GetAtt of an output says the create never finished, with no guessed value', async () => {
      await end('killed', 1, undefined);
      const { resources } = recordOf(PARENT)!;
      const read = new IntrinsicFunctionResolver(REGION).resolve(
        { 'Fn::GetAtt': ['Child', 'Outputs.O'] },
        { template: reader().parent, resources } as never
      );
      await expect(read).rejects.toThrow(/never finished, so it has no outputs yet/);
    });

    it('diff plans a new reader of its output instead of failing', async () => {
      await end('killed', 1, undefined);
      expect(await diffRows(reader())).toBe('CREATE R, UPDATE Child');
    });

    it.each([
      ['selected', 'may not be all it holds'],
      ['missing', 'so nothing in it is checked'],
    ] as const)('drift says what it can check when its record is %s', async (record, says) => {
      await end('killed', 1, undefined);
      const report = await runDriftForStack(
        PARENT,
        REGION,
        world.backend as never,
        { shouldSkipResource: () => false, getProviderFor: () => ({ provider: {} }) } as never,
        { readCurrentState: async () => undefined } as never,
        (async () => undefined) as never,
        'repair',
        () => record,
        {} as never,
        (async () => ({ siblings: {}, unreadableWriterStacks: [] })) as never
      );
      expect(report.outcomes.find((o) => o.logicalId === 'Child')?.kind).toBe('unsupported');
      expect(report.warnings?.join()).toContain('Child: the create of this nested stack never');
      expect(report.warnings?.join()).toContain(says);
    });

    it.each([true, false])('export blocks it, declared: %s', async (declared) => {
      await end('killed', 1, undefined);
      const shape = declared ? app(1, undefined, 'ok') : without();
      const plan = await buildImportPlan(
        recordOf(PARENT)!,
        shape.parent as never,
        { send: async () => ({ ResourceIdentifierSummaries: [] }) } as never,
        PARENT,
        { recreateImportUnsupported: true, skipImportSupportPreflight: true }
      );
      expect(plan.nestedStackRows).toEqual([]);
      const blocked = plan.blocked.filter((b) => b.logicalId === 'Child');
      expect(blocked.map((b) => b.reason)).toEqual([expect.stringContaining('never finished')]);
    });
  });

  it('is recorded before the child is, holds no property, and differs from any template', async () => {
    const save = world.backend.saveState.bind(world.backend);
    vi.spyOn(world.backend, 'saveState').mockImplementation(async (name, ...rest) => {
      if (name === PARENT) await new Promise((resolve) => setTimeout(resolve, 30));
      return save(name, ...rest);
    });
    const atFirstChildSave: string[] = [];
    world.onWrite = (w) => void (w === CHILD_KEY && atFirstChildSave.push(rowOf(PARENT, 'Child')));
    await end('killed', 1, undefined);
    expect(atFirstChildSave[0]).toBe('creating');
    // An older cdkd ignores only the mark, so it reads the missing TemplateURL as a change.
    expect(recordOf(PARENT)!.resources['Child']!.properties).toEqual({
      [CHILD_RECORD_CHANGED_KEY]: 'creating',
    });
  });

  it('keeps its mark when a command or a deploy marks the row for another reason', () => {
    const row = unfinishedCreateRow({ physicalId: 'arn:x' });
    expect(withChildRecordChanged(row)).toBe(row);
    expect(withChildRecordChanged(row, 'unsettled')).toBe(row);
  });

  it('a stack without a nested stack saves its state as often as before', async () => {
    const puts: string[] = [];
    world.onWrite = (w) => void (w.endsWith('/state.json') && puts.push(w));
    await world.deployApp(without());
    expect(puts.length).toBeLessThanOrEqual(3);
    expect(world.gets.filter((k) => k.includes('~'))).toEqual([]);
  });
});

/** `by` an older cdkd, it leaves the journal as it is. */
async function orphanRow(by: Recorded = 'now'): Promise<void> {
  const read = (await world.backend.getState(PARENT, REGION))!;
  const { state } = await rewriteResourceReferences(read.state, ['Child'], world.registry as never);
  if (by === 'now') await disownNestedCreates(world.backend, PARENT, REGION, read.state, ['Child']);
  await world.backend.saveState(PARENT, REGION, state, { expectedEtag: read.etag });
}

/** The child finishes, which made `last`, and the read of its outputs fails. */
function failOutputsRead(last = '/x'): void {
  const read = world.backend.getState.bind(world.backend);
  let failed = false;
  vi.spyOn(world.backend, 'getState').mockImplementation(async (name, region, options) => {
    if (!failed && name === `${PARENT}~Child` && options?.readOnly && world.aws.has(last)) {
      failed = true;
      throw new Error('outputs unreadable');
    }
    return read(name, region, options);
  });
}

/** Only a row this version records lets a command delete the child. */
describe('a child whose row a command removed', () => {
  const removers = {
    'cdkd orphan': async (how: End, depth: Depth) => {
      await end(how, depth, undefined);
      await orphanRow();
    },
    'cdkd orphan, before': async (how: End, depth: Depth) => {
      await end(how, depth, undefined);
      asBefore();
    },
    'a destroy that kept it': async (how: End, depth: Depth) => {
      await end(how, depth, 'Retain');
      world.fault = undefined;
      await destroy(app(depth, 'Retain', 'ok'));
      // The policy leaves the app; the create over the kept child is refused.
      printed.length = 0;
      const deploy = world.deployApp(app(depth, undefined, 'ok'), { noRollback: true });
      await expect(deploy).rejects.toThrow();
      expect(printed.join('\n')).toContain('already holds resources');
    },
  };
  const cells = Object.keys(removers).flatMap((remover) =>
    (['failed', 'killed'] as const).flatMap((how) =>
      (['destroy', 'state destroy', 'deploy without'] as const).map((next) => ({ remover, how, next }))
    )
  );
  it.each(cells)('$remover, after it ended $how: $next keeps it', async ({ remover, how, next }) => {
    await removers[remover as keyof typeof removers](how, 1);
    world.fault = undefined;
    printed.length = 0;
    expect(world.aws.has('/a')).toBe(true);
    expect(await run(next, app(1, undefined, 'ok'))).toEqual({ exit: 'ok' });
    expect(world.aws.has('/a')).toBe(true);
    // Neither a kill nor a refused create is journaled, so a deploy has nothing to name it by; the
    // destroy that kept it did.
    const silent =
      next === 'deploy without' && (how === 'killed' || remover === 'a destroy that kept it');
    expect(named()).toBe(!silent);
  });
});

describe('whose the child is, and what the next deploy and a destroy may do to it', () => {
  const sigint = (): void => {
    for (const listener of process.listeners('SIGINT').slice(builtin)) (listener as () => void)();
  };
  let builtin = 0;
  beforeEach(() => void (builtin = process.listeners('SIGINT').length));

  /** Stops at the first read of the child, so its create ends before its row is started. */
  function stopBeforeRow(): void {
    const read = world.backend.getState.bind(world.backend);
    let stopped = false;
    vi.spyOn(world.backend, 'getState').mockImplementation(async (name, region, options) => {
      if (name === `${PARENT}~Child` && !stopped && options?.readOnly !== true) {
        stopped = true;
        sigint();
        throw new InterruptedError();
      }
      return read(name, region, options);
    });
  }
  const failsNow = async (deploy: Promise<unknown>): Promise<void> => {
    await expect(deploy).rejects.toThrow();
    vi.mocked(world.backend.getState).mockRestore?.();
    world.fault = undefined;
    world.onWrite = undefined;
  };

  /** `fresh`: nothing there. `row`, `journal`, `proven`: what shows it is the row's. `other`: not its. */
  type Owner = 'fresh' | 'row' | 'journal' | 'proven' | 'other';
  const ARRIVALS: Record<string, [Owner, (depth: Depth) => Promise<unknown>]> = {
    'nothing yet': ['fresh', async () => undefined],
    'failed, made nothing': ['fresh', async (depth) => {
      world.refuse = '/a';
      await failsNow(world.deployApp(app(depth, undefined, 'ok'), { noRollback: true }));
      world.refuse = undefined;
    }],
    'failed': ['row', (depth) => end('failed', depth, undefined)],
    'killed after its row': ['row', (depth) => end('killed', depth, undefined)],
    'finished': ['row', (depth) => world.deployApp(app(depth, undefined, 'ok'))],
    'outputs read failed': ['row', async (depth) => {
      failOutputsRead();
      await failsNow(world.deployApp(app(depth, undefined, 'ok'), { noRollback: true }));
    }],
    'an old cdkd: failed': ['journal', async (depth) => {
      await end('failed', depth, undefined);
      asBefore();
    }],
    'an old cdkd: outputs read failed': ['proven', async (depth) => {
      failOutputsRead();
      await failsNow(world.deployApp(app(depth, undefined, 'ok'), { noRollback: true }));
      asBefore(true);
    }],
    'an old cdkd: killed': ['other', async (depth) => {
      await end('killed', depth, undefined);
      asBefore();
    }],
    'kept by Retain': ['other', (depth) => kept(depth)],
    'kept by Retain, then a create stopped before its row': ['other', async (depth) => {
      await kept(depth);
      stopBeforeRow();
      await failsNow(world.deployApp(app(depth, undefined, 'ok')));
    }],
    'failed, then cdkd orphan': ['other', async (depth) => {
      await end('failed', depth, undefined);
      await orphanRow();
    }],
    'failed, then an old cdkd orphan': ['other', async (depth) => {
      await end('failed', depth, undefined);
      await orphanRow('before');
    }],
    'an old cdkd: failed, then failed, then an old cdkd orphan': ['other', async (depth) => {
      await end('failed', depth, undefined);
      asBefore();
      await end('failed', depth, undefined);
      await orphanRow('before');
    }],
    'an old cdkd: failed, and the journal of its child is gone': ['journal', async (depth) => {
      await end('failed', depth, undefined);
      asBefore();
      for (const key of [...world.s3.objects.keys()]) {
        const leaf = depth === 1 ? '~Child/' : '~Grand/';
        if (key.includes(leaf) && key.endsWith('/rollback-journal.json')) world.s3.objects.delete(key);
      }
    }],
    'force quit, then cdkd orphan': ['other', async (depth) => {
      await end('force quit', depth, undefined);
      await orphanRow();
    }],
    'killed, then cdkd orphan': ['other', async (depth) => {
      await end('killed', depth, undefined);
      await orphanRow();
    }],
    'finished, then cdkd orphan': ['other', async (depth) => {
      await world.deployApp(app(depth, undefined, 'ok'));
      await orphanRow();
    }],
    'an old cdkd: failed, then failed, then cdkd orphan': ['other', async (depth) => {
      await end('failed', depth, undefined);
      asBefore();
      await end('failed', depth, undefined);
      await orphanRow();
    }],
    'an old cdkd: failed, then killed once finished, then cdkd orphan': ['other', async (depth) => {
      await end('failed', depth, undefined);
      asBefore();
      world.fault = undefined;
      const { parent, nested } = app(depth, undefined, 'ok');
      const Later = param('/later', 'one', { DependsOn: 'Child' });
      const more = { parent: { Resources: { ...parent.Resources, Later } }, nested } as unknown as App;
      world.killAfter = (w) => w === 'aws:/later';
      await world.killed(() => world.deployApp(more));
      expect(rowOf(PARENT, 'Child')).toBe('finished');
      world.aws.delete('/later');
      await orphanRow();
    }],
    // Record x journal of the child: these leave an empty record.
    'only its journal names a create, then cdkd orphan': ['other', async (depth) => {
      await journalOnly(depth, undefined);
      await orphanRow();
    }],
    'only its journal names a create, then an old cdkd orphan': ['other', async (depth) => {
      await journalOnly(depth, undefined);
      await orphanRow('before');
    }],
    'its journal holds a pending request, then cdkd orphan': ['other', async (depth) => {
      await journalOnly(depth, undefined);
      pendingInstead();
      await orphanRow();
    }],
    'only its journal names a create, then a destroy that kept it': ['other', async (depth) => {
      await journalOnly(depth, 'Retain');
      await destroy(app(depth, 'Retain', 'ok'));
    }],
    'an old cdkd: failed, then killed before its child changed, then cdkd orphan': ['other', async (depth) => {
      await end('failed', depth, undefined);
      asBefore();
      world.fault = undefined;
      const parentKey = `cdkd/${PARENT}/${REGION}/state.json`;
      world.killAfter = (w) => w === parentKey && rowOf(PARENT, 'Child') === 'creating';
      await world.killed(() => world.deployApp(app(depth, undefined, 'ok')));
      await orphanRow();
    }],
    'rolled back': ['fresh', (depth) => end('rolled back', depth, undefined)],
    'rolled back, then cdkd rollback': ['fresh', async (depth) => {
      await end('rolled back', depth, undefined);
      world.fault = undefined;
      await rollback().catch(() => undefined);
    }],
    'an old cdkd: rolled back': ['fresh', async (depth) => {
      await end('rolled back', depth, undefined);
      asBefore();
    }],
    'failed, then cdkd rollback --revert-failed': ['fresh', async (depth) => {
      await end('failed', depth, undefined);
      world.fault = undefined;
      await rollback({ revertFailed: true });
    }],
    'failed, then destroyed': ['fresh', async (depth) => {
      await end('failed', depth, undefined);
      world.fault = undefined;
      await destroy(app(depth, undefined, 'ok'));
    }],
    'an old cdkd: failed, then killed, then cdkd orphan': ['other', async (depth) => {
      await end('failed', depth, undefined);
      asBefore();
      await end('killed', depth, undefined);
      await orphanRow();
    }],
  };
  /** `/a` is made, and its create then fails: its stack's record is empty, its journal names it. */
  async function journalOnly(depth: Depth, policy: Policy): Promise<void> {
    const create = vi.mocked(world.leaf.create);
    const real = create.getMockImplementation()!;
    create.mockImplementation(async (id, type, props) => {
      const made = await real(id, type, props);
      if (props['Name'] !== '/a') return made;
      const error = new Error('made it, then failed');
      markCreatedBeforeFailure(error, id, type, '/a');
      throw error;
    });
    await failsNow(world.deployApp(app(depth, policy, 'ok'), { noRollback: true }));
    create.mockImplementation(real);
    expect(recordOf(depth === 1 ? `${PARENT}~Child` : `${PARENT}~Child~Grand`)!.resources).toEqual({});
  }
  /** The same create, as a Cloud Control one that timed out. */
  function pendingInstead(): void {
    for (const [key, object] of world.s3.objects) {
      if (!key.endsWith('/rollback-journal.json')) continue;
      const journal = JSON.parse(object.body) as RollbackJournal;
      for (const op of journal.segments.flatMap((s) => s.failedOperations ?? [])) {
        if (op.physicalId !== '/a') continue;
        delete op.physicalId;
        delete op.physicalIdRecoveredFromError;
        op.provisionedBy = 'cc-api';
        op.pendingCloudControlRequest = { requestToken: 'token-1', abandonedAt: Date.now() };
      }
      object.body = JSON.stringify(journal);
    }
  }
  /** Everything of the nested stacks, in AWS and in the state bucket. */
  const ofChild = (from = '~'): unknown => [
    [...world.aws].filter(([name]) => name !== '/p').sort(),
    [...world.s3.objects].filter(([k]) => k.includes(from)).map(([k, o]) => [k, o.body]).sort(),
  ];
  /** A finished child whose row a Retain policy dropped. */
  async function kept(depth: Depth): Promise<void> {
    await world.deployApp(app(depth, undefined, 'ok'));
    const key = `cdkd/${PARENT}/${REGION}/state.json`;
    const state = JSON.parse(world.s3.body(key)!) as StackState;
    delete state.resources['Child'];
    world.s3.objects.get(key)!.body = JSON.stringify(state);
  }

  const RESULTS = [
    'ok',
    'its child fails',
    'a sibling fails',
    'its outputs read fails',
    'stopped before its row',
    'stopped after its row',
  ] as const;
  type Result = (typeof RESULTS)[number];

  /** The app with `/w` last in the leaf, so the leaf always has one more change to make. */
  function nextApp(depth: Depth, result: Result): App {
    const next = app(depth, undefined, 'ok');
    const leaf = {
      Resources: {
        A: param('/a', 'one'),
        X: param('/x', 'next', { DependsOn: 'A' }),
        W: param('/w', result === 'its child fails' ? 'bad' : 'one', { DependsOn: 'X' }),
      },
    };
    const file = world.file(depth === 1 ? 'child' : 'grand', leaf);
    const Z = param('/z', 'bad', { DependsOn: 'Child' });
    const { Child, ...rest } = next.parent.Resources as Record<string, { Properties: object }>;
    const moved = { ...Child!, Properties: { TemplateURL: 'https://s3.amazonaws.com/a/next.json' } };
    if (depth === 2) {
      const grand = {
        Type: NESTED,
        Properties: { TemplateURL: 'https://s3.amazonaws.com/a/next-grand.json' },
        Metadata: { 'aws:asset:path': 'grand.json' },
      };
      world.file('child', { Resources: { Grand: grand } });
    }
    return {
      parent: {
        Resources: { ...rest, Child: moved, ...(result === 'a sibling fails' && { Z }) },
      } as unknown as CloudFormationTemplate,
      nested: depth === 1 ? { Child: file } : next.nested,
    };
  }

  async function deployNext(depth: Depth, result: Result): Promise<'ok' | 'fails'> {
    if (result === 'its child fails' || result === 'a sibling fails') world.fault = 'refused';
    if (result === 'its outputs read fails') failOutputsRead('/w');
    if (result === 'stopped before its row') stopBeforeRow();
    if (result === 'stopped after its row') {
      world.onWrite = (w) => {
        if (w !== 'aws:/x') return;
        world.onWrite = undefined;
        sigint();
      };
    }
    const outcome = await world.deployApp(nextApp(depth, result)).then(
      () => 'ok' as const,
      () => 'fails' as const
    );
    vi.restoreAllMocks();
    world.fault = undefined;
    world.onWrite = undefined;
    return outcome;
  }

  /** After the deploy: its exit, `/a` and the row. After the destroy: whether `/a` is left, named. */
  function expected(arrival: string, result: Result) {
    const owner = ARRIVALS[arrival]![0];
    const then = (a: boolean, row: Cell['row'], left = false) => ({
      exit: result === 'ok' ? 'ok' : 'fails',
      a,
      row,
      left,
      named: left,
    });
    if (owner === 'other') return { ...then(true, 'none', true), exit: 'fails' };
    if (result === 'ok') return then(true, 'finished');
    if (owner === 'row') return then(true, arrival === 'finished' ? 'finished' : 'creating');
    if (result === 'stopped after its row') return then(true, 'creating');
    // The rollback deletes what this deploy created: a finished create, or a child that was empty.
    if (owner === 'fresh' || result === 'a sibling fails') return then(false, 'none');
    if (result === 'stopped before its row') return then(true, 'none', owner === 'journal');
    return then(true, 'creating');
  }

  const cells = Object.keys(ARRIVALS).flatMap((arrival) =>
    ([1, 2] as const).flatMap((depth) => RESULTS.map((result) => ({ arrival, depth, result })))
  );
  it.each(cells)('$arrival, depth $depth; the next deploy: $result', async ({ arrival, depth, result }) => {
    await ARRIVALS[arrival]![1](depth);
    world.fault = undefined;
    const refused = ARRIVALS[arrival]![0] === 'other';
    // Nothing in the child names that grandchild, so only the create of the grandchild is refused.
    const from = arrival === 'an old cdkd: killed' && depth === 2 ? '~Grand' : '~';
    const before = ofChild(from);
    if (refused) expect(world.aws.has('/a')).toBe(true);
    const exit = await deployNext(depth, result);
    if (refused) expect(ofChild(from)).toEqual(before);
    if (exit === 'ok') {
      expect([world.aws.get('/x'), world.aws.get('/w')]).toEqual(['next', 'one']);
      const leaf = recordOf(depth === 1 ? `${PARENT}~Child` : `${PARENT}~Child~Grand`)!;
      expect(Object.keys(leaf.resources).sort()).toEqual(['A', 'W', 'X']);
    }
    const after = { exit, a: world.aws.has('/a'), row: rowOf(PARENT, 'Child') };
    // What this version journals names the child, or proves nothing was made.
    const journal = await world.backend.loadRollbackJournal(PARENT, REGION);
    const bare = (journal?.segments ?? [])
      .flatMap((s) => s.failedOperations ?? [])
      .filter((op) => op.resourceType === NESTED && op.changeType === 'CREATE' && !op.physicalId);
    if (!arrival.startsWith('an old cdkd')) expect(bare).toEqual([]);
    printed.length = 0;
    await destroy(nextApp(depth, 'ok'));
    expect({ ...after, left: world.aws.has('/a'), named: named() }).toEqual(
      expected(arrival, result)
    );
    if (refused) expect(ofChild(from)).toEqual(before);
    if (!world.aws.has('/a')) expect([[...world.aws.keys()], records()]).toEqual([[], []]);
  });

  describe('a create over an empty record whose journal holds', () => {
    const op = { logicalId: 'A', changeType: 'CREATE', resourceType: 'AWS::SSM::Parameter' };
    const nested = { logicalId: 'Grand', changeType: 'CREATE', resourceType: NESTED };
    const pendingCloudControlRequest = { requestToken: 't', abandonedAt: 1 };
    const failed = (one: object, extra: object = {}) => ({ operations: [], failedOperations: [one], ...extra });
    const proven = { ...op, physicalId: '/a', physicalIdRecoveredFromError: true };
    /** The segments, whether a grandchild holds something, and whether they hold it back. */
    const HELD: Record<string, [object[], boolean, boolean]> = {
      'nothing': [[], false, false],
      'a failed create with no id': [[failed(op)], false, false],
      'a failed create whose row is gone': [[failed({ ...op, physicalId: '/a' })], false, false],
      'a finished create that was rolled back': [[{ operations: [{ ...op, physicalId: '/a' }] }], false, false],
      'a proven create': [[failed(proven)], false, true],
      'a proven create, superseded': [[failed(proven, { supersededLogicalIds: ['A'] })], false, false],
      'a proven create, made again later': [
        [failed(proven), { operations: [{ ...op, physicalId: '/a' }] }], false, false,
      ],
      'a pending create': [[failed({ ...op, pendingCloudControlRequest })], false, true],
      'an old nested create, nothing below': [[failed(nested)], false, false],
      'an old nested create, a grandchild below': [[failed(nested)], true, true],
      'an old nested create, superseded': [
        [failed(nested, { supersededLogicalIds: ['Grand'] })], true, false,
      ],
      'a nested create whose row is gone': [[failed({ ...nested, physicalId: 'arn:x' })], true, false],
    };
    const LICENCES = { none: undefined, old: {}, named: { physicalId: 'arn:x' } } as const;
    const held = Object.keys(HELD).flatMap((holds) =>
      (['none', 'old', 'named'] as const).map((licence) => ({ holds, licence }))
    );
    it.each(held)('$holds; the journal of the parent: $licence', async ({ holds, licence }) => {
      const [segments, below, holdsBack] = HELD[holds]!;
      const journal = (list: object[]) =>
        ({ segments: list.map((s, i) => ({ timestamp: i + 1, reason: 'no-rollback-failure', ...s })) }) as unknown as RollbackJournal;
      const load = vi.spyOn(world.backend, 'loadRollbackJournal').mockImplementation(async (name) => {
        const by = LICENCES[licence];
        if (name !== PARENT || by === undefined) return null;
        return journal([failed({ ...nested, logicalId: 'Child', ...by })]);
      });
      const grand = { resources: { A: {} }, outputs: {}, parentStack: `${PARENT}~Child`, parentRegion: REGION };
      vi.spyOn(world.backend, 'getState').mockResolvedValue(
        (below ? { state: grand, etag: 'e' } : null) as never
      );
      const ctx = { stateBackend: world.backend, parentStackName: PARENT, parentRegion: REGION };
      const empty = { resources: {}, outputs: {} } as unknown as StackState;
      const childJournal = journal(segments);
      const copy = structuredClone(childJournal);
      const verdict = await refuseKeptChildRecord(ctx, 'Child', `${PARENT}~Child`, empty, childJournal).then(
        () => 'created',
        (error: Error) => error.message
      );
      if (holdsBack && licence !== 'old') {
        expect(verdict).toContain('the rollback journal of Parent~Child already holds resources');
      } else expect(verdict).toBe('created');
      expect(childJournal).toEqual(copy);
      if (!holdsBack) expect(load.mock.calls.filter(([name]) => name === PARENT)).toEqual([]);
    });
  });

  it('judges the journal of the child with the one read its deploy makes, slow or failed', async () => {
    const key = `cdkd/${PARENT}~Child/${REGION}/rollback-journal.json`;
    const seen: number[] = [];
    world.onWrite = (w) => void (w === 'aws:/a' && seen.push(world.gets.filter((k) => k === key).length));
    await world.deployApp(app(1, undefined, 'ok'));
    expect(seen).toEqual([1]);
    world.onWrite = undefined;
    await destroy(app(1, undefined, 'ok'));

    await journalOnly(1, undefined);
    await orphanRow();
    const load = world.backend.loadRollbackJournal.bind(world.backend);
    const spy = vi.spyOn(world.backend, 'loadRollbackJournal').mockImplementation(async (name, region) => {
      if (name === `${PARENT}~Child`) await new Promise((resolve) => setTimeout(resolve, 30));
      return load(name, region);
    });
    printed.length = 0;
    await expect(world.deployApp(app(1, undefined, 'ok'))).rejects.toThrow();
    expect(printed.join('\n')).toContain('already holds resources');
    // The refusal prints the command that drops the record, and that is enough.
    const kept = new Map(world.s3.objects);
    await world.backend.deleteState(`${PARENT}~Child`, REGION);
    spy.mockImplementation(load);
    await world.deployApp(app(1, undefined, 'ok'));
    world.s3.objects.clear();
    for (const [k, o] of kept) world.s3.objects.set(k, o);
    spy.mockImplementation(async (name, region) => {
      if (name === `${PARENT}~Child`) throw new Error('journal unreadable');
      return load(name, region);
    });
    printed.length = 0;
    await expect(world.deployApp(app(1, undefined, 'ok'))).rejects.toThrow();
    expect(printed.join('\n')).not.toContain('already holds resources');
    expect(printed.join('\n')).toContain('could not be read');
  });

  describe('a create whose child has an unreadable journal', () => {
    const CHILD = `${PARENT}~Child`;
    /** The journal of the child cannot be read by the next deploy. */
    async function deployUnread(depth: Depth, noRollback = true): Promise<'ok' | string> {
      const load = world.backend.loadRollbackJournal.bind(world.backend);
      const spy = vi.spyOn(world.backend, 'loadRollbackJournal').mockImplementation(async (name, region) => {
        if (name === (depth === 1 ? CHILD : `${CHILD}~Grand`)) throw new Error('SlowDown');
        return load(name, region);
      });
      printed.length = 0;
      const outcome = await world.deployApp(app(depth, undefined, 'ok'), { noRollback }).then(
        () => 'ok',
        () => printed.join('\n')
      );
      spy.mockRestore();
      return outcome;
    }
    const REFUSED = `the rollback journal of ${CHILD} could not be read (SlowDown), so cdkd cannot tell`;

    it.each([
      ['a pending request', true, 'destroy'],
      ['a pending request', true, 'state destroy'],
      ['a proven create', false, 'destroy'],
      ['a proven create', false, 'state destroy'],
    ] as const)('orphaned with %s (%s): refused, and a later %s keeps it', async (_n, pending, next) => {
      await journalOnly(1, undefined);
      if (pending) pendingInstead();
      await orphanRow();
      const before = ofChild();
      const said = await deployUnread(1);
      expect(said).toContain(REFUSED);
      expect(said).toContain("cdkd state orphan 'Parent~Child' --stack-region");
      expect(said).toContain("cdkd state destroy 'Parent~Child' --stack-region");
      expect(rowOf(PARENT, 'Child')).toBe('none');
      await run(next, app(1, undefined, 'ok'));
      expect(world.aws.has('/a')).toBe(true);
      expect(ofChild()).toEqual(before);
    });

    it.each([
      ['an access key', 'AWS::IAM::AccessKey', 'Never delete the journal'],
      ['no access key', 'AWS::SSM::Parameter', REFUSED.split(' (')[0]!],
    ] as const)('malformed, naming %s: never advises removing it', async (_n, type, expected) => {
      await journalOnly(1, undefined);
      await orphanRow();
      const key = `cdkd/${CHILD}/${REGION}/rollback-journal.json`;
      const whole = JSON.parse(world.s3.body(key)!) as object;
      const body = JSON.stringify({ ...whole, segments: [{ operations: type }] });
      world.s3.objects.get(key)!.body = body;
      printed.length = 0;
      await expect(world.deployApp(app(1, undefined, 'ok'))).rejects.toThrow();
      const said = printed.join('\n');
      expect(said).toContain(expected);
      expect(said).not.toContain('to discard it');
      expect(rowOf(PARENT, 'Child')).toBe('none');
      expect(world.s3.body(key)).toBe(body);
      expect(world.aws.has('/a')).toBe(true);
    });

    it('unreadable once, over a child that holds nothing: the re-run works', async () => {
      await ARRIVALS['rolled back']![1](1);
      world.fault = undefined;
      expect(recordOf(CHILD)?.resources).toEqual({});
      expect(await deployUnread(1)).toContain(REFUSED);
      expect(rowOf(PARENT, 'Child')).toBe('none');
      await world.deployApp(app(1, undefined, 'ok'));
      expect(rowOf(PARENT, 'Child')).toBe('finished');
    });

    it('licensed by the journal of the parent: goes on', async () => {
      await ARRIVALS['an old cdkd: failed']![1](1);
      world.fault = undefined;
      const key = `cdkd/${CHILD}/${REGION}/state.json`;
      const state = JSON.parse(world.s3.body(key)!) as StackState;
      world.s3.objects.get(key)!.body = JSON.stringify({ ...state, resources: {}, outputs: {} });
      expect(await deployUnread(1)).not.toContain('cannot tell');
    });

    it.each([1, 2] as const)('no record: goes on, depth %s', async (depth) => {
      expect(await deployUnread(depth)).not.toContain('cannot tell');
      expect(world.aws.has('/x')).toBe(true);
    });
  });

  it.each(['failed', 'force quit', 'finished'] as const)(
    '%s, then cdkd orphan: neither rollback deletes it',
    async (how) => {
      await ARRIVALS[how === 'finished' ? how : `${how}, then cdkd orphan`]![1](1);
      if (how === 'finished') await orphanRow();
      world.fault = undefined;
      await rollback().catch(() => undefined);
      await rollback({ revertFailed: true }).catch(() => undefined);
      expect(world.aws.has('/a')).toBe(true);
    }
  );
});

describe('the commands a failed deploy offers', () => {
  const offered = (): string => printed.join('\n').split(/Partial state (?:has been )?saved/).at(-1)!;

  it.each([1, 2] as const)('no rollback when it left nothing to roll back, depth %s', async (depth) => {
    await world.deployApp(without());
    world.refuse = '/a';
    printed.length = 0;
    await expect(world.deployApp(app(depth, undefined, 'ok'), { noRollback: true })).rejects.toThrow();
    expect(offered()).toContain('Resume or clean up with one of');
    expect(offered()).toContain('cdkd destroy');
    expect(offered()).not.toContain('cdkd rollback');
    expect(await world.backend.loadRollbackJournal(PARENT, REGION)).toBeNull();
  });

  it.each([false, true])('interrupted with nothing more made, an older journal: %s', async (older) => {
    if (older) {
      world.refuse = '/a';
      const failing = world.deployApp(app(1, undefined, 'ok'), { noRollback: true });
      await expect(failing).rejects.toThrow();
      world.refuse = undefined;
    } else await world.deployApp(without());
    const builtin = process.listeners('SIGINT').length;
    const read = world.backend.getState.bind(world.backend);
    vi.spyOn(world.backend, 'getState').mockImplementation(async (name, region, options) => {
      if (name !== `${PARENT}~Child`) return read(name, region, options);
      for (const listener of process.listeners('SIGINT').slice(builtin)) (listener as () => void)();
      throw new InterruptedError();
    });
    printed.length = 0;
    await expect(world.deployApp(app(1, undefined, 'ok'))).rejects.toThrow();
    expect(offered()).toContain(older ? 'Resume, revert, or clean' : 'Resume or clean up with one of');
    expect(offered().includes('cdkd rollback')).toBe(older);
  });

  it('a rollback when the journal could not be read', async () => {
    await world.deployApp(without());
    vi.spyOn(world.backend, 'loadRollbackJournal').mockRejectedValue(new Error('unreadable'));
    world.refuse = '/a';
    printed.length = 0;
    await expect(world.deployApp(app(1, undefined, 'ok'), { noRollback: true })).rejects.toThrow();
    expect(offered()).toContain('cdkd rollback Parent');
  });

  it('a rollback from a nested stack, which cannot tell what its parent journals', async () => {
    const builtin = process.listeners('SIGINT').length;
    const create = vi.mocked(world.leaf.create);
    const real = create.getMockImplementation()!;
    create.mockImplementation(async (id, type, props) => {
      if (props['Name'] !== '/a') return real(id, type, props);
      for (const listener of process.listeners('SIGINT').slice(builtin)) (listener as () => void)();
      throw new InterruptedError();
    });
    printed.length = 0;
    await expect(world.deployApp(app(1, undefined, 'ok'))).rejects.toThrow();
    create.mockImplementation(real);
    const nested = printed.join('\n').split('This is a nested stack: recover it')[1]!;
    expect(nested.split('cdkd destroy')[0]).toContain('cdkd rollback Parent');
  });

  it.each([1, 2] as const)('a rollback when it left something, now or before, depth %s', async (depth) => {
    for (const _run of ['made /p', 'made nothing more']) {
      world.refuse = '/a';
      printed.length = 0;
      await expect(world.deployApp(app(depth, undefined, 'ok'), { noRollback: true })).rejects.toThrow();
      expect(offered()).toContain('Resume, revert, or clean up with one of');
      expect(offered()).toContain('cdkd rollback Parent');
    }
  });
});

describe('what records and removes the row', () => {
  const childRow = (state: StackState): boolean =>
    state.resources['Child']?.properties[CHILD_RECORD_CHANGED_KEY] === 'creating';

  function failRowSaves(times: number): void {
    const save = world.backend.saveState.bind(world.backend);
    let left = times;
    vi.spyOn(world.backend, 'saveState').mockImplementation(async (name, region, state, options) => {
      if (name === PARENT && childRow(state) && left-- > 0) throw new Error('SlowDown');
      return save(name, region, state, options);
    });
  }

  it('a row save that fails once is sent again before the child changes anything', async () => {
    failRowSaves(1);
    const seen: string[] = [];
    world.onWrite = (w) => void (w === 'aws:/a' && seen.push(rowOf(PARENT, 'Child')));
    await world.deployApp(app(1, undefined, 'ok'));
    expect(seen).toEqual(['creating']);
    expect(rowOf(PARENT, 'Child')).toBe('finished');
  });

  it.each([1, 2] as const)('a row save that never lands fails the create first, depth %s', async (depth) => {
    failRowSaves(Number.POSITIVE_INFINITY);
    const same = app(depth, undefined, 'ok');
    await expect(world.deployApp(same, { noRollback: true })).rejects.toThrow();
    expect(printed.join('\n')).toContain('SlowDown');
    expect([...world.aws.keys()]).toEqual(['/p']);
    expect(records()).toEqual([PARENT]);
    expect(rowOf(PARENT, 'Child')).toBe('none');
    vi.restoreAllMocks();
    await world.deployApp(same);
    expect(rowOf(PARENT, 'Child')).toBe('finished');
  });

  /** A child that changes no resource, and still saves its record for its output. */
  const onlyOutputs = (): App => ({
    ...app(1, undefined, 'ok'),
    nested: {
      Child: world.file('child', {
        Conditions: { No: { 'Fn::Equals': ['a', 'b'] } },
        Resources: { A: param('/a', 'one', { Condition: 'No' }) },
        Outputs: { O: { Value: 'v' } },
      }),
    },
  });

  it('nor does a child with no resource to change save its record then', async () => {
    failRowSaves(Number.POSITIVE_INFINITY);
    await expect(world.deployApp(onlyOutputs(), { noRollback: true })).rejects.toThrow();
    expect(records()).toEqual([PARENT]);
    vi.restoreAllMocks();
    await world.deployApp(onlyOutputs());
    expect(records()).toEqual([PARENT, `${PARENT}~Child`]);
    expect(rowOf(PARENT, 'Child')).toBe('finished');
  });

  it('a dry run writes nothing', async () => {
    const puts: string[] = [];
    world.onWrite = (w) => void puts.push(w);
    await world.deployApp(onlyOutputs(), { dryRun: true });
    await world.deployApp(app(1, undefined, 'ok'), { dryRun: true });
    expect(puts).toEqual([]);
  });

  it.each([true, false])('a create that timed out keeps the row while its child may still write, no rollback: %s', async (noRollback) => {
    const create = vi.mocked(world.leaf.create);
    const real = create.getMockImplementation()!;
    let finished: Promise<unknown> | undefined;
    create.mockImplementation((id, type, props) => {
      if (props['Name'] !== '/a') return real(id, type, props);
      finished = new Promise((resolve) => setTimeout(resolve, 200));
      return finished.then(() => real(id, type, props));
    });
    const same = app(1, undefined, 'ok');
    const options = {
      noRollback,
      resourceWarnAfterByType: { [NESTED]: 10 },
      resourceTimeoutByType: { [NESTED]: 50 },
    };
    await expect(world.deployApp(same, options)).rejects.toThrow(/Child/);
    expect(world.aws.has('/a')).toBe(false);
    expect(rowOf(PARENT, 'Child')).toBe('creating');
    await finished;
    if (noRollback) {
      await vi.waitFor(() => expect(recordOf(`${PARENT}~Child`)?.resources['A']).toBeDefined());
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    await destroy(same);
    expect([[...world.aws.keys()], records()]).toEqual([[], []]);
  });

  it('stays while only the journal of the child names what it made', async () => {
    const create = vi.mocked(world.leaf.create);
    const real = create.getMockImplementation()!;
    create.mockImplementation(async (id, type, props) => {
      const made = await real(id, type, props);
      if (props['Name'] !== '/a') return made;
      const error = new Error('made it, then failed');
      markCreatedBeforeFailure(error, id, type, '/a');
      throw error;
    });
    const same = app(1, undefined, 'ok');
    await expect(world.deployApp(same, { noRollback: true })).rejects.toThrow();
    expect(recordOf(`${PARENT}~Child`)?.resources ?? {}).toEqual({});
    expect(world.aws.has('/a')).toBe(true);
    expect(rowOf(PARENT, 'Child')).toBe('creating');
    printed.length = 0;
    await destroy(same).catch(() => undefined);
    // Its journal entry has no identity, so the destroy leaves it and says so.
    expect(printed.join('\n')).toContain('it created /a before failing');
  });

  it('stays when the record of its child cannot be read', async () => {
    const read = world.backend.getState.bind(world.backend);
    vi.spyOn(world.backend, 'getState').mockImplementation(async (name, region, options) => {
      if (name === `${PARENT}~Child` && options?.readOnly) throw new Error('AccessDenied');
      return read(name, region, options);
    });
    world.refuse = '/a';
    await expect(world.deployApp(app(1, undefined, 'ok'), { noRollback: true })).rejects.toThrow();
    expect(rowOf(PARENT, 'Child')).toBe('creating');
  });

  it('goes when the child made nothing', async () => {
    world.refuse = '/a';
    await expect(world.deployApp(app(1, undefined, 'ok'), { noRollback: true })).rejects.toThrow();
    expect(rowOf(PARENT, 'Child')).toBe('none');
  });

  it.each([
    [undefined, []],
    ['RetainExceptOnCreate', []],
    ['Retain', ['/a', '/x']],
  ] as const)('a rollback of a create whose outputs read failed, %s', async (policy, left) => {
    failOutputsRead();
    await expect(world.deployApp(app(1, policy, 'ok'))).rejects.toThrow();
    expect([...world.aws.keys()].sort()).toEqual([...left]);
    expect(rowOf(PARENT, 'Child')).toBe('none');
    expect(named()).toBe(policy === 'Retain');
  });

  it('under --no-rollback that create keeps the row, and a destroy deletes the child', async () => {
    failOutputsRead();
    const same = app(1, undefined, 'ok');
    await expect(world.deployApp(same, { noRollback: true })).rejects.toThrow();
    expect(rowOf(PARENT, 'Child')).toBe('creating');
    await destroy(same);
    expect([[...world.aws.keys()], records()]).toEqual([[], []]);
  });

  it('a create over an old leftover that changed nothing journals no create', async () => {
    await end('failed', 1, undefined);
    asBefore();
    world.fault = undefined;
    // Neither try lands, so the child stops first; a later save of the parent does.
    failRowSaves(2);
    await expect(
      world.deployApp(app(1, undefined, 'ok'), { noRollback: true })
    ).rejects.toThrow();
    expect(rowOf(PARENT, 'Child')).toBe('creating');
    const journal = await world.backend.loadRollbackJournal(PARENT, REGION);
    const ops = (journal?.segments ?? []).flatMap((s) => s.failedOperations ?? []);
    expect(ops.filter((op) => op.logicalId === 'Child' && op.physicalId !== undefined)).toEqual([]);
  });

  it('a destroy deletes the child before what its row depends on', async () => {
    await end('killed', 1, undefined);
    await destroy(app(1, undefined, 'ok'));
    expect(world.writes.filter((w) => w.startsWith('-'))).toEqual(['-/a', '-/p']);
  });

  it('two nested stacks that fail at the same time each keep their row', async () => {
    const one = app(1, undefined, 'ok');
    const inner = { Resources: { B: param('/b', 'one'), Y: param('/y', 'bad', { DependsOn: 'B' }) } };
    const Other = {
      Type: NESTED,
      Properties: { TemplateURL: 'https://s3.amazonaws.com/a/other.json' },
      DependsOn: 'P',
    };
    const same = {
      parent: { Resources: { ...app(1, undefined, 'bad').parent.Resources, Other } },
      nested: { ...one.nested, Other: world.file('other', inner) },
    } as unknown as App;
    world.fault = 'refused';
    await expect(world.deployApp(same, { noRollback: true, concurrency: 4 })).rejects.toThrow();
    world.fault = undefined;
    const kids = ['Child', 'Other'].filter((id) => rowOf(PARENT, id) === 'creating');
    // The second may stop before it made anything; then nothing of it is left either.
    expect(kids.length).toBeGreaterThan(0);
    expect(records()).toEqual([PARENT, ...kids.map((id) => `${PARENT}~${id}`)]);
    await destroy(same);
    expect([[...world.aws.keys()], records()]).toEqual([[], []]);
  });
});

describe('a NoEcho parameter of an unfinished nested stack', () => {
  it.each([
    ['the child', 1, 'bad'],
    ['the grandchild', 2, 'bad'],
    ['a finished grandchild', 2, 'ok'],
  ] as const)('is never replaced by its Default at a delete of %s', async (_n, depth, x) => {
    const Parameters = { S: { Type: 'String', NoEcho: true, Default: 'the-default' } };
    const C = {
      Type: 'Custom::Thing',
      Properties: {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f',
        Name: '/c',
        Value: { Ref: 'S' },
      },
    };
    const X = param('/x', x, { DependsOn: 'C' });
    const Y = param('/y', 'bad', { DependsOn: 'Grand' });
    const row = (name: string, S: unknown) => ({
      Type: NESTED,
      Properties: { TemplateURL: `https://s3.amazonaws.com/a/${name}.json`, Parameters: { S } },
      Metadata: { 'aws:asset:path': `${name}.json` },
    });
    const leaf = world.file('leaf', { Parameters, Resources: { C, X } });
    const middle = world.file('middle', { Parameters, Resources: { Grand: row('leaf', { Ref: 'S' }), Y } });
    const same = {
      parent: { Resources: { Child: row(depth === 1 ? 'leaf' : 'middle', 'what-was-sent') } },
      nested: { Child: depth === 1 ? leaf : middle },
    } as unknown as App;
    world.fault = 'refused';
    await expect(world.deployApp(same, { noRollback: true })).rejects.toThrow();
    world.fault = undefined;
    expect(world.aws.get('/c')).toBe('what-was-sent');
    printed.length = 0;
    await destroy(same).catch(() => undefined);
    // Still masked, with no value for it: the custom resource provider then leaves it in place.
    const calls = vi.mocked(world.leaf.delete).mock.calls.filter((call) => call[0] === 'C');
    expect(calls.map((call) => call[3]?.['Value'])).toEqual(['***']);
    expect(calls.map((call) => call[4]?.noEchoDeleteValues?.leaves ?? [])).toEqual([[]]);
    expect(printed.join('\n')).not.toContain('what-was-sent');
  });
});

describe('the gates of a deploy and a diff over an unfinished row', () => {
  it('--json and --fail-on report the delete of a row the app dropped', async () => {
    await end('killed', 1, undefined);
    const tree = await diffTree(without());
    expect(treeHasChanges(tree)).toBe(true);
    expect(treeDestructiveChanges(tree).map((c) => c.logicalId)).toContain('Child');
    const json = JSON.parse(JSON.stringify(diffTreeToJson(tree))) as {
      changes: Array<{ logicalId: string; changeType: string }>;
    };
    expect(json.changes.map((c) => `${c.changeType} ${c.logicalId}`)).toContain('DELETE Child');
    expect(JSON.stringify(json)).not.toContain(CHILD_RECORD_CHANGED_KEY);
  });

  it('--json and --fail-on report the deploy that would finish it', async () => {
    await end('killed', 1, undefined);
    const tree = await diffTree(app(1, undefined, 'ok'));
    expect(treeHasChanges(tree)).toBe(true);
    expect(treeDestructiveChanges(tree)).toEqual([]);
    expect(JSON.stringify(diffTreeToJson(tree))).not.toContain(CHILD_RECORD_CHANGED_KEY);
  });

  it('--require-approval asks before a deploy deletes it, and a no changes nothing', async () => {
    await end('killed', 1, undefined);
    const approveDeployment = vi.fn(async () => false);
    const deploy = world.deployApp(without(), { requireApproval: 'any-change', approveDeployment });
    await expect(deploy).rejects.toThrow();
    expect(approveDeployment).toHaveBeenCalled();
    expect(JSON.stringify(approveDeployment.mock.calls)).toContain('Child');
    expect(world.aws.has('/a')).toBe(true);
    expect(rowOf(PARENT, 'Child')).toBe('creating');
  });

  it('a diff of a stack with no state, or no nested stack, reads nothing more', async () => {
    const reads = (): string[] => world.gets.filter((k) => k.endsWith('/rollback-journal.json'));
    await diffRows(app(1, undefined, 'ok'));
    expect(reads()).toEqual([]);
    await world.deployApp(without());
    world.gets.length = 0;
    await diffRows(without());
    expect(reads().length).toBeLessThanOrEqual(1);
    expect(world.gets.filter((k) => k.includes('~'))).toEqual([]);
  });
});

describe('the printed cdkd state destroy command', () => {
  afterEach(() => setPasteableRunFlags({}));

  it('carries the flags of this run', () => {
    buildProgram();
    setPasteableRunFlags({ profile: 'dev', stateBucket: 'my-bucket', statePrefix: 'team' });
    expect(destroyChildSentence('P~Child', 'eu-west-1')).toBe(
      "To delete its resources, run: cdkd state destroy 'P~Child' --stack-region eu-west-1 " +
        '--profile dev --state-bucket my-bucket --state-prefix team'
    );
  });

  it('says why it cannot name the stack', () => {
    expect(destroyChildSentence('P;x~Child', 'eu-west-1')).toMatch(
      /^This nested stack's name is not a plain identifier.* To delete its resources, run: .*<stack>/s
    );
  });
});
