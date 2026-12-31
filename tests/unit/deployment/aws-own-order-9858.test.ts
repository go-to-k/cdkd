import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { sentDiffPaths, verifyRevertedStack } from '../../../src/cli/commands/drift/revert-verify.js';
import { baselineAfterRevert } from '../../../src/deployment/rollback-executor/replay-revert-unapplied.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { orderableBefore, saveAwsOrder } from '../../../src/cli/commands/drift/revert-own-order.js';
import { inSentOrder } from '../../../src/deployment/aws-own-order.js';
import { inOwnOrder } from '../../../src/deployment/shown-spelling.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#9858: which reads count as AWS's own order of what was sent.

const TYPE = 'AWS::Test::Thing';
const order = (sent: unknown, shown: unknown, ...earlier: unknown[]) =>
  inSentOrder({ resourceType: TYPE, name: 'L', sent, shown, earlier });

describe('inSentOrder', () => {
  it('puts the elements sent back in the order sent', () => {
    expect(order(['b', 'c', 'a'], ['a', 'b', 'c'], ['b'])).toEqual(['b', 'c', 'a']);
    expect(order(['b', 'a'], ['a', 'b'], undefined)).toEqual(['b', 'a']);
  });

  it('leaves a read an earlier value may explain', () => {
    const shown = ['a', 'b'];
    expect(order(['b', 'a'], shown, ['a', 'b'])).toBe(shown);
    expect(order(['b', 'a'], shown, ['c'], ['a', 'b'])).toBe(shown);
  });

  it('knows an earlier element AWS added a member to', () => {
    const shown = [{ Id: 'a' }, { Id: 'b' }];
    const earlier = [
      { Id: 'a', Filled: true },
      { Id: 'b', Filled: true },
    ];
    expect(order([{ Id: 'b' }, { Id: 'a' }], shown, earlier)).toBe(shown);
  });

  it('leaves a read with another element, or another count of one', () => {
    for (const shown of [['a', 'z'], ['a', 'a', 'b'], ['a', 'a']]) {
      expect(order(['b', 'a'], shown, ['c'])).toBe(shown);
    }
    const shown = ['a', 'b', 'b'];
    expect(order(['b', 'a', 'a'], shown, ['c'])).toBe(shown);
  });

  it('asks for each nested list whether the write changed it', () => {
    const entry = (Id: string, Ports: number[]) => ({ Id, Ports });
    // The outer list gained an entry; the ports of `a` only changed their order.
    const sent = [entry('b', [1]), entry('a', [2, 1])];
    const shown = [entry('a', [1, 2]), entry('b', [1])];
    expect(order(sent, shown, [entry('a', [1, 2])])).toEqual([
      entry('b', [1]),
      entry('a', [1, 2]),
    ]);
    expect(order(sent, shown, [entry('a', [3])])).toEqual(sent);
  });

  it('knows an earlier list inside a list', () => {
    const shown = [['event', 'ref', 'path']];
    expect(order([['event', 'path', 'ref']], shown, [['event', 'ref', 'path']])).toBe(shown);
    expect(order([['event', 'path', 'ref']], shown, [['event']])).toEqual([
      ['event', 'path', 'ref'],
    ]);
  });

  it('takes the text and the number of a scalar as one', () => {
    expect(order(['2', '1'], [1, 2], [])).toEqual([2, 1]);
  });

  it('decides nothing over a masked or unresolved earlier value', () => {
    const shown = ['a', 'b'];
    for (const earlier of [['***'], ['{{resolve:ssm:/x}}']]) {
      expect(order(['b', 'a'], shown, earlier)).toBe(shown);
    }
  });

  it('keeps the order of a list a table says is kept, under a map key too', () => {
    const at = (resourceType: string, name: string, wrap: (list: string[]) => unknown) =>
      inSentOrder({
        resourceType,
        name,
        sent: wrap(['b', 'a']),
        shown: wrap(['a', 'b']),
        earlier: [undefined],
      });
    expect(at('AWS::Lambda::Function', 'Layers', (list) => list)).toEqual(['a', 'b']);
    expect(at('AWS::ECS::Service', 'PlacementStrategies', (list) => list)).toEqual(['a', 'b']);
    const behaviors = (CacheBehaviors: string[]) => ({ CacheBehaviors });
    expect(at('AWS::CloudFront::Distribution', 'DistributionConfig', behaviors)).toEqual(
      behaviors(['a', 'b'])
    );
    const rules = (Rules: string[]) => ({ 'idp:x': { RulesConfiguration: { Rules } } });
    expect(at('AWS::Cognito::IdentityPoolRoleAttachment', 'RoleMappings', rules)).toEqual(
      rules(['a', 'b'])
    );
    expect(at('AWS::Cognito::IdentityPoolRoleAttachment', 'Other', rules)).toEqual(
      rules(['b', 'a'])
    );
  });
});

describe('inOwnOrder', () => {
  const sides = { named: [['c']], before: ['c'], beforeRead: true, unsettled: false };
  const own = (over: Partial<typeof sides>) =>
    inOwnOrder(TYPE, 'L', ['b', 'a'], ['a', 'b'], { ...sides, ...over });

  it('needs every value AWS may have held', () => {
    expect(own({})).toEqual(['b', 'a']);
    expect(own({ unsettled: true })).toEqual(['a', 'b']);
    expect(own({ beforeRead: false })).toEqual(['a', 'b']);
    expect(own({ named: [] })).toEqual(['a', 'b']);
    expect(own({ before: ['b', 'a'] })).toEqual(['a', 'b']);
  });
});

describe('the baseline after a revert', () => {
  const record = (observed: Record<string, unknown> | undefined): ResourceState => ({
    physicalId: 'id',
    resourceType: TYPE,
    properties: { L: ['b', 'c'] },
    ...(observed && { observedProperties: observed }),
  });
  const stack = { stackName: 'S', region: 'us-east-1' };
  const live = { L: ['b', 'c'], Other: 'changed since' };
  const before = { L: ['z'] };
  const reverted = {
    ...stack,
    logicalId: 'R',
    resourceType: TYPE,
    paths: ['L'],
    before,
    differsFromSent: () => [],
  };
  const run = async (saved: ResourceState, lock = true, recorded = saved, read: object = live) => {
    const state = {
      version: 19,
      stackName: 'S',
      resources: { R: saved, Kept: record({ L: ['x'] }) },
      outputs: {},
      skippedOutputs: { Old: 'why' },
      lastModified: 1,
    } as unknown as StackState;
    const deps = {
      stateBackend: {
        getState: vi.fn(async () => ({ state, etag: 'e1' })),
        saveState: vi.fn(async () => 'e2'),
      },
      lockManager: { acquireLock: vi.fn(async () => lock), releaseLock: vi.fn(async () => {}) },
      owner: 'me',
      logger: { warn: vi.fn() },
    };
    const why = await saveAwsOrder(
      stack,
      [{ resource: reverted, live: read as Record<string, unknown> }],
      deps as never,
      { R: recorded }
    );
    return { why, deps };
  };

  it('takes the order AWS shows and nothing else of the read', async () => {
    const { why, deps } = await run(record({ L: ['c', 'b'], Other: 'recorded' }));
    expect(why).toBeUndefined();
    const [, , saved, options] = deps.stateBackend.saveState.mock.calls[0] as unknown as [
      string,
      string,
      StackState,
      unknown,
    ];
    expect(saved.resources['R']!.observedProperties).toEqual({ L: ['b', 'c'], Other: 'recorded' });
    expect(saved.resources['R']!.properties).toEqual({ L: ['b', 'c'] });
    expect(saved.resources['Kept']!.observedProperties).toEqual({ L: ['x'] });
    expect(saved).not.toHaveProperty('skippedOutputs');
    expect(options).toEqual({ expectedEtag: 'e1' });
    expect(deps.lockManager.releaseLock).toHaveBeenCalledTimes(1);
  });

  it('takes no lock where the order is the recorded one', async () => {
    const { why, deps } = await run(record({ L: ['b', 'c'] }));
    expect(why).toBeUndefined();
    expect(deps.lockManager.acquireLock).not.toHaveBeenCalled();
  });

  it('says so where another run holds the lock', async () => {
    const { why, deps } = await run(record({ L: ['c', 'b'] }), false);
    expect(why).toContain('lock');
    expect(deps.stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('leaves a record another run wrote after the revert', async () => {
    const recorded = record({ L: ['c', 'b'] });
    for (const written of [
      { properties: { L: ['c', 'b'] } },
      { physicalId: 'other' },
    ]) {
      const { why, deps } = await run({ ...recorded, ...written }, true, recorded);
      expect(why).toContain('another run');
      expect(deps.stateBackend.saveState).not.toHaveBeenCalled();
      expect(deps.lockManager.releaseLock).toHaveBeenCalledTimes(1);
    }
  });

  it('leaves a baseline another run accepted after the revert', async () => {
    const recorded = record({ L: ['b', 'c', 'a'] });
    const accepted = { ...recorded, observedProperties: { L: ['c', 'a', 'b'] } };
    const { why, deps } = await run(accepted, true, recorded, { L: ['a', 'b', 'c'] });
    expect(why).toContain('another run has changed the record of R');
    expect(deps.stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('still reports a masked list whose order alone was changed, beside another key', () => {
    const baseline = { L: ['a', '{{resolve:secretsmanager:s}}'], D: 'new' };
    const saved = { ...record(baseline), properties: baseline };
    const own = orderableBefore(saved, ['L', 'D'], { L: ['s', 'a'], D: 'old' });
    expect(own).toEqual({ D: 'old' });
    const provider = {} as unknown as ResourceProvider;
    const paths = sentDiffPaths(
      { L: ['a', 's'], D: 'new' },
      { L: ['s', 'a'], D: 'new' },
      ['L', 'D'],
      provider,
      TYPE,
      baseline,
      undefined,
      undefined,
      undefined,
      own
    );
    expect(paths).toEqual(['L']);
  });

  it('has nothing to reorder without a baseline, or with a masked one', () => {
    expect(orderableBefore(record(undefined), ['L'], before)).toBeUndefined();
    expect(orderableBefore(record({ L: ['***'] }), ['L'], before)).toBeUndefined();
    expect(orderableBefore(record({ L: ['b'] }), ['L.0'], before)).toEqual(before);
  });
});

describe('the baseline after a rollback', () => {
  const after = async (
    restored: Record<string, unknown>,
    reverted: Array<Record<string, unknown> | undefined>,
    read: Record<string, unknown>
  ) => {
    const { baseline } = await baselineAfterRevert({
      logicalId: 'R',
      record: {
        physicalId: 'id',
        resourceType: TYPE,
        properties: restored,
        observedProperties: restored,
      },
      earlier: restored,
      proof: restored,
      reverted,
      converged: new Set(),
      read,
      provider: {} as unknown as ResourceProvider,
      logger: { debug: () => {}, warn: () => {} },
    });
    return baseline;
  };

  it('takes the order AWS shows only where every undone update is known', async () => {
    const [restored, read] = [{ L: ['b', 'a'] }, { L: ['a', 'b'] }];
    expect(await after(restored, [{ L: ['z'] }], read)).toEqual(read);
    expect(await after(restored, [{ L: ['z'] }, undefined], read)).toEqual(restored);
  });

  it('keeps the restored value where AWS did not take a member beside the list', async () => {
    const restored = { K: { L: ['b', 'a'], S: 'new' } };
    const read = { K: { L: ['a', 'b'], S: 'old' } };
    expect(await after(restored, [{ K: { L: ['z'], S: 'old' } }], read)).toEqual(restored);
  });
});

describe('the order a revert check reports, over its re-reads', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => void vi.useRealTimers());

  const seenAfter = async (...rounds: unknown[][]) => {
    const of = (logicalId: string, differs: (live: Record<string, unknown>) => string[]) => ({
      stackName: 'S',
      region: 'us-east-1',
      logicalId,
      resourceType: TYPE,
      paths: ['L'],
      driftedBefore: ['L'],
      before: { L: ['z'] },
      differsFromSent: differs,
    });
    const logger = { getLevel: () => 'info', setLevel: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let round = 0;
    const done = verifyRevertedStack(
      'S',
      'us-east-1',
      [of('R', () => []), of('Q', () => ['L'])] as never,
      (async () => ({ outcomes: rounds[Math.min(round++, rounds.length - 1)] })) as never,
      logger as never
    );
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(10_000);
    return ((await done).asSent ?? []).map(({ resource, live }) => [resource.logicalId, live]);
  };
  const drifted = (logicalId: string, L: string[], ...paths: string[]) => ({
    kind: 'drifted',
    logicalId,
    resourceType: TYPE,
    awsProperties: { L },
    changes: ['L', ...paths].map((path) => ({ path, stateValue: 1, awsValue: 2 })),
  });
  const other = drifted('Q', ['z']);

  it('takes the last one, of a resource already settled too', async () => {
    const first = [drifted('R', ['b', 'a']), other];
    expect(await seenAfter(first)).toEqual([['R', { L: ['b', 'a'] }]]);
    expect(await seenAfter(first, [{ kind: 'clean', logicalId: 'R' }, other])).toEqual([]);
    expect(await seenAfter(first, [drifted('R', ['a', 'b']), other])).toEqual([
      ['R', { L: ['a', 'b'] }],
    ]);
  });

  it('keeps an earlier one where a later re-read of the resource fails', async () => {
    const unread = { kind: 'notCompared', logicalId: 'R', resourceType: TYPE, reason: 'readFailed' };
    const rounds = [[drifted('R', ['b', 'a'], 'New'), other], [unread, other]];
    expect(await seenAfter(...rounds)).toEqual([['R', { L: ['b', 'a'] }]]);
  });
});
