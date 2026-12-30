/**
 * go-to-k/cdkd#5380: a rollback revert hands `update()` the keys a failed
 * deploy left unsettled (`UpdateContext.unsettledProperties`), since the
 * record it builds clears them: the provider converges them against AWS even
 * when the two bags agree there. A failed revert leaves the record, and its
 * names, as they were.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { UpdateContext } from '../../../src/types/resource.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const ENC = 'DeliveryStreamEncryptionConfigurationInput';

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: TYPE,
    properties: { DeliveryStreamName: 'phys' },
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as RollbackExecutorContext['logger'];

function ctxWith(update: unknown, hooks: Record<string, unknown> = {}): RollbackExecutorContext {
  return {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider: { update, ...hooks } }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: vi.fn(),
  };
}

const failedOp = (): FailedOperation[] => [
  {
    logicalId: 'S',
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: 'phys',
    previousState: res(),
    // The failed convergence's attempted bag equals the restored one.
    attemptedProperties: { DeliveryStreamName: 'phys' },
  } as unknown as FailedOperation,
];

describe('--revert-failed converges what a failed deploy left unsettled (go-to-k/cdkd#5380)', () => {
  it('hands the carried key to update() and clears it once the revert succeeded', async () => {
    let seen: UpdateContext | undefined;
    const update = vi.fn(async (...args: unknown[]) => {
      seen = args[5] as UpdateContext;
      return { physicalId: 'phys', wasReplaced: false };
    });
    const state = { S: res({ unsettledProperties: [ENC] }) };
    const result = await replayFailedOperations(failedOp(), state, 'stack', ctxWith(update));
    expect(result.failures).toBe(0);
    expect(update).toHaveBeenCalledOnce();
    expect([...(seen?.unsettledProperties ?? [])]).toEqual([ENC]);
    // go-to-k/cdkd#8876: the previous side is what the failed update meant to send.
    expect(seen?.previousIsAttempted).toBe(true);
    expect(state.S).not.toHaveProperty('unsettledProperties');
  });

  it('a revert that fails keeps the key on the record', async () => {
    const update = vi.fn(async () => {
      throw new Error('AccessDenied');
    });
    const state = { S: res({ unsettledProperties: [ENC] }) };
    await replayFailedOperations(failedOp(), state, 'stack', ctxWith(update));
    expect(update).toHaveBeenCalled();
    expect(state.S.unsettledProperties).toEqual([ENC]);
  });

  it('a record with nothing unsettled hands no unsettledProperties', async () => {
    let seen: UpdateContext | undefined;
    const update = vi.fn(async (...args: unknown[]) => {
      seen = args[5] as UpdateContext;
      return { physicalId: 'phys', wasReplaced: false };
    });
    await replayFailedOperations(failedOp(), { S: res() }, 'stack', ctxWith(update));
    expect(update).toHaveBeenCalledOnce();
    expect(seen).not.toHaveProperty('unsettledProperties');
  });
});

describe('the revert of a completed UPDATE converges what its previous record names unsettled', () => {
  it('hands the previous record\'s key to update()', async () => {
    let seen: UpdateContext | undefined;
    const update = vi.fn(async (...args: unknown[]) => {
      seen = args[5] as UpdateContext;
      return { physicalId: 'phys', wasReplaced: false };
    });
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: { DeliveryStreamName: 'phys', Note: 'a' }, unsettledProperties: [ENC] }),
      } as unknown as CompletedOperation,
    ];
    const state = { S: res({ properties: { DeliveryStreamName: 'phys', Note: 'b' } }) };
    const result = await replayRollback(ops, state, 'stack', ctxWith(update));
    expect(result.failures).toBe(0);
    expect([...(seen?.unsettledProperties ?? [])]).toEqual([ENC]);
    expect(seen).not.toHaveProperty('previousIsAttempted');
    expect(state.S).not.toHaveProperty('unsettledProperties');
  });
});

describe('--revert-failed takes the convergence step before the removal step (go-to-k/cdkd#5487)', () => {
  it('hands update() the live value of an unsettled key as the previous side', async () => {
    let previous: Record<string, unknown> | undefined;
    const update = vi.fn(async (...args: unknown[]) => {
      previous = args[4] as Record<string, unknown>;
      return { physicalId: 'phys', wasReplaced: false };
    });
    const state = { S: res({ unsettledProperties: [ENC] }) };
    await replayFailedOperations(
      failedOp(),
      state,
      'stack',
      ctxWith(update, {
        readCurrentState: async () => ({ DeliveryStreamName: 'phys', [ENC]: { KeyType: 'AWS_OWNED_CMK' } }),
      })
    );
    expect(previous?.[ENC]).toEqual({ KeyType: 'AWS_OWNED_CMK' });
  });

  it('refuses the revert while the key is in transition, keeping the name', async () => {
    const update = vi.fn(async () => ({ physicalId: 'phys', wasReplaced: false }));
    const state = { S: res({ unsettledProperties: [ENC] }) };
    await replayFailedOperations(
      failedOp(),
      state,
      'stack',
      ctxWith(update, {
        unsettledInTransition: async (_p: string, _l: string, _t: string, n: ReadonlySet<string>) => n,
      })
    );
    expect(update).not.toHaveBeenCalled();
    expect(state.S.unsettledProperties).toEqual([ENC]);
  });
});

describe('a rollback revert settles an unsettled name only on proof (go-to-k/cdkd#5487)', () => {
  /** AWS holds `before` until update() runs, then `after`. */
  function aws(before: Record<string, unknown>, after: Record<string, unknown>) {
    let live = before;
    return {
      update: vi.fn(async () => {
        live = after;
        return { physicalId: 'phys', wasReplaced: false };
      }),
      hooks: { readCurrentState: async () => ({ ...live }) },
    };
  }
  const failedNote = (): FailedOperation[] => [
    {
      logicalId: 'S',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'phys',
      previousState: res({ properties: { DeliveryStreamName: 'phys', Note: 'a' } }),
      attemptedProperties: { DeliveryStreamName: 'phys', Note: 'b' },
    } as unknown as FailedOperation,
  ];
  const record = () => res({ properties: { DeliveryStreamName: 'phys', Note: 'b' }, unsettledProperties: ['Note'] });

  it('--revert-failed: cleared once AWS holds the restored value', async () => {
    const f = aws({ DeliveryStreamName: 'phys', Note: 'b' }, { DeliveryStreamName: 'phys', Note: 'a' });
    const state = { S: record() };
    await replayFailedOperations(failedNote(), state, 'stack', ctxWith(f.update, f.hooks));
    expect(f.update).toHaveBeenCalledOnce();
    expect(state.S).not.toHaveProperty('unsettledProperties');
  });

  it('--revert-failed: kept when AWS still shows another value after a successful call', async () => {
    const f = aws({ DeliveryStreamName: 'phys', Note: 'b' }, { DeliveryStreamName: 'phys', Note: 'b' });
    const state = { S: record() };
    await replayFailedOperations(failedNote(), state, 'stack', ctxWith(f.update, f.hooks));
    expect(f.update).toHaveBeenCalledOnce();
    expect(state.S.unsettledProperties).toEqual(['Note']);
  });

  it.each([
    ['cleared once AWS holds the restored value', { Note: 'a' }, undefined],
    ['kept when AWS still shows another value', { Note: 'b' }, ['Note']],
  ])('revert of a completed UPDATE: %s', async (_l, after, expected) => {
    const f = aws({ DeliveryStreamName: 'phys', Note: 'b' }, { DeliveryStreamName: 'phys', ...after });
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: { DeliveryStreamName: 'phys', Note: 'a' }, unsettledProperties: ['Note'] }),
      } as unknown as CompletedOperation,
    ];
    const state = { S: res({ properties: { DeliveryStreamName: 'phys', Note: 'b' } }) };
    await replayRollback(ops, state, 'stack', ctxWith(f.update, f.hooks));
    expect(f.update).toHaveBeenCalledOnce();
    expect(state.S.unsettledProperties).toEqual(expected);
  });
});

describe('a rollback revert carries attempted items (go-to-k/cdkd#5498)', () => {
  const failedNote = (previousState: ResourceState): FailedOperation[] => [
    {
      logicalId: 'S',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'phys',
      previousState,
      attemptedProperties: { DeliveryStreamName: 'phys', Note: 'b' },
    } as unknown as FailedOperation,
  ];
  const recorded = () =>
    res({
      properties: { DeliveryStreamName: 'phys', Note: 'b' },
      unsettledProperties: ['Note'],
      unsettledItems: { Note: ['x'] },
    });
  /** AWS holds `before` until update(), then `after`; readUnsettled sees the items. */
  function aws(after: Record<string, unknown>) {
    let live: Record<string, unknown> = { DeliveryStreamName: 'phys', Note: 'b' };
    const seen: Array<ReadonlyMap<string, ReadonlySet<string>> | undefined> = [];
    return {
      seen,
      update: vi.fn(async () => {
        live = { DeliveryStreamName: 'phys', ...after };
        return { physicalId: 'phys', wasReplaced: false };
      }),
      hooks: {
        readUnsettled: async (...args: unknown[]) => {
          seen.push(args[6] as ReadonlyMap<string, ReadonlySet<string>> | undefined);
          return { ...live };
        },
      },
    };
  }
  const items = (m: ReadonlyMap<string, ReadonlySet<string>> | undefined) =>
    Object.fromEntries([...(m ?? [])].map(([k, v]) => [k, [...v]]));

  it('--revert-failed hands the items to the convergence read and keeps them while unproven', async () => {
    const f = aws({ Note: 'b' });
    const state = { S: recorded() };
    await replayFailedOperations(failedNote(res({ properties: { DeliveryStreamName: 'phys', Note: 'a' } })), state, 'stack', ctxWith(f.update, f.hooks));
    expect(f.update).toHaveBeenCalledOnce();
    expect(f.seen.length).toBeGreaterThan(0);
    for (const m of f.seen) expect(items(m)).toEqual({ Note: ['x'] });
    expect(state.S.unsettledProperties).toEqual(['Note']);
    expect(state.S.unsettledItems).toEqual({ Note: ['x'] });
  });

  it('--revert-failed takes the attempted values for what was sent, and does not call them lost', async () => {
    const before = { DeliveryStreamName: 'phys', Note: { K: 1 } };
    const [op] = failedNote(res({ properties: before }));
    const state = { S: res({ properties: before, unsettledProperties: ['Note'] }) };
    let live: Record<string, unknown> = { K: 1, Hidden: 'x' };
    const update = vi.fn(async (..._args: unknown[]) => {
      live = { K: 1 };
      return { physicalId: 'phys', wasReplaced: false };
    });
    const ctx = ctxWith(update, {
      unsettledReadHides: () => true,
      readUnsettled: async () => ({ Note: { ...live } }),
    });
    const warn = vi.spyOn(ctx.logger, 'warn');
    const attemptedProperties = { ...before, Note: { K: 2, Hidden: 'x' } };
    await replayFailedOperations([{ ...op!, attemptedProperties }], state, 'stack', ctx);
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0]![4]).toMatchObject({ Note: { K: 1, Hidden: 'x' } });
    expect(warn.mock.calls.join()).not.toContain('no longer has what it sent');
  });

  it("--revert-failed leaves a hidden member AWS holds at another tool's value, and says so", async () => {
    const before = { DeliveryStreamName: 'phys', Note: { K: 1 } };
    const [op] = failedNote(res({ properties: before }));
    const state = { S: res({ properties: before, unsettledProperties: ['Note'] }) };
    const update = vi.fn(async (..._args: unknown[]) => ({ physicalId: 'phys', wasReplaced: false }));
    const ctx = ctxWith(update, {
      unsettledReadHides: () => true,
      readUnsettled: async () => ({ Note: { K: 1, Hidden: 'theirs' } }),
    });
    const warn = vi.spyOn(ctx.logger, 'warn');
    const attemptedProperties = { ...before, Note: { K: 2, Hidden: 'x' } };
    await replayFailedOperations([{ ...op!, attemptedProperties }], state, 'stack', ctx);
    expect(update.mock.calls[0]![4]).toMatchObject({ Note: { K: 1 } });
    expect(update.mock.calls[0]![4]).not.toHaveProperty('Note.Hidden');
    expect(warn.mock.calls.join()).toContain('set Note.Hidden, and AWS holds something other than');
  });

  it('--revert-failed drops the items once proven', async () => {
    const f = aws({ Note: 'a' });
    const state = { S: recorded() };
    await replayFailedOperations(failedNote(res({ properties: { DeliveryStreamName: 'phys', Note: 'a' } })), state, 'stack', ctxWith(f.update, f.hooks));
    expect(state.S).not.toHaveProperty('unsettledProperties');
    expect(state.S).not.toHaveProperty('unsettledItems');
  });

  it.each([
    ['kept while unproven', { Note: 'b' }, { Note: ['x'] }],
    ['dropped once proven', { Note: 'a' }, undefined],
  ])('revert of a completed UPDATE: the previous record\'s items are %s', async (_l, after, expected) => {
    const f = aws(after);
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({
          properties: { DeliveryStreamName: 'phys', Note: 'a' },
          unsettledProperties: ['Note'],
          unsettledItems: { Note: ['x'] },
        }),
      } as unknown as CompletedOperation,
    ];
    const state = { S: res({ properties: { DeliveryStreamName: 'phys', Note: 'b' } }) };
    await replayRollback(ops, state, 'stack', ctxWith(f.update, f.hooks));
    for (const m of f.seen) expect(items(m)).toEqual({ Note: ['x'] });
    expect(f.seen.length).toBeGreaterThan(0);
    expect(state.S.unsettledItems).toEqual(expected);
  });
});

describe('a rollback revert and what AWS holds beside the template (go-to-k/cdkd#9794)', () => {
  const bag = (Mode: string, more: Record<string, unknown> = {}, item: Record<string, unknown> = {}) => ({
    Config: { Mode, List: [{ Id: '1', ...item }], ...more },
  });
  const filled = (Mode: string, more: Record<string, unknown> = {}) =>
    bag(Mode, { Filled: 'aws', ...more }, { Kept: 'k' });
  const previousState = res({
    properties: bag('a'),
    observedProperties: filled('a'),
    unsettledProperties: ['Config'],
  });
  const op = {
    logicalId: 'S',
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: 'phys',
    previousState,
  };
  const routes = [
    [
      'a completed update',
      (state: Record<string, ResourceState>, ctx: RollbackExecutorContext) =>
        replayRollback([op as unknown as CompletedOperation], state, 'stack', ctx),
    ],
    [
      'a failed update',
      (state: Record<string, ResourceState>, ctx: RollbackExecutorContext) =>
        replayFailedOperations(
          [{ ...op, attemptedProperties: bag('b', { Added: 'x' }) } as unknown as FailedOperation],
          state,
          'stack',
          ctx
        ),
    ],
  ] as const;

  async function run(route: (typeof routes)[number][1], lands: boolean) {
    let live = filled('b', { Added: 'x' });
    const update = vi.fn(async (..._args: unknown[]) => {
      if (lands) live = filled('a');
      return {
        physicalId: 'phys',
        wasReplaced: false,
        keptMembers: [{ path: ['Config', 'List', 0, 'Kept'], value: 'k' }],
      };
    });
    // A failed update leaves the values before it on the record.
    const properties = route === routes[1][1] ? bag('a') : bag('b', { Added: 'x' });
    const state = { S: res({ properties, unsettledProperties: ['Config'] }) };
    await route(state, ctxWith(update, { readCurrentState: async () => structuredClone(live) }));
    expect(update).toHaveBeenCalledOnce();
    return { previous: update.mock.calls[0]![4], record: state.S };
  }

  it('a kept value two failed updates ago stays marked over both reverts', async () => {
    const at = (Mode: string, item: Record<string, unknown> = {}) => bag(Mode, {}, item);
    const failed = (sent: Record<string, unknown>, before: Partial<ResourceState>) =>
      ({
        ...op,
        previousState: res({ properties: at('a'), observedProperties: at('a'), ...before }),
        attemptedProperties: sent,
      }) as unknown as FailedOperation;
    // The first failed update set `Kept`; the second one does not name it.
    const older = failed(at('b', { Kept: 'k' }), {});
    const newer = failed(at('c'), { unsettledProperties: ['Config'] });
    let live = at('c', { Kept: 'k' });
    const update = vi.fn(async () => {
      live = at('a', { Kept: 'k' });
      return { physicalId: 'phys', wasReplaced: false, keptMembers: [{ path: ['Config', 'List', 0, 'Kept'] }] };
    });
    const state = { S: res({ properties: at('a'), observedProperties: at('a'), unsettledProperties: ['Config'] }) };
    const ctx = ctxWith(update, { readCurrentState: async () => structuredClone(live) });
    await replayFailedOperations([newer], state, 'stack', ctx);
    expect(state.S.unsettledProperties).toEqual(['Config']);
    await replayFailedOperations([older], state, 'stack', ctx);
    expect(state.S.unsettledProperties).toEqual(['Config']);
  });

  it.each(routes.flatMap(([name, route]) => [undefined, filled('a')].map((saved) => [name, saved === undefined ? 'no' : 'another', route, saved] as const)))(
    '%s: a kept value stays marked where the unsettled record has %s baseline value for it',
    async (_name, _saved, route, saved) => {
      const before = res({ properties: bag('a'), observedProperties: saved, unsettledProperties: ['Config'] });
      const shown = bag('a', { Filled: 'aws' }, { Kept: 'failed' });
      let live = bag('b', { Added: 'x', Filled: 'aws' }, { Kept: 'failed' });
      const update = vi.fn(async () => {
        live = shown;
        return { physicalId: 'phys', wasReplaced: false, keptMembers: [{ path: ['Config', 'List', 0, 'Kept'] }] };
      });
      const previous = op.previousState;
      op.previousState = before;
      try {
        const properties = route === routes[1][1] ? bag('a') : bag('b', { Added: 'x' });
        const state = { S: res({ properties, unsettledProperties: ['Config'] }) };
        await route(state, ctxWith(update, { readCurrentState: async () => structuredClone(live) }));
        expect(state.S.unsettledProperties).toEqual(['Config']);
      } finally {
        op.previousState = previous;
      }
    }
  );

  it.each(routes)('%s: resets no member only AWS filled in, and settles over a kept one', async (_n, route) => {
    const { previous, record } = await run(route, true);
    expect(previous).toMatchObject({ Config: { Mode: 'b', Added: 'x' } });
    expect(previous).not.toHaveProperty('Config.Filled');
    expect(record.unsettledProperties).toBeUndefined();
  });

  it.each(routes)('%s: records the member the revert drops while AWS still shows it', async (_n, route) => {
    const { record } = await run(route, false);
    expect(record.unsettledProperties).toEqual(['Config']);
    expect(record.unsettledItems).toEqual({ 'Config.dropped': ['/Added'] });
  });
});
