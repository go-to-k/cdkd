import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  NestedCleanupQueue,
  withNestedCleanupQueue,
} from '../../../src/deployment/nested-cleanup-scope.js';
import { isAlreadyDeletedFailure } from '../../../src/deployment/already-deleted.js';
import { isResourceDeadlineStop, withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { detachKeptNestedChild } from '../../../src/deployment/retained-nested-child.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import {
  FakeDetachBackend,
  NESTED_ROW,
  NO_EXPORTS,
  TABLE,
  childRecord,
} from '../provisioning/_nested-detach-backend.js';
import { leavingSharedIds } from '../../../src/deployment/same-id-holder.js';
import {
  deployStackRecordsView,
  destroyStackRecordsView,
  getStackRecords,
  type InFlightWrite,
  replayStackRecordsView,
  type StackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
import { PARENT_SLOT_TYPES } from '../../../src/provisioning/cloud-control/parent-slot.js';
import { membersHeldBySurvivors, survivingHolderOfPhysicalId } from '../../../src/provisioning/surviving-holders.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const ENTRY = 'AWS::EC2::NetworkAclEntry';
const ASSOCIATION = 'AWS::EC2::SubnetRouteTableAssociation';
const ROW = 'AWS::CloudFormation::Stack';
const REGION = 'us-east-1';
type Bag = Record<string, ResourceState>;

const record = (resourceType: string, physicalId: string, properties = {}): ResourceState =>
  ({ resourceType, physicalId, properties, attributes: {}, dependencies: [] }) as ResourceState;
const row = (name: string): ResourceState => record(ROW, `arn:cdkd:${name}`);

interface Tree {
  /** What S3 holds, by stack. */
  readonly saved: Record<string, Bag>;
  readonly views?: Record<string, StackRecordsView>;
  /** Without a deploy around it, as `cdkd rollback` and `cdkd destroy` run. */
  readonly noDeploy?: true;
}

/** Deletes `type` / `id` from `stack` and answers whether AWS was asked, and which states were read. */
async function deleteFrom(
  tree: Tree,
  stack: string,
  view: StackRecordsView,
  type: string,
  id: string,
  seen?: () => void,
  provisionedBy?: 'cc-api'
): Promise<{ sent: boolean; read: string[] }> {
  const read: string[] = [];
  const getState = vi.fn(async (name: string, region: string) => {
    if (region !== REGION) return null;
    read.push(name);
    const resources = tree.saved[name];
    return resources === undefined ? null : { state: { resources }, etag: 'e' };
  });
  const remove = vi.fn(() => {
    seen?.();
    return Promise.resolve();
  });
  const provider = { delete: remove } as unknown as ResourceProvider;
  const context = {
    parentStackName: stack,
    parentRegion: REGION,
    stateBackend: { getState },
  } as unknown as NestedStackProviderContext;
  const queue = new NestedCleanupQueue();
  for (const [name, bound] of Object.entries(tree.views ?? {})) queue.tree.views.set(name, bound);
  const run = (): Promise<unknown> =>
    withNestedStackContext(context, () =>
      withStackRecords(view, () => leavingSharedIds(provider, { ...(provisionedBy && { provisionedBy }) }).delete('Moved', id, type, {}))
    );
  await (tree.noDeploy ? run() : withNestedCleanupQueue(queue, run));
  return { sent: remove.mock.calls.length > 0, read };
}

const deploying = (after: Bag, before: Bag): StackRecordsView =>
  deployStackRecordsView(
    after,
    before,
    new Set(Object.keys(before).filter((lid) => !Object.hasOwn(after, lid)))
  );

describe('an object two stacks of one nested tree name (#9720)', () => {
  for (const [type, id] of [
    [ENTRY, 'acl-1|100|false'],
    [ASSOCIATION, 'rtbassoc-1'],
  ] as const) {
    const moved = { Moved: record(type, id) };
    const parentBefore = { C: row('P~C'), ...moved };

    describe(type, () => {
      it('is left when it moved into a nested stack', async () => {
        const parent = deploying({ C: row('P~C') }, parentBefore);
        const views = { P: parent, 'P~C': deploying(moved, {}) };
        const result = await deleteFrom({ saved: {}, views }, 'P', parent, type, id);
        expect(result).toEqual({ sent: false, read: [] });
      });

      it('is left when it moved out of a nested stack', async () => {
        const child = deploying({}, moved);
        const views = { P: deploying(parentBefore, { C: row('P~C') }), 'P~C': child };
        const result = await deleteFrom({ saved: {}, views }, 'P~C', child, type, id);
        expect(result).toEqual({ sent: false, read: [] });
      });

      it('is left when it moved between two nested stacks, at any depth', async () => {
        const from = deploying({}, moved);
        const views = {
          P: deploying({ C: row('P~C'), D: row('P~D') }, {}),
          'P~C': from,
          'P~D': deploying({ G: row('P~D~G') }, {}),
          'P~D~G': deploying(moved, {}),
        };
        const result = await deleteFrom({ saved: {}, views }, 'P~C', from, type, id);
        expect(result.sent).toBe(false);
      });

      it('is left when an interrupted deploy had already put it into a nested stack', async () => {
        const parent = deploying({ C: row('P~C') }, parentBefore);
        const tree = { saved: { 'P~C': moved }, views: { P: parent } };
        const result = await deleteFrom(tree, 'P', parent, type, id);
        expect(result).toEqual({ sent: false, read: ['P~C'] });
      });

      it('is left when its nested stack is destroyed by the deploy that moved it out', async () => {
        const views = { P: deploying(moved, { C: row('P~C') }) };
        const gone = destroyStackRecordsView(moved);
        const result = await deleteFrom({ saved: {}, views }, 'P~C', gone, type, id);
        expect(result.sent).toBe(false);
      });

      it('is deleted when no other stack names it', async () => {
        const parent = deploying({ C: row('P~C') }, parentBefore);
        const other = { Moved: record(type, `${id}-other`) };
        const views = { P: parent, 'P~C': deploying(other, {}) };
        const result = await deleteFrom({ saved: {}, views }, 'P', parent, type, id);
        expect(result.sent).toBe(true);
      });

      it('is deleted when the only other stack naming it goes away in the same deploy', async () => {
        const parent = deploying({}, parentBefore);
        const tree = { saved: { 'P~C': moved }, views: { P: parent } };
        const result = await deleteFrom(tree, 'P', parent, type, id);
        expect(result).toEqual({ sent: true, read: [] });
      });

      it('is deleted when both stacks remove it', async () => {
        const parent = deploying({ C: row('P~C') }, parentBefore);
        const views = { P: parent, 'P~C': deploying({}, moved) };
        const result = await deleteFrom({ saved: {}, views }, 'P', parent, type, id);
        expect(result.sent).toBe(true);
      });

      it.each([[true], [false]])(
        'is left by a rollback of the create that took it over (inside the deploy: %s)',
        async (inside) => {
          const down = replayStackRecordsView({ ...moved });
          const up = replayStackRecordsView({ ...parentBefore });
          const downTree: Tree = inside
            ? { saved: {}, views: { P: deploying({ C: row('P~C') }, parentBefore), 'P~C': deploying(moved, {}) } }
            : { saved: { P: parentBefore, 'P~C': moved }, noDeploy: true as const };
          expect((await deleteFrom(downTree, 'P~C', down, type, id)).sent).toBe(false);
          const upTree: Tree = inside
            ? { saved: {}, views: { P: deploying(parentBefore, { C: row('P~C') }), 'P~C': deploying({}, moved) } }
            : { saved: { P: parentBefore, 'P~C': moved }, noDeploy: true as const };
          expect((await deleteFrom(upTree, 'P', up, type, id)).sent).toBe(false);
        }
      );
    });
  }

  it('is left when a rollback destroys the nested stack it had moved into', async () => {
    const moved = { Moved: record(ENTRY, 'acl-1|100|false') };
    const parent = deploying({ C: row('P~C') }, moved);
    const gone = withStackRecords(replayStackRecordsView({ C: row('P~C') }), () => destroyStackRecordsView(moved));
    const inside = await deleteFrom({ saved: {}, views: { P: parent } }, 'P~C', gone, ENTRY, 'acl-1|100|false');
    expect(inside.sent).toBe(false);
    const saved = { P: { C: row('P~C'), ...moved } };
    const alone = await deleteFrom({ saved, noDeploy: true }, 'P~C', gone, ENTRY, 'acl-1|100|false');
    expect(alone.sent).toBe(false);
  });

  it('reaches the holder check of a type whose provider settles it', async () => {
    const TYPE = 'AWS::IAM::UserToGroupAddition';
    const bag = { Moved: record(TYPE, 'x', { GroupName: 'g', Users: ['u'] }) };
    const parent = deploying({ C: row('P~C') }, { C: row('P~C'), ...bag });
    const views = { P: parent, 'P~C': deploying(bag, {}) };
    let held: string[] = [];
    await deleteFrom({ saved: {}, views }, 'P', parent, TYPE, 'x', () => {
      held = [...membersHeldBySurvivors(TYPE, 'Moved', (r) => r.properties!['Users'] as string[])].flat();
    });
    expect(held).toEqual(['u', 'P~C/Moved']);
  });

  it('reads nothing for another type, a stack without nested stacks, or a plain destroy', async () => {
    const parent = deploying({ C: row('P~C') }, { C: row('P~C'), Moved: record('AWS::SQS::Queue', 'q') });
    const topic = await deleteFrom({ saved: {}, views: { P: parent } }, 'P', parent, 'AWS::SQS::Queue', 'q');
    expect(topic).toEqual({ sent: true, read: [] });
    const flat = deploying({}, { Moved: record(ENTRY, 'a') });
    expect(await deleteFrom({ saved: {}, views: { P: flat } }, 'P', flat, ENTRY, 'a')).toEqual({ sent: true, read: [] });
    const whole = destroyStackRecordsView({ C: row('P~C'), Moved: record(ENTRY, 'a') });
    expect(await deleteFrom({ saved: {}, noDeploy: true }, 'P', whole, ENTRY, 'a')).toEqual({ sent: true, read: [] });
  });

  it("counts every one-slot-per-parent type of Cloud Control, and its delete asks the records", async () => {
    for (const type of Object.keys(PARENT_SLOT_TYPES)) {
      const moved = { Moved: { ...record(type, 'value|parent'), provisionedBy: 'cc-api' as const } };
      const parent = deploying({ C: row('P~C') }, { C: row('P~C'), ...moved });
      let holder: string | undefined;
      await deleteFrom({ saved: {}, views: { P: parent, 'P~C': deploying(moved, {}) } }, 'P', parent, type, 'value|parent', () => {
        holder = survivingHolderOfPhysicalId(type, 'Moved', 'value|parent', (r) => r.provisionedBy === 'cc-api')?.[0];
      }, 'cc-api');
      expect(holder, type).toBe('P~C/Moved');
    }
  });

  it('is deleted by a rollback whose own record is the only one naming it', async () => {
    const own = { C: row('P~C'), Moved: record(ENTRY, 'a') };
    const saved = { P: own, 'P~C': { Other: record(ENTRY, 'b') } };
    const result = await deleteFrom({ saved, noDeploy: true }, 'P', replayStackRecordsView(own), ENTRY, 'a');
    expect(result).toEqual({ sent: true, read: ['P~C'] });
  });

  it.each([['recorded'], ['still being written']])(
    'is left when a record of its own stack beside a nested one names it (%s)',
    async (when) => {
      const TYPE = 'AWS::Glue::Job';
      const renamed = record(TYPE, 'j', { Name: 'j' });
      const after: Bag = { C: row('P~C'), ...(when === 'recorded' && { New: renamed }) };
      let settle!: (ok: boolean) => void;
      const write: InFlightWrite = {
        logicalId: 'New',
        resourceType: TYPE,
        properties: () => undefined,
        settled: new Promise((resolve) => (settle = resolve)),
      };
      const parent: StackRecordsView = {
        ...deploying(after, { C: row('P~C'), Moved: record(TYPE, 'j', { Name: 'j' }) }),
        ...(when !== 'recorded' && { inFlight: () => [write], waiting: new Map() }),
      };
      const saved = { 'P~C': { Other: record(TYPE, 'other') } };
      const deleting = deleteFrom({ saved, views: { P: parent } }, 'P', parent, TYPE, 'j');
      await new Promise((resolve) => setTimeout(resolve, 5));
      after['New'] = renamed;
      settle(true);
      expect((await deleting).sent).toBe(false);
    }
  );

  describe('a nested stack kept under a name of its own', () => {
    const HELD = { Moved: record(ENTRY, 'a') };
    let kept: FakeDetachBackend;
    let sent: string[];
    beforeEach(() => {
      kept = new FakeDetachBackend();
      sent = [];
      kept.put(childRecord('P~C', { ...TABLE, G: NESTED_ROW }));
      kept.put(childRecord('P~C~G', HELD));
    });
    const keep = (parent: string, id: string) =>
      detachKeptNestedChild(kept as unknown as S3StateBackend, NO_EXPORTS, parent, id, REGION);
    const remove = (stack: string, view: StackRecordsView) =>
      withStackRecords({ ...view, stackName: stack }, () =>
        leavingSharedIds(
          { delete: async () => void sent.push(stack) } as unknown as ResourceProvider,
          {}
        ).delete('Moved', 'a', ENTRY, {})
      );
    const inDeploy = (run: () => Promise<unknown>) =>
      withNestedStackContext(
        { parentStackName: 'P', parentRegion: REGION, stateBackend: kept } as unknown as NestedStackProviderContext,
        () => withNestedCleanupQueue(new NestedCleanupQueue(), run)
      );
    const child = (): StackRecordsView => ({
      ...deploying({ G: row('P~C~G') }, { G: row('P~C~G'), ...HELD }),
      destroying: true,
    });
    const parent = (): StackRecordsView => deploying({}, { C: row('P~C'), ...HELD });

    it('still holds the object against the stack it was kept from', async () => {
      await inDeploy(async () => {
        await keep('P~C', 'G');
        expect(kept.read('P~C~G', REGION)).toBeUndefined();
        await remove('P~C', child());
      });
      expect(sent).toEqual([]);
    });

    it('still holds it against the root, which removes the stack between them', async () => {
      await inDeploy(async () => {
        await keep('P~C', 'G');
        await remove('P', parent());
      });
      expect(sent).toEqual([]);
    });

    it('still holds it when the move ends while its old record is read', async () => {
      await inDeploy(async () => {
        const getState = kept.getState.bind(kept);
        let moved = false;
        kept.getState = (async (name: string, region: string) => {
          if (name === 'P~C~G' && !moved) {
            moved = true;
            await keep('P~C', 'G');
          }
          return getState(name, region);
        }) as typeof kept.getState;
        await remove('P~C', child());
        expect(moved).toBe(true);
      });
      expect(sent).toEqual([]);
    });

    it('still holds it while the move has deleted the old record and not finished', async () => {
      await inDeploy(async () => {
        const deleteState = kept.deleteState.bind(kept);
        kept.deleteState = (async (...args: Parameters<typeof deleteState>) => {
          await deleteState(...args);
          await remove('P~C', child());
          sent.push('asked');
        }) as typeof kept.deleteState;
        await keep('P~C', 'G');
      });
      expect(sent).toEqual(['asked']);
    });

    it.each([['P~C~G'], ['P~C']])(
      'still holds it when a run finishes a move stopped after it deleted %s',
      async (last) => {
        const deleteState = kept.deleteState.bind(kept);
        kept.deleteState = (async (...args: Parameters<typeof deleteState>) => {
          await deleteState(...args);
          if (args[0] === last) throw new Error('killed');
        }) as typeof kept.deleteState;
        await expect(keep('P', 'C')).rejects.toThrow('killed');
        kept.deleteState = deleteState;
        await inDeploy(async () => {
          await keep('P', 'C');
          await remove('P', parent());
        });
        expect(sent).toEqual([]);
      }
    );
  });

  it('sends nothing once its deadline passed while a state was read', async () => {
    const parent = deploying({ C: row('P~C') }, { C: row('P~C'), Moved: record(ENTRY, 'a') });
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const remove = vi.fn(async () => undefined);
    const context = {
      parentStackName: 'P',
      parentRegion: REGION,
      stateBackend: { getState: () => answered.then(() => null) },
    } as unknown as NestedStackProviderContext;
    const queue = new NestedCleanupQueue();
    queue.tree.views.set('P', parent);
    let deleting!: Promise<unknown>;
    const run = () =>
      withResourceDeadline(
        () => {
          const provider = { delete: remove } as unknown as ResourceProvider;
          deleting = leavingSharedIds(provider, {}).delete('Moved', 'a', ENTRY, {}).catch((e: unknown) => e);
          return deleting;
        },
        { warnAfterMs: 5, timeoutMs: 20, onTimeout: () => new Error('deadline fired') }
      );
    await expect(
      withNestedStackContext(context, () =>
        withNestedCleanupQueue(queue, () => withStackRecords(parent, run))
      )
    ).rejects.toThrow('deadline fired');
    answer();
    expect(isResourceDeadlineStop(await deleting)).toBe(true);
    expect(remove).not.toHaveBeenCalled();
  });

  it('sends nothing while the state of a nested stack cannot be read', async () => {
    const parent = deploying({ C: row('P~C') }, { C: row('P~C'), Moved: record(ENTRY, 'a') });
    const saved = new Proxy({}, { get: () => { throw new Error("Failed to get state for stack 'P~NotFoundExceptionAlarms': SlowDown"); } });
    const failed = deleteFrom({ saved, views: { P: parent } }, 'P', parent, ENTRY, 'a');
    const error: unknown = await failed.then(() => undefined, (e: unknown) => e);
    expect(String(error)).toContain('SlowDown');
    expect(isAlreadyDeletedFailure(error, String(error), ['Moved', 'a'])).toBe(false);
  });

  it('counts a nested stack that a removed nested stack retains', async () => {
    const moved = { Moved: record(ENTRY, 'a') };
    const gone = destroyStackRecordsView({ ...moved, G: { ...row('P~C~G'), deletionPolicy: 'Retain' } });
    const views = { P: deploying({}, { C: row('P~C') }) };
    const result = await deleteFrom({ saved: { 'P~C~G': moved }, views }, 'P~C', gone, ENTRY, 'a');
    expect(result).toEqual({ sent: false, read: ['P~C~G'] });
  });

  it('finds the holder below a nested stack that is still being updated', async () => {
    const moved = { Moved: record(ASSOCIATION, 'rtbassoc-1') };
    const root = { C: row('P~C') };
    const child = deploying({ G: row('P~C~G') }, { G: row('P~C~G'), ...moved });
    const updating = deployStackRecordsView(root, root, new Set(), () => true);
    const registered = { P: updating, 'P~C': child, 'P~C~G': deploying(moved, {}) };
    const one = await deleteFrom({ saved: {}, views: registered }, 'P~C', child, ASSOCIATION, 'rtbassoc-1');
    expect(one.sent).toBe(false);
    const { 'P~C~G': _ran, ...others } = registered;
    const two = await deleteFrom({ saved: { 'P~C~G': moved }, views: others }, 'P~C', child, ASSOCIATION, 'rtbassoc-1');
    expect(two).toEqual({ sent: false, read: ['P~C~G'] });
  });

  it('asks a nested stack whose row is being updated before its own deploy registered', async () => {
    const both = { C: row('P~C'), Moved: record(ASSOCIATION, 'rtbassoc-1') };
    const parent = deployStackRecordsView(both, both, new Set(), () => true);
    const tree = { saved: { 'P~C': { Moved: both.Moved } }, views: { P: parent } };
    expect((await deleteFrom(tree, 'P', parent, ASSOCIATION, 'rtbassoc-1')).sent).toBe(false);
  });

  it('asks a nested stack being created, which no record names yet', async () => {
    const moved = { Moved: record(ASSOCIATION, 'rtbassoc-1') };
    const parent = deployStackRecordsView({ ...moved }, moved, new Set(), () => true);
    const views = { P: parent, 'P~New': deploying(moved, {}) };
    expect((await deleteFrom({ saved: {}, views }, 'P', parent, ASSOCIATION, 'rtbassoc-1')).sent).toBe(false);
  });

  it('does not ask a nested stack this deploy removes, whose row is still recorded', async () => {
    const moved = { Moved: record(ENTRY, 'a') };
    const before = { C: row('P~C'), ...moved };
    const parent = deployStackRecordsView({ ...before }, before, new Set(['C', 'Moved']));
    const tree = { saved: { 'P~C': moved }, views: { P: parent } };
    expect(await deleteFrom(tree, 'P', parent, ENTRY, 'a')).toEqual({ sent: true, read: [] });
  });

  it('leaves an old copy a nested stack took over when a deploy without changes retries its delete', async () => {
    const moved = { Moved: record(ENTRY, 'a') };
    const retry: StackRecordsView = { stackName: 'P', live: () => [], survivors: () => [['C', row('P~C')]] };
    const tree: Tree = { saved: { 'P~C': moved }, noDeploy: true };
    expect(await deleteFrom(tree, 'P', retry, ENTRY, 'a')).toEqual({ sent: false, read: ['P~C'] });
    // The next old copy of the same retry reads nothing again.
    expect(await deleteFrom(tree, 'P', retry, ENTRY, 'b')).toEqual({ sent: true, read: [] });
  });

  it("asks the root's records for a nested stack's old copy retried in the root's context", async () => {
    const root = deploying({ C: row('P~C'), Moved: record(ENTRY, 'a') }, { C: row('P~C') });
    const retry: StackRecordsView = { stackName: 'P~C', live: () => [], survivors: () => [] };
    const result = await deleteFrom({ saved: {}, views: { P: root } }, 'P', retry, ENTRY, 'a');
    expect(result.sent).toBe(false);
  });

  it('reads a saved state again at each step of a rollback, which changes it', async () => {
    const saved: Record<string, Bag> = { 'P~C': { Moved: record(ENTRY, 'a') } };
    const view = replayStackRecordsView({ C: row('P~C') });
    expect((await deleteFrom({ saved, noDeploy: true }, 'P', view, ENTRY, 'a')).sent).toBe(false);
    saved['P~C'] = {};
    expect((await deleteFrom({ saved, noDeploy: true }, 'P', view, ENTRY, 'a')).sent).toBe(true);
  });

  it("answers whether another stack's holder was written by this deploy", async () => {
    const TYPE = 'AWS::SQS::QueuePolicy';
    const bag = { Moved: record(TYPE, 'q') };
    const parent = deploying({ C: row('P~C') }, { C: row('P~C'), ...bag });
    const child = { ...deploying(bag, {}), writtenFreshThisRun: (lid: string) => lid === 'Moved' };
    const fresh: unknown[] = [];
    await deleteFrom({ saved: {}, views: { P: parent, 'P~C': child } }, 'P', parent, TYPE, 'q', () => {
      const view = getStackRecords();
      for (const id of ['P~C/Moved', 'P~C/Other', 'P~D/Moved']) fresh.push(view?.writtenFreshThisRun?.(id));
    });
    expect(fresh).toEqual([true, false, false]);
    fresh.length = 0;
    const before = { P: parent, 'P~C': { ...child, previous: () => Object.entries(bag) } };
    const back = replayStackRecordsView({ C: row('P~C') });
    await deleteFrom({ saved: {}, views: before }, 'P', back, TYPE, 'q', () => {
      fresh.push(getStackRecords()?.writtenFreshThisRun?.('P~C/Moved'));
    });
    expect(fresh).toEqual([false]);
  });

  it('does not read a nested stack for a plain destroy, and reads again after a failed read', async () => {
    const whole = destroyStackRecordsView({ C: { ...row('P~C'), deletionPolicy: 'Retain' }, Moved: record(ENTRY, 'a') });
    const saved = { 'P~C': { Moved: record(ENTRY, 'a') } };
    expect(await deleteFrom({ saved, noDeploy: true }, 'P', whole, ENTRY, 'a')).toEqual({ sent: true, read: [] });

    const parent = deploying({ C: row('P~C') }, { C: row('P~C'), Moved: record(ENTRY, 'a') });
    const getState = vi
      .fn()
      .mockRejectedValueOnce(new Error('SlowDown'))
      .mockResolvedValue({ state: { resources: saved['P~C'] }, etag: 'e' });
    const context = { parentStackName: 'P', parentRegion: 'us-east-1', stateBackend: { getState } };
    const queue = new NestedCleanupQueue();
    queue.tree.views.set('P', parent);
    const provider = { delete: vi.fn() } as unknown as ResourceProvider;
    const send = (): Promise<unknown> =>
      withNestedStackContext(context as unknown as NestedStackProviderContext, () =>
        withNestedCleanupQueue(queue, () =>
          withStackRecords(parent, () => leavingSharedIds(provider, {}).delete('Moved', 'a', ENTRY, {}))
        )
      );
    await expect(send()).rejects.toThrow('SlowDown');
    await expect(send()).resolves.toMatchObject({ handedOver: true });
    expect(provider.delete).not.toHaveBeenCalled();
  });
});
