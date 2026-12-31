/**
 * #9886, the class: a custom resource whose id is the id of what it works on (`autoDeleteObjects`
 * answers the bucket's name). Over every copy-deleting step, set of records sharing the id, other
 * reader, step order, policy, failing delete and Ctrl-C: the rollback does everything it did
 * before, in the same order, and then deletes the new copies it had kept only for the moved-off
 * copy; it adds nothing while another live copy reads one.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { CR, T, listed, reader, replay, topic, type World } from './_queued-reader-hold-harness.js';

/** `before`: no kept copy waits for the cleanup, as before #9886. */
const mode = vi.hoisted(() => ({ before: false }));
vi.mock('../../../src/deployment/rollback-executor/kept-until-cleanup.js', async (original) => {
  const actual = await original<typeof import('../../../src/deployment/rollback-executor/kept-until-cleanup.js')>();
  return {
    ...actual,
    keptUntilCleanup: (...args: Parameters<typeof actual.keptUntilCleanup>) => {
      const real = actual.keptUntilCleanup(...args);
      return { ...real, take: (...kept: Parameters<typeof real.take>) => !mode.before && real.take(...kept) };
    },
  };
});

const SSM = 'AWS::SSM::Parameter';
const POLICY = 'AWS::SNS::TopicPolicy';
const NEW = 'shared-new';
const OLD = 'shared-old';

/** `deferred` is what a failed deploy journals: it had not deleted the old copy yet. */
type Kind = 'deferred' | 'readopt' | 'one-step' | 'delete-first' | 'created';
/** Which records share the id beside X: none, a policy R depends on, or one R does not name. */
type Sharing = 'x' | 'x+policy' | 'x+unnamed-policy';
/** Another reader of X's new copy; `unreached`, of its old one: the deploy failed before it. */
type Other = 'none' | 'created' | 'updated' | 'replaced' | 'update-fails' | 'outside' | 'orphaned' | 'unreached';
/** How R's rollback goes back to its old id: its journaled one taken back, or an Update's answer. */
type Via = 'taken-back' | 'update';
interface Case {
  via: Via;
  kind: Kind;
  sharing: Sharing;
  other: Other;
  /** Where the other reader completed: right after X, or last. */
  otherAt: 'early' | 'late';
  retain: boolean;
  /** The delete that fails: R's moved-off copy, the policy's new copy, or X's. */
  fails: 'none' | 'R' | 'P' | 'X';
  interrupt: boolean;
}

const op = (o: Record<string, unknown>): CompletedOperation =>
  ({ provisionedBy: 'sdk', ...o }) as unknown as CompletedOperation;

function build(c: Case): World {
  const state: Record<string, ResourceState> = {};
  const ops: CompletedOperation[] = [];
  const replaced = {
    changeType: 'UPDATE',
    wasReplaced: true,
    ...(c.kind === 'deferred' && { oldResourceRetained: false, oldResourceMaySurvive: 'deferred' }),
    ...(c.kind === 'readopt' && { oldResourceRetained: true }),
    ...(c.kind === 'delete-first' && { oldDeletedBeforeCreate: true }),
  };
  state.X = { ...topic(NEW, 'new'), ...(c.retain && { updateReplacePolicy: 'Retain' as const, deletionPolicy: 'Retain' as const }) };
  ops.push(
    c.kind === 'created'
      ? op({ logicalId: 'X', changeType: 'CREATE', resourceType: T, physicalId: NEW, properties: { Tag: 'new' } })
      : op({ logicalId: 'X', resourceType: T, physicalId: NEW, properties: { Tag: 'new' }, previousState: topic(OLD, 'old'), ...replaced })
  );
  const addOther = (): void => {
    if (c.other === 'none') return;
    state.O = reader('o-1', c.other === 'unreached' ? OLD : NEW, SSM);
    if (c.other === 'created') {
      ops.push(op({ logicalId: 'O', changeType: 'CREATE', resourceType: SSM, physicalId: 'o-1', properties: { Target: NEW } }));
    } else if (c.other === 'replaced') {
      ops.push(op({ logicalId: 'O', changeType: 'UPDATE', resourceType: SSM, physicalId: 'o-1', properties: { Target: NEW }, previousState: reader('o-0', OLD, SSM), wasReplaced: true, oldResourceRetained: true }));
    } else if (c.other !== 'outside' && c.other !== 'unreached') {
      ops.push(op({ logicalId: 'O', changeType: 'UPDATE', resourceType: SSM, physicalId: 'o-1', properties: { Target: NEW }, previousState: reader('o-1', OLD, SSM, c.kind === 'created' ? [] : ['X']) }));
    }
  };
  if (c.otherAt === 'early') addOther();
  if (c.sharing !== 'x') {
    state.P = reader(NEW, NEW, POLICY);
    ops.push(
      c.kind === 'created'
        ? op({ logicalId: 'P', changeType: 'CREATE', resourceType: POLICY, physicalId: NEW, properties: { Target: NEW } })
        : op({ logicalId: 'P', resourceType: POLICY, physicalId: NEW, properties: { Target: NEW }, previousState: reader(OLD, OLD, POLICY), ...replaced })
    );
  }
  state.R = reader(NEW, NEW, CR, c.sharing === 'x+policy' ? ['X', 'P'] : ['X']);
  ops.push(
    op({ logicalId: 'R', changeType: 'UPDATE', resourceType: CR, physicalId: NEW, properties: state.R.properties, ...(c.via === 'taken-back' ? { wasReplaced: true, oldPhysicalIdLeftForCleanup: true } : { wasReplaced: false }), previousState: c.kind === 'created' ? reader('r-old', 'none', CR, []) : reader('r-old', OLD, CR, state.R.dependencies) })
  );
  if (c.otherAt === 'late') addOther();
  if (c.kind === 'deferred') {
    // A record of a resource with no dependency may carry no list.
    delete state.X.dependencies;
    // Only a type cdkd can read tells whether a deferred old copy is still there.
    const real: Record<string, string> = { [T]: 'AWS::S3::Bucket', [POLICY]: 'AWS::S3::BucketPolicy' };
    for (const o of [...Object.values(state), ...ops, ...ops.map((x) => x.previousState)]) {
      if (o !== undefined) o.resourceType = real[o.resourceType] ?? o.resourceType;
    }
  }
  return {
    state,
    ops,
    // State lists each old copy the failed deploy had not deleted: the rollback takes it back.
    rows: ops
      .filter((o) => (o.logicalId === 'R' && c.via === 'taken-back') || (o.logicalId === 'O' && c.other === 'replaced') ||
          (c.kind === 'deferred' && (o.logicalId === 'X' || o.logicalId === 'P')))
      .map((o) => ({ logicalId: o.logicalId, supersededAt: 1, state: o.previousState! })),
    deleted: [],
    warns: [],
    timeline: [],
    readable: true,
    movesTo: { R: 'r-old' },
    ...(c.fails !== 'none' && { failDelete: [`${c.fails}:${NEW}`] }),
    ...(c.other === 'update-fails' && { failUpdate: ['O'] }),
    ...(c.interrupt && { interruptOnDelete: `R:${NEW}` }),
    ...(c.other === 'orphaned' && { options: { orphanLogicalIds: new Set(['O']) } }),
  };
}

const cases: Case[] = [];
for (const via of ['taken-back', 'update'] as const)
 for (const kind of ['deferred', 'readopt', 'one-step', 'delete-first', 'created'] as const)
  for (const sharing of ['x', 'x+policy', 'x+unnamed-policy'] as const)
    for (const other of ['none', 'created', 'updated', 'replaced', 'update-fails', 'outside', 'orphaned', 'unreached'] as const)
      for (const otherAt of ['early', 'late'] as const)
        for (const retain of [false, true])
          for (const fails of ['none', 'R', 'P', 'X'] as const)
            for (const interrupt of [false, true]) {
              if (other === 'none' && otherAt === 'late') continue;
              if (fails === 'P' && sharing === 'x') continue;
              cases.push({ via, kind, sharing, other, otherAt, retain, fails, interrupt });
            }

describe('a moved-off copy whose id its own bucket holds, over every shape (#9886)', () => {
  const tally = { converged: 0, wasStuck: 0, unchanged: 0, readerKept: 0, failed: 0, interrupted: 0 };
  const groups = [...new Set(cases.map((c) => `${c.via}, ${c.kind}`))];

  it.each(groups)('%s: the copies kept for it go after it, and only then', async (group) => {
    for (const c of cases.filter((x) => `${x.via}, ${x.kind}` === group)) {
      const label = JSON.stringify(c);
      mode.before = true;
      const was = build(c);
      await replay(was);
      mode.before = false;
      const fix = build(c);
      const result = await replay(fix);
      // Whatever a step refuses or fails, the custom resource's Delete is sent when it was before.
      const sends = (w: World): string[] => w.timeline!.filter((e) => /^(deleted|updated|created) /.test(e));
      const before = sends(was);
      expect(sends(fix).slice(0, before.length), label).toEqual(before);
      const added = sends(fix).slice(before.length);
      for (const entry of added) expect([`deleted P:${NEW}`, `deleted X:${NEW}`], label).toContain(entry);
      const settles = c.other === 'none' || c.other === 'created' || c.other === 'updated' || c.other === 'replaced' || c.other === 'unreached';
      if (added.length === 0) tally.unchanged++;
      // An op that left its record on the new bucket keeps it. A record no op of the rollback
      // touches holds no reversal's delete, with or without a custom resource.
      if (!settles && c.other !== 'outside') {
        tally.readerKept++;
        expect(added, label).not.toContain(`deleted X:${NEW}`);
      }
      if (c.retain) expect(fix.deleted, label).not.toContain(`X:${NEW}`);
      if (c.interrupt && fix.interruptFired === true) {
        tally.interrupted++;
        expect(fix.deleted.length, label).toBe(fix.deletedAtInterrupt);
        continue;
      }
      if (c.fails !== 'none') {
        tally.failed++;
        if (c.fails === 'R') expect(added, label).toEqual([]);
        continue;
      }
      // A new copy that goes before R's step, or whose reversal is refused, is as before; so is a
      // created one, which stays the record's own resource: a later deploy goes on with it.
      if (c.kind === 'delete-first' || c.kind === 'created' || !settles || c.retain) continue;
      tally.converged++;
      expect(fix.deleted.filter((d) => d.endsWith(`:${NEW}`)).sort(), label).toEqual(
        [`R:${NEW}`, `X:${NEW}`, ...(c.sharing === 'x' ? [] : [`P:${NEW}`])].sort()
      );
      expect(listed(fix).filter((row) => !row.endsWith(OLD) && !['R:r-old', 'O:o-0'].includes(row)), label).toEqual([]);
      expect(result, label).toMatchObject({ warnings: 0, failures: 0, skipped: 0 });
      if (!was.deleted.includes(`X:${NEW}`)) tally.wasStuck++;
    }
  }, 30_000);

  it('covered every branch, and the shapes #9886 left behind', () => {
    expect(cases.length).toBe(2 * 5 * 15 * 2 * 2 * (3 + 4 + 4));
    expect(tally.converged).toBeGreaterThanOrEqual(2 * 3 * 3 * 9);
    for (const [branch, count] of Object.entries(tally)) expect(count, branch).toBeGreaterThan(0);
  });

  /** X's new copy names Q, a custom resource whose rollback moves its id too. */
  const chained = (): ReturnType<typeof build> => {
    const world = build({ via: 'taken-back', kind: 'readopt', sharing: 'x', other: 'none', otherAt: 'early', retain: false, fails: 'none', interrupt: false });
    world.state.X = { ...world.state.X!, properties: { Tag: 'new', Target: 'q-new' }, dependencies: ['Q'] };
    world.state.Q = reader('q-new', 'none', CR, []);
    const previousState = reader('q-old', 'none', CR, []);
    world.ops.unshift(op({ logicalId: 'Q', changeType: 'UPDATE', resourceType: CR, physicalId: 'q-new', properties: world.state.Q.properties, wasReplaced: true, oldPhysicalIdLeftForCleanup: true, previousState }));
    world.rows.push({ logicalId: 'Q', supersededAt: 1, state: previousState });
    world.movesTo = { ...world.movesTo, Q: 'q-old' };
    return world;
  };

  it('deletes a moved-off id only a kept copy read, once that copy is gone', async () => {
    const world = chained();
    const result = await replay(world);
    expect(world.deleted).toEqual([`R:${NEW}`, `X:${NEW}`, 'Q:q-new']);
    expect(result).toMatchObject({ warnings: 0, failures: 0, skipped: 0 });
  });

  it('is interrupted by a Ctrl-C during the last kept copy, so the id it read stays journaled', async () => {
    const world = chained();
    world.interruptOnDelete = `X:${NEW}`;
    const result = await replay(world);
    expect(world.deleted).toEqual([`R:${NEW}`, `X:${NEW}`]);
    expect(result.interrupted).toBe(true);
  });

  it('deletes no kept copy while the state save before it failed', async () => {
    const world = build({ via: 'taken-back', kind: 'readopt', sharing: 'x+policy', other: 'none', otherAt: 'early', retain: false, fails: 'none', interrupt: false });
    world.options = { stepSaved: () => false };
    await replay(world);
    expect(world.deleted).toEqual([`R:${NEW}`]);
    expect(listed(world)).toEqual(expect.arrayContaining([`X:${NEW}`, `P:${NEW}`]));
  });

  it('lets two custom resources that answer the same id go, of two types', async () => {
    const world = build({
      via: 'taken-back',
      kind: 'readopt',
      sharing: 'x+policy',
      other: 'none',
      otherAt: 'early',
      retain: false,
      fails: 'none',
      interrupt: false,
    });
    const second = 'Custom::Second';
    world.state.R2 = { ...world.state.R!, resourceType: second };
    const r = world.ops.at(-1)!;
    world.ops.push({
      ...r,
      logicalId: 'R2',
      resourceType: second,
      previousState: { ...r.previousState!, physicalId: 'r2-old', resourceType: second },
    });
    world.rows.push({ ...world.rows[0]!, logicalId: 'R2', state: world.ops.at(-1)!.previousState! });
    const result = await replay(world);
    expect([...world.deleted].sort()).toEqual([`P:${NEW}`, `R2:${NEW}`, `R:${NEW}`, `X:${NEW}`]);
    expect(listed(world).filter((row) => !row.endsWith('-old'))).toEqual([]);
    expect(result).toMatchObject({ warnings: 0, failures: 0, skipped: 0 });
  });
});
