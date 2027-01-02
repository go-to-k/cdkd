import { readFileSync } from 'node:fs';
import { describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { FOREIGN_HOLDER } from '../../../scripts/held-key-creates.js';
import {
  type AppStackRef,
  AppStackRecords,
  savedStackRefs,
  withAppStackRecords,
} from '../../../src/deployment/app-stack-records.js';
import { NestedCleanupQueue, withNestedCleanupQueue } from '../../../src/deployment/nested-cleanup-scope.js';
import { leavingSharedIds } from '../../../src/deployment/same-id-holder.js';
import { treeRecordsFor } from '../../../src/deployment/stack-tree-records.js';
import { ADOPTED_ACROSS_STACKS_TYPES } from '../../../src/deployment/shared-id-types.js';
import {
  deployStackRecordsView,
  destroyStackRecordsView,
  getStackRecords,
  type InFlightWrite,
  replayStackRecordsView,
  type StackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import { isAlreadyDeletedFailure } from '../../../src/deployment/already-deleted.js';
import { StateError } from '../../../src/utils/error-handler.js';
import { PARENT_SLOT_TYPES } from '../../../src/provisioning/cloud-control/parent-slot.js';
import {
  type NestedStackProviderContext,
  withNestedStackContext,
} from '../../../src/provisioning/nested-stack-context.js';
import { membersHeldBySurvivors } from '../../../src/provisioning/surviving-holders.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const ENTRY = 'AWS::EC2::NetworkAclEntry';
const ID = 'acl-1|100|false';
const EAST = 'us-east-1';
type Bag = Record<string, ResourceState>;

const record = (resourceType: string, physicalId: string, properties = {}): ResourceState =>
  ({ resourceType, physicalId, properties, attributes: {}, dependencies: [] }) as ResourceState;
const row = (name: string): ResourceState => record('AWS::CloudFormation::Stack', `arn:cdkd:${name}`);
const moved: Bag = { Moved: record(ENTRY, ID) };
const ref = (stackName: string, region = EAST): AppStackRef => ({ stackName, region });
const deploying = (after: Bag, before: Bag): StackRecordsView =>
  deployStackRecordsView(after, before, new Set(Object.keys(before).filter((id) => !(id in after))));
const treeOf = (views: Record<string, StackRecordsView>): NestedCleanupQueue => {
  const queue = new NestedCleanupQueue();
  for (const [name, view] of Object.entries(views)) queue.tree.views.set(name, view);
  return queue;
};

function appOf(refs: AppStackRef[], saved: Record<string, Bag | Error>) {
  const read: string[] = [];
  const getState = vi.fn(async (name: string, region: string) => {
    read.push(`${name}@${region}`);
    const resources = saved[`${name}@${region}`] ?? (region === EAST ? saved[name] : undefined);
    if (resources instanceof Error) throw resources;
    return resources === undefined ? null : { state: { resources }, etag: 'e' };
  });
  const app = new AppStackRecords(() => refs, { getState } as never);
  return { app, read, getState };
}

interface From {
  readonly app: ReturnType<typeof appOf>;
  readonly stack: string;
  readonly view: StackRecordsView;
  readonly queue?: NestedCleanupQueue;
  readonly type?: string;
  readonly id?: string;
  readonly provisionedBy?: 'cc-api' | 'sdk';
  readonly remove?: () => Promise<void>;
}

const inStack = <T>({ app, stack, view, queue }: From, run: () => Promise<T>): Promise<T> => {
  const context = { parentStackName: stack, parentRegion: EAST, stateBackend: { getState: app.getState } };
  const bound = (): Promise<T> =>
    withNestedStackContext(context as unknown as NestedStackProviderContext, () =>
      withStackRecords(view, run)
    );
  return withAppStackRecords(app.app, () =>
    queue === undefined ? bound() : withNestedCleanupQueue(queue, bound)
  );
};

async function sends(from: From): Promise<boolean> {
  const remove = vi.fn(from.remove ?? (() => Promise.resolve()));
  const provider = { delete: remove } as unknown as ResourceProvider;
  const copy = from.provisionedBy === undefined ? {} : { provisionedBy: from.provisionedBy };
  await inStack(from, () =>
    leavingSharedIds(provider, copy).delete('Moved', from.id ?? ID, from.type ?? ENTRY, { NetworkAclId: 'acl-1' })
  );
  return remove.mock.calls.length > 0;
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

describe('an object two top-level stacks of one app name (#9983)', () => {
  const refs = [ref('A'), ref('B')];
  const removing = deploying({}, moved);

  it('is left when the other stack, deployed in this run, took it over', async () => {
    const app = appOf(refs, {});
    app.app.started(ref('B'), treeOf({ B: deploying(moved, {}) }).tree);
    app.app.finished(ref('B'));
    expect(await sends({ app, stack: 'A', view: removing })).toBe(false);
    expect(app.read).toEqual([]);
  });

  it('is left when the other stack took it over in an earlier run', async () => {
    const app = appOf(refs, { B: moved });
    expect(await sends({ app, stack: 'A', view: removing })).toBe(false);
  });

  it('is left at any depth of the other stack, saved or running', async () => {
    const saved = appOf(refs, { B: { C: row('B~C') }, 'B~C': { G: row('B~C~G') }, 'B~C~G': moved });
    expect(await sends({ app: saved, stack: 'A', view: removing })).toBe(false);
    const running = appOf(refs, {});
    running.app.started(ref('B'), treeOf({ B: deploying({}, {}), 'B~C': deploying(moved, {}) }).tree);
    expect(await sends({ app: running, stack: 'A', view: removing })).toBe(false);
  });

  it('is left by a nested stack whose object another top-level stack took over', async () => {
    const app = appOf(refs, { B: moved });
    const queue = treeOf({ A: deploying({ C: row('A~C') }, { C: row('A~C') }), 'A~C': removing });
    expect(await sends({ app, stack: 'A~C', view: removing, queue })).toBe(false);
  });

  it('is left by a destroy of the former owner, and deleted by the destroy of the last one', async () => {
    const saved: Record<string, Bag> = { A: moved, B: moved };
    const app = appOf(refs, saved);
    expect(await sends({ app, stack: 'A', view: destroyStackRecordsView({ ...moved }) })).toBe(false);
    delete saved['A'];
    app.app.changed(ref('A'));
    expect(await sends({ app, stack: 'B', view: destroyStackRecordsView({ ...moved }) })).toBe(true);
  });

  it('is left by the rollback of the stack that took it over while the former one records it', async () => {
    const app = appOf(refs, { A: moved });
    expect(await sends({ app, stack: 'B', view: replayStackRecordsView({ ...moved }) })).toBe(false);
  });

  it('is deleted when no other stack names it', async () => {
    const other = appOf(refs, { B: { Other: record(ENTRY, 'acl-1|200|false') } });
    expect(await sends({ app: other, stack: 'A', view: removing })).toBe(true);
  });

  it.each([['together'], ['one after the other']])('is deleted once when both stacks drop it (%s)', async (when) => {
    const app = appOf(refs, {});
    const bags = { A: { ...moved }, B: { Moved: record(ENTRY, ID) } };
    const views = { A: deploying(bags.A, bags.A), B: deploying(bags.B, bags.B) };
    for (const stack of ['A', 'B'] as const) app.app.started(ref(stack), treeOf({ [stack]: views[stack] }).tree);
    const drop = (stack: 'A' | 'B'): Promise<boolean> => sends({ app, stack, view: views[stack] });
    const sent = when === 'together' ? await Promise.all([drop('A'), drop('B')]) : [await drop('A'), await drop('B')];
    expect(sent.filter(Boolean)).toHaveLength(1);
  });

  it('is held again after the delete of the other stack failed', async () => {
    const app = appOf(refs, {});
    const bag = { ...moved };
    const view = deploying(bag, bag);
    app.app.started(ref('B'), treeOf({ B: view }).tree);
    const shared = app.app.releasing([bag['Moved']!], () => Promise.reject(new Error('refused')));
    await expect(shared).rejects.toThrow('refused');
    expect(await sends({ app, stack: 'A', view: removing })).toBe(false);
  });

  it('is left by a rollback while the stack that is about to drop it still records it', async () => {
    const app = appOf(refs, {});
    const before = { ...moved };
    app.app.started(ref('A'), treeOf({ A: deployStackRecordsView(before, moved, new Set(['Moved'])) }).tree);
    expect(await sends({ app, stack: 'B', view: replayStackRecordsView({ Moved: record(ENTRY, ID) }) })).toBe(false);
  });

  it('is left when the nested stack that took it over is being updated and has not started yet', async () => {
    const app = appOf(refs, { 'B~C': moved });
    const rows = { C: row('B~C') };
    app.app.started(ref('B'), treeOf({ B: deployStackRecordsView(rows, rows, new Set(), () => true) }).tree);
    expect(await sends({ app, stack: 'A', view: removing })).toBe(false);
  });

  it('is deleted when only its own saved state names it', async () => {
    const app = appOf(refs, { A: moved });
    expect(await sends({ app, stack: 'A', view: removing })).toBe(true);
    expect(app.read).toEqual(['B@us-east-1']);
  });

  it('counts another Region only for a global type', async () => {
    const west = [ref('A'), ref('B', 'us-west-2')];
    const regional = appOf(west, { 'B@us-west-2': moved });
    expect(await sends({ app: regional, stack: 'A', view: removing })).toBe(true);
    expect(regional.read).toEqual([]);
    const TYPE = 'AWS::IAM::UserToGroupAddition';
    const member = { Moved: record(TYPE, 'x', { GroupName: 'g', Users: ['u'] }) };
    const global = appOf(west, { 'B@us-west-2': member });
    let held: string[] = [];
    const remove = async (): Promise<void> => {
      held = [...membersHeldBySurvivors(TYPE, 'Moved', (r) => r.properties!['Users'] as string[])].flat();
    };
    await sends({ app: global, stack: 'A', view: deploying({}, member), type: TYPE, id: 'x', remove });
    expect(held).toEqual(['u', 'B/Moved']);
  });

  it('reads nothing for a type a create never takes over, and each stack once', async () => {
    const app = appOf(refs, { B: {} });
    await sends({ app, stack: 'A', view: removing, type: 'AWS::SQS::Queue', provisionedBy: 'sdk' });
    expect(app.read).toEqual([]);
    await Promise.all([1, 2, 3].map((n) => sends({ app, stack: 'A', view: removing, id: `acl-${n}` })));
    expect(app.read).toEqual(['B@us-east-1']);
  });

  it('does not ask for the data lake settings, whichever route recorded them', async () => {
    const TYPE = 'AWS::LakeFormation::DataLakeSettings';
    for (const provisionedBy of ['sdk', 'cc-api'] as const) {
      const app = appOf(refs, { B: { Moved: record(TYPE, 'catalog') } });
      expect(await sends({ app, stack: 'A', view: removing, type: TYPE, id: 'catalog', provisionedBy })).toBe(true);
      expect(app.read).toEqual([]);
    }
  });

  it('is not deleted while S3 does not answer for another stack, and is asked again', async () => {
    const saved: Record<string, Bag | Error> = {
      B: new StateError('Failed to get state', Object.assign(new Error('SlowDown'), { $metadata: { httpStatusCode: 503 } })),
    };
    const app = appOf(refs, saved);
    const error: unknown = await sends({ app, stack: 'A', view: removing }).catch((e: unknown) => e);
    expect(String(error)).toContain('was not deleted');
    expect(isAlreadyDeletedFailure(error, String(error), ['Moved', ID])).toBe(false);
    saved['B'] = moved;
    expect(await sends({ app, stack: 'A', view: removing })).toBe(false);
  });

  it('goes on when cdkd cannot read the record of another stack', async () => {
    const app = appOf([...refs, ref('D')], { B: new StateError('newer schema'), D: moved });
    expect(await sends({ app, stack: 'A', view: removing })).toBe(false);
    for (const unreadable of [new StateError('newer schema'), new StateError('Failed to get state', new SyntaxError('bad JSON'))]) {
      const only = appOf(refs, { B: unreadable });
      expect(await sends({ app: only, stack: 'A', view: removing })).toBe(true);
    }
  });

  it('is not deleted while the body of another state does not arrive whole', async () => {
    const app = appOf(refs, { B: new Error('Checksum mismatch: expected "a" but received "b"') });
    await expect(sends({ app, stack: 'A', view: removing })).rejects.toThrow('was not deleted');
  });

  it('is not deleted while the stacks cannot be listed, and the list is asked for again', async () => {
    const base = appOf(refs, { B: moved });
    const list = vi.fn().mockRejectedValueOnce(new Error('SlowDown')).mockResolvedValue(refs);
    const app = { ...base, app: new AppStackRecords(list, { getState: base.getState } as never) };
    const error: unknown = await sends({ app, stack: 'A', view: removing }).catch((e: unknown) => e);
    expect(String(error)).toContain('was not deleted');
    expect(isAlreadyDeletedFailure(error, String(error), ['Moved', ID])).toBe(false);
    expect(await sends({ app, stack: 'A', view: removing })).toBe(false);
  });

  it('is left when its new owner is the last of many stacks', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ref(`S${i}`));
    const app = appOf([ref('A'), ...many], { S39: moved });
    expect(await sends({ app, stack: 'A', view: removing })).toBe(false);
  });

  it('reads a stack again once it was destroyed', async () => {
    const saved: Record<string, Bag> = { C: moved };
    const app = appOf([...refs, ref('C')], saved);
    expect(await sends({ app, stack: 'A', view: destroyStackRecordsView({ ...moved }) })).toBe(false);
    delete saved['C'];
    app.app.changed(ref('C'));
    expect(await sends({ app, stack: 'B', view: destroyStackRecordsView({ ...moved }) })).toBe(true);
  });

  it('is deleted once the nested stack that took it over was rolled back', async () => {
    const app = appOf(refs, {});
    const queue = treeOf({ B: deploying({ C: row('B~C') }, { C: row('B~C') }), 'B~C': deploying(moved, {}) });
    app.app.started(ref('B'), queue.tree);
    expect(await sends({ app, stack: 'A', view: removing })).toBe(false);
    queue.tree.rewound.set('B~C', () => []);
    expect(await sends({ app, stack: 'A', view: removing })).toBe(true);
  });

  it('is deleted once when a nested stack that records it is removed beside its other owner', async () => {
    const app = appOf(refs, {});
    const bag: Bag = { Moved: record(ENTRY, ID) };
    const gone = { C: row('B~C') };
    const queue = treeOf({ B: deploying({ ...gone }, gone) });
    queue.tree.rewound.set('B~C', () => Object.entries(bag));
    app.app.started(ref('B'), queue.tree);
    const own = { ...moved };
    const view = deploying(own, own);
    app.app.started(ref('A'), treeOf({ A: view }).tree);
    const sent = await Promise.all([
      sends({ app, stack: 'B~C', view: destroyStackRecordsView(bag), queue }),
      sends({ app, stack: 'A', view }),
    ]);
    expect(sent.filter(Boolean)).toHaveLength(1);
  });

  it('counts a write of this run in another stack as fresh, except in a rollback', async () => {
    const app = appOf(refs, {});
    const fresh = { ...deploying(moved, {}), writtenFreshThisRun: (id: string) => id === 'Moved' };
    const queue = treeOf({ B: fresh });
    app.app.started(ref('B'), queue.tree);
    const asked = (view: StackRecordsView): Promise<boolean | undefined> =>
      inStack({ app, stack: 'A', view }, async () =>
        (await treeRecordsFor(ENTRY, 'sdk'))?.writtenFreshThisRun?.('B/Moved')
      );
    expect(await asked(removing)).toBe(true);
    expect(await asked(replayStackRecordsView({ ...moved }))).toBe(false);
    queue.tree.rewound.set('B', () => []);
    expect(await asked(removing)).toBe(false);
  });

  describe('two stacks deployed at the same time', () => {
    const writing = (settled: Promise<boolean>): InFlightWrite => ({
      logicalId: 'Moved',
      resourceType: ENTRY,
      properties: () => undefined,
      settled,
    });

    it('a delete waits for a write the other stack has sent', async () => {
      const app = appOf(refs, {});
      const after: Bag = {};
      const writes: InFlightWrite[] = [];
      let settle!: (ok: boolean) => void;
      writes.push(writing(new Promise((resolve) => (settle = resolve))));
      app.app.started(ref('B'), treeOf({ B: { ...deploying(after, {}), inFlight: () => writes } }).tree);
      const sent = sends({ app, stack: 'A', view: removing });
      await tick();
      after['Moved'] = moved['Moved']!;
      writes.pop();
      settle(true);
      expect(await sent).toBe(false);
    });

    it('a delete sees a stack that started its first deploy after the delete asked', async () => {
      const app = appOf([ref('A'), ref('C')], {});
      const plain = app.getState.getMockImplementation()!;
      let answer!: () => void;
      const held = new Promise<void>((resolve) => (answer = resolve));
      app.getState.mockImplementation(async (name, region) => (await held, plain(name, region)));
      const sent = sends({ app, stack: 'A', view: removing });
      await tick();
      app.app.started(ref('B'), treeOf({ B: deploying(moved, {}) }).tree);
      answer();
      expect(await sent).toBe(false);
    });

    it("a delete waits for another stack's delete that may be putting the object back", async () => {
      const app = appOf(refs, {});
      let answer!: () => void;
      const remove = (): Promise<void> => new Promise((resolve) => (answer = resolve));
      const first = sends({ app, stack: 'A', view: removing, remove });
      await tick();
      let second: boolean | undefined;
      const other = sends({ app, stack: 'B', view: removing }).then((value) => (second = value));
      await tick();
      expect(second).toBeUndefined();
      answer();
      await Promise.all([first, other]);
      expect(second).toBe(true);
    });

    it('a write waits for a delete that is sent, in another stack or its own', async () => {
      const app = appOf(refs, {});
      let answer!: () => void;
      const remove = (): Promise<void> => new Promise((resolve) => (answer = resolve));
      const sent = sends({ app, stack: 'A', view: removing, remove });
      await tick();
      expect(app.app.runningDeletes('us-west-2', ENTRY)).toBeUndefined();
      expect(app.app.runningDeletes(EAST, 'AWS::SQS::QueuePolicy')).toBeUndefined();
      const wait = app.app.runningDeletes(EAST, ENTRY);
      expect(wait).toBeDefined();
      answer();
      await Promise.all([sent, wait]);
      expect(app.app.runningDeletes(EAST, ENTRY)).toBeUndefined();
    });

    it('a delete does not wait for a write of something else', async () => {
      const app = appOf(refs, {});
      const other = { ...writing(new Promise(() => undefined)), properties: () => ({ NetworkAclId: 'acl-2' }) };
      app.app.started(ref('B'), treeOf({ B: { ...deploying({}, {}), inFlight: () => [other] } }).tree);
      expect(app.app.writesBeside(ref('A'), ENTRY, { NetworkAclId: 'acl-2' })).toHaveLength(1);
      expect(await sends({ app, stack: 'A', view: removing })).toBe(true);
    });

    it.each([['inside', true], ['outside', undefined]])('a delete %s the write of its own resource: waits end 30 seconds after each start only inside', async (where, after) => {
      vi.useFakeTimers();
      onTestFinished(() => void vi.useRealTimers());
      const app = appOf(refs, {});
      const stuck = [1, 2].map(() => writing(new Promise(() => undefined)));
      app.app.started(ref('B'), treeOf({ B: { ...deploying({}, {}), inFlight: () => stuck } }).tree);
      const own = writing(Promise.resolve(true));
      const view = { ...removing, inFlight: () => (where === 'inside' ? [own] : []), waiting: new Map() };
      let sent: boolean | undefined;
      void sends({ app, stack: 'A', view: view as unknown as StackRecordsView }).then((value) => (sent = value));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sent).toBeUndefined();
      await vi.advanceTimersByTimeAsync(25_000);
      expect(sent).toBeUndefined();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sent).toBe(after);
    });
  });

  it('takes the top-level stacks of the app from the saved ones', () => {
    const saved = [ref('A'), ref('A~C'), { stackName: 'Old' }, ref('Elsewhere')];
    expect(savedStackRefs(saved, new Set(['A']))).toEqual([ref('A')]);
    expect(savedStackRefs(saved)).toEqual([ref('A'), ref('Elsewhere')]);
  });
});

describe('every type a create takes over from another stack', () => {
  /** Their delete sends nothing, or hands over by itself. */
  const NO_SHARED_DELETE: Readonly<Record<string, string>> = {
    'AWS::ApiGateway::Account': 'src/provisioning/providers/apigateway',
    'AWS::AppSync::GraphQLSchema': 'src/provisioning/providers/appsync-provider.ts',
    'AWS::LakeFormation::DataLakeSettings': 'src/provisioning/providers/lakeformation-data-lake-settings-provider.ts',
  };
  /** Created through Cloud Control, which no ledger row covers; measured to take the object over. */
  const MEASURED = ['AWS::ApiGateway::GatewayResponse', 'AWS::EC2::SecurityGroupEgress'];
  const adopting = Object.entries(FOREIGN_HOLDER)
    .filter(([, { verdict }]) => verdict === 'cfn-adopts')
    .map(([type]) => type);

  it('is either asked about in the other stacks or listed with no shared delete', () => {
    const asked = [...adopting, ...Object.keys(PARENT_SLOT_TYPES)].filter((type) => !(type in NO_SHARED_DELETE));
    expect([...new Set([...asked, ...MEASURED])].sort()).toEqual([...ADOPTED_ACROSS_STACKS_TYPES].sort());
    expect(Object.keys(NO_SHARED_DELETE).filter((type) => !adopting.includes(type))).toEqual([]);
  });

  it.each([...ADOPTED_ACROSS_STACKS_TYPES])('%s: the delete sees the record of the other stack', async (type) => {
    const bag = { Moved: record(type, 'x', { A: 1 }) };
    const app = appOf([ref('A'), ref('B')], { B: bag });
    let seen: string[] = [];
    const sent = await sends({
      app,
      stack: 'A',
      view: deploying({}, bag),
      type,
      id: 'x',
      ...(FOREIGN_HOLDER[type] === undefined && { provisionedBy: 'cc-api' as const }),
      remove: async () => {
        seen = [...getStackRecords()!.survivors()].map(([id]) => id);
      },
    });
    expect(!sent || seen.includes('B/Moved')).toBe(true);
  });

  it('is bound by every command that deletes resources', () => {
    for (const file of ['deploy/command', 'destroy/command', 'rollback/command', 'state/destroy']) {
      const text = readFileSync(new URL(`../../../src/cli/commands/${file}.ts`, import.meta.url), 'utf8');
      expect(text, file).toContain('withAppStackRecords(appStackRecords');
    }
  });
});
