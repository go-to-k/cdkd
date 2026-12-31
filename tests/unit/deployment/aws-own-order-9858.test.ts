import { describe, expect, it, vi } from 'vite-plus/test';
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
  const run = async (saved: ResourceState, lock = true) => {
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
    };
    const why = await saveAwsOrder(
      stack,
      [{ resource: reverted, live }],
      deps as never,
      state.resources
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

  it('has nothing to reorder without a baseline, or with a masked one', () => {
    expect(orderableBefore(record(undefined), ['L'], before)).toBeUndefined();
    expect(orderableBefore(record({ L: ['***'] }), ['L'], before)).toBeUndefined();
    expect(orderableBefore(record({ L: ['b'] }), ['L.0'], before)).toEqual(before);
  });
});
