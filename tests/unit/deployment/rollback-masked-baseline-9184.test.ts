import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#9184: the baseline of a resource with a NoEcho value after a rollback. A property
 * back at the template's value is not reported as a change made outside cdkd, one that is not back
 * still is, and nothing the record did not hold is stored.
 */

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/retry.js')>()),
  withRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: vi.fn(async () => []),
}));

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import {
  replayFailedOperations,
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { withRevertedPlainKeys } from '../../../src/deployment/rollback-executor/replay-masked-baseline.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const ID = 'R';
const TYPE = 'AWS::Custom9184::Function';
const SECRET = 'hunter2-plaintext-9184';
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

const masked = { Env: { Token: '***' } };
const clear = { Env: { Token: SECRET } };

interface World {
  declared: Bag;
  snapshot: Bag;
  forward: Bag;
  live: Bag | 'fails';
  extra?: Partial<ResourceState>;
  provider?: Bag;
  /** The record as the failed deploy left it. */
  current?: Partial<ResourceState>;
  noSnapshot?: true;
  routedTo?: 'cc-api';
}

async function rollBack(arm: 'completed' | 'failed', world: World) {
  const record = (properties: Bag, more: Partial<ResourceState> = {}): ResourceState => ({
    physicalId: 'r-1',
    resourceType: TYPE,
    properties,
    attributes: {},
    dependencies: [],
    ...more,
  });
  const previous = record(world.declared, {
    ...(world.noSnapshot !== true && { observedProperties: world.snapshot }),
    ...world.extra,
  });
  const provider = {
    create: vi.fn(),
    delete: vi.fn(),
    update: vi.fn(async () => ({ physicalId: 'r-1' })),
    readCurrentState: vi.fn(async () => {
      if (world.live === 'fails') throw new Error('boom');
      return structuredClone(world.live);
    }),
    ...world.provider,
  };
  const state: Record<string, ResourceState> = { [ID]: record(world.forward, { ...world.extra, ...world.current }) };
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: { getProviderFor: () => ({ provider, ...(world.routedTo && { provisionedBy: world.routedTo }) }) },
    recordEvent: () => {},
  } as unknown as RollbackExecutorContext;
  const op = {
    logicalId: ID,
    changeType: 'UPDATE' as const,
    resourceType: TYPE,
    physicalId: 'r-1',
    previousState: previous,
  };
  const result =
    arm === 'completed'
      ? await replayRollback([{ ...op, properties: world.forward, oldResourceRetained: false }], state, 'S', ctx)
      : await replayFailedOperations([{ ...op, attemptedProperties: world.forward }], state, 'S', ctx);
  expect(result.failures).toBe(0);
  const resource = state[ID]!;
  expect(JSON.stringify(state)).not.toContain(SECRET);
  const changes =
    world.live === 'fails'
      ? []
      : await computeDriftChanges({
          resource,
          logicalId: ID,
          provider: {} as never,
          comparisonBaseline: resource.observedProperties ?? resource.properties,
          aws: structuredClone(world.live),
          resolvePrincipalUniqueId: async () => undefined,
          readContext: buildReadCurrentStateContext({ resources: state } as never, ID),
        });
  return { resource, stored: resource.observedProperties, drift: changes.map((c) => c.path).sort(), provider };
}

beforeEach(() => vi.clearAllMocks());

/** The template's `Memory` is 128, someone set 192, and `state refresh-observed` recorded it. */
const declared = { Memory: 128, Timeout: 3 };
const forward = { Memory: 128, Timeout: 9 };
const snapshot = { Memory: 192, Timeout: 3, ...masked };

describe.each(['completed', 'failed'] as const)('the revert of a %s update', (arm) => {
  it('takes the value the revert put back', async () => {
    const { stored, drift } = await rollBack(arm, {
      declared,
      snapshot,
      forward,
      live: { Memory: 128, Timeout: 3, ...clear },
    });
    expect(stored).toEqual({ Memory: 128, Timeout: 3, ...masked });
    expect(drift).not.toContain('Memory');
  });

  it('takes it in the spelling of AWS', async () => {
    const { stored } = await rollBack(arm, {
      declared: { ...declared, Memory: '128' },
      snapshot,
      forward: { ...forward, Memory: '128' },
      live: { Memory: 128, Timeout: 3, ...clear },
    });
    expect(stored).toEqual({ Memory: 128, Timeout: 3, ...masked });
  });

  it.each([192, 256])('keeps the earlier value where AWS holds %s', async (Memory) => {
    const { stored, drift } = await rollBack(arm, {
      declared,
      snapshot,
      forward,
      live: { Memory, Timeout: 3, ...clear },
    });
    expect(stored).toEqual(snapshot);
    expect(drift.includes('Memory')).toBe(Memory !== 192);
  });

  it('drops an undeclared value the revert cleared, and keeps one it did not', async () => {
    const world = { declared, forward, snapshot: { ...declared, Note: 'outside', ...masked } };
    const cleared = await rollBack(arm, { ...world, live: { ...declared, ...clear } });
    expect(cleared.stored).toEqual({ ...declared, ...masked });
    expect(cleared.drift).not.toContain('Note');
    const other = await rollBack(arm, { ...world, live: { ...declared, Note: SECRET, ...clear } });
    expect(other.stored).toEqual(world.snapshot);
  });

  it('keeps who can reach the resource compared', async () => {
    const world = { declared, forward, snapshot: { ...declared, PubliclyAccessible: false, ...masked } };
    const { stored } = await rollBack(arm, { ...world, live: { ...declared, ...clear } });
    expect(stored).toEqual(world.snapshot);
  });

  it('stores no text the record does not hold, and no member the template does not have', async () => {
    const block = (Net: Bag): Bag => ({ Net, Timeout: 3 });
    const world = {
      declared: block({ Id: 'a' }),
      forward: { ...block({ Id: 'a' }), Timeout: 9 },
      snapshot: { ...block({ Id: 'outside' }), ...masked },
    };
    const own = await rollBack(arm, { ...world, live: { ...block({ Id: 'a' }), ...clear } });
    expect(own.stored).toEqual({ ...block({ Id: 'a' }), ...masked });
    const leaking = await rollBack(arm, { ...world, live: { ...block({ Id: 'a', Echo: SECRET }), ...clear } });
    expect(leaking.stored).toEqual(world.snapshot);
    const added = await rollBack(arm, { ...world, live: { ...block({ Id: 'a', Open: true }), ...clear } });
    expect(added.stored).toEqual(world.snapshot);
  });

  it('leaves a property with a secret of its own alone', async () => {
    const world = { declared, forward, snapshot, live: { Memory: 128, Timeout: 3, ...clear } };
    const { stored } = await rollBack(arm, { ...world, extra: { noEchoLeaves: [['Memory']] } });
    expect(stored).toEqual(snapshot);
  });

  it('keeps a key the read never answers', async () => {
    const { stored } = await rollBack(arm, {
      declared,
      forward,
      snapshot: { ...declared, Hidden: 'h', ...masked },
      live: { ...declared, ...clear },
      provider: { getDriftOnlyReadKeys: () => ['Hidden'] },
    });
    expect(stored).toHaveProperty('Hidden', 'h');
  });

  it('stores no baseline of only the keys recorded since', async () => {
    const { stored, drift } = await rollBack(arm, {
      declared,
      forward,
      snapshot,
      noSnapshot: true,
      extra: { noEchoLeaves: [['Password']] },
      current: { observedProperties: { Memory: 192, Timeout: 9 } },
      live: { Memory: 192, Timeout: 77, ...clear },
    });
    expect(stored).toBeUndefined();
    expect(drift).toEqual(['Memory', 'Timeout']);
  });

  it.each([
    ['', 'outside'],
    [0, 2],
    [false, true],
    [{ List: [], Delay: 0 }, { List: ['c'], Delay: 5 }],
  ])('takes %j where the revert reset an undeclared value', async (reset, outside) => {
    const { stored, drift } = await rollBack(arm, {
      declared,
      forward,
      snapshot: { ...declared, Note: outside, ...masked },
      live: { ...declared, Note: reset, ...clear },
    });
    expect(stored).toEqual({ ...declared, Note: reset, ...masked });
    expect(drift).not.toContain('Note');
  });

  it('lists a dropped key as unset, and a put back one as set', async () => {
    const world = { declared: { ...declared, Desc: 'd' }, forward: { ...forward, Desc: 'd' } };
    const { resource } = await rollBack(arm, {
      ...world,
      snapshot: { ...declared, Note: 'outside', Else: 'x', ...masked },
      extra: { ccUnsetKeysAtCapture: ['Desc', 'Other'], undeclaredWrittenKeys: ['Note', 'Else'] },
      live: { ...world.declared, Else: 'x', ...clear },
    });
    expect(resource.observedProperties).toEqual({ ...world.declared, Else: 'x', ...masked });
    expect(resource.ccUnsetKeysAtCapture).toEqual(['Note', 'Other']);
    expect(resource.undeclaredWrittenKeys).toEqual(['Else']);
  });

  it('stores no member name of an empty block the record does not hold', async () => {
    const world = {
      declared,
      forward,
      snapshot: { ...declared, Note: { a: 'x' }, ...masked },
      live: { ...declared, Note: { [SECRET]: '' }, ...clear },
    };
    const { stored } = await rollBack(arm, world);
    expect(stored).toEqual(world.snapshot);
  });

  it('starts the list of unset keys on a record without one, where the route has it', async () => {
    const world: World = {
      declared,
      forward,
      snapshot: { ...declared, Note: 'outside', ...masked },
      live: { ...declared, ...clear },
    };
    const provider = { getDriftReadbackKeys: () => ['Memory', 'Note', 'Other'] };
    const { resource } = await rollBack(arm, { ...world, provider });
    expect(resource.ccUnsetKeysAtCapture).toEqual(['Note']);
    const { resource: without } = await rollBack(arm, world);
    expect(without.ccUnsetKeysAtCapture).toBeUndefined();
  });

  it('keeps the mark of a key another writer sets, where it reads as 0', async () => {
    const { resource } = await rollBack(arm, {
      declared,
      forward,
      snapshot: { ...declared, Count: 4, ...masked },
      extra: { undeclaredWrittenKeys: ['Count'] },
      live: { ...declared, Count: 0, ...clear },
    });
    expect(resource.observedProperties).toHaveProperty('Count', 0);
    expect(resource.undeclaredWrittenKeys).toEqual(['Count']);
  });

  it.each([false, 0, ''])('marks no key it takes as %j over an empty one', async (reset) => {
    const { resource } = await rollBack(arm, {
      declared,
      forward,
      snapshot: { ...declared, Note: [], ...masked },
      live: { ...declared, Note: reset, ...clear },
    });
    expect(resource.observedProperties).toHaveProperty('Note', reset);
    expect(resource.undeclaredWrittenKeys).toBeUndefined();
  });

  it.each(['Note', 'Memory[Id=x]', 'Memory (Policy, us-east-1)'])('keeps the baseline where the read could not answer %s', async (name) => {
    const live = { ...declared, ...clear };
    const { stored } = await rollBack(arm, {
      declared,
      forward,
      snapshot: { ...snapshot, Note: 'outside' },
      live,
      provider: {
        readCurrentState: vi.fn(async (...args: unknown[]) => {
          (args[4] as { unreadKeys?: Set<string> }).unreadKeys?.add(name);
          return structuredClone(live);
        }),
      },
    });
    expect(stored?.['Note']).toBe(name === 'Note' ? 'outside' : undefined);
    expect(stored?.['Memory']).toBe(name === 'Note' ? 128 : 192);
  });

  it('settles the marks of an unread and a newly read member at a key it takes', async () => {
    const { resource } = await rollBack(arm, {
      declared,
      forward,
      snapshot: { ...declared, Net: { Late: 'outside' }, ...masked },
      extra: { unreadKeysAtCapture: ['Net[Id=x]', 'Net (Policy, us-east-1)', 'Other'] },
      live: { ...declared, ...clear },
      provider: { getDriftLateReadPaths: () => ['Net.Late'] },
    });
    expect(resource.observedProperties).not.toHaveProperty('Net');
    expect(resource.unreadKeysAtCapture).toEqual(['Other']);
    expect(resource.lateReadPathsUnsetAtCapture).toEqual(['Net.Late']);
  });

  it('keeps the baseline of a property with an undeclared member not back', async () => {
    const world = {
      declared: { ...declared, Net: { Id: 'a' } },
      forward: { ...forward, Net: { Id: 'a' } },
      snapshot: { ...declared, Net: { Id: 'outside', Id2: 'outside' }, ...masked },
    };
    const live = { ...declared, Net: { Id: 'a', Id2: 'a' }, ...clear };
    const { stored } = await rollBack(arm, { ...world, live });
    expect(stored).toEqual(world.snapshot);
  });

  it.each<[string, Partial<World>]>([
    ['another route', { extra: { provisionedBy: 'sdk' }, routedTo: 'cc-api' }],
    [
      'a replacement',
      { provider: { update: vi.fn(async () => ({ physicalId: 'r-2', wasReplaced: true })) } },
    ],
  ])('settles nothing after %s', async (_name, more) => {
    const { stored } = await rollBack(arm, {
      declared,
      forward,
      snapshot,
      live: { ...declared, ...clear },
      ...more,
    });
    expect(stored?.['Memory']).not.toBe(declared.Memory);
  });

  it('stores no name and no number the record does not hold', async () => {
    const world = {
      declared: { ...declared, Net: { Id: 'a' } },
      forward: { ...forward, Net: { Id: 'a' } },
      snapshot: { ...declared, Net: { Id: 'outside', Pin: 1111 }, ...masked },
      provider: { getDriftUnknownPaths: () => ['Net.Pin', 'Net.x-4242'] },
    };
    for (const extra of [{ Pin: 4242 }, { 'x-4242': 'a' }]) {
      const { stored } = await rollBack(arm, {
        ...world,
        live: { ...declared, Net: { Id: 'a', ...extra }, ...clear },
      });
      expect(stored).toEqual(world.snapshot);
    }
  });

  it('keeps the baseline of a setting only the failed deploy declared', async () => {
    const { stored } = await rollBack(arm, {
      declared,
      forward: { ...forward, Note: 'forward' },
      snapshot: { ...declared, Note: 'outside', ...masked },
      live: { ...declared, ...clear },
    });
    expect(stored).toHaveProperty('Note', 'outside');
  });

  it('keeps the earlier value at a property AWS has not settled', async () => {
    const { stored } = await rollBack(arm, {
      declared,
      forward,
      snapshot,
      live: { ...declared, ...clear },
      extra: { unsettledProperties: ['Memory'] },
      provider: { update: vi.fn(async () => ({ physicalId: 'r-1', leftUnsettled: ['Memory'] })) },
    });
    expect(stored).toEqual(snapshot);
  });

  it('keeps the earlier baseline where the read or the comparison fails', async () => {
    const failed = await rollBack(arm, { declared, snapshot, forward, live: 'fails' });
    expect(failed.stored).toEqual(snapshot);
    const uncompared = await rollBack(arm, {
      declared,
      snapshot,
      forward,
      live: { Memory: 128, Timeout: 3, ...clear },
      provider: {
        getDriftUnknownPaths: () => {
          throw new Error('compare');
        },
      },
    });
    expect(uncompared.stored).toEqual(snapshot);
  });
});

it('does not take a value the redaction changes', async () => {
  const record: ResourceState = {
    physicalId: 'r-1',
    resourceType: TYPE,
    properties: { Memory: 'plain-9184', Timeout: 3 },
    observedProperties: { Memory: 'outside', Timeout: 4 },
    attributes: {},
    dependencies: [],
  };
  const settle = (secrets: Map<string, string>) =>
    withRevertedPlainKeys({
      logicalId: ID,
      record,
      read: { Memory: 'plain-9184', Timeout: 3 },
      reverted: [{ Memory: 'plain-9184', Timeout: 3 }],
      keptAsIs: new Set(),
      secrets,
      provider: {} as never,
      readContext: buildReadCurrentStateContext({ resources: { [ID]: record } } as never, ID),
    });
  const expression = '{{resolve:secretsmanager:s:SecretString:p}}';
  expect((await settle(new Map())).observedProperties).toEqual({ Memory: 'plain-9184', Timeout: 3 });
  expect((await settle(new Map([['plain-9184', expression]]))).observedProperties).toEqual({
    Memory: 'outside',
    Timeout: 3,
  });
});
