import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#9141: whatever a rollback leaves AWS holding, a setting only the failed deploy
 * declared is back at its earlier value, or named and kept visible to `cdkd drift` on the route the
 * restored record names. And nothing at its earlier value is named.
 */

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/retry.js')>()),
  withRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: vi.fn(async () => []),
}));
vi.mock('../../../src/provisioning/settle-after-own-write.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/settle-after-own-write.js')>()),
  OWN_WRITE_REREAD_DELAYS_MS: [0, 0, 0],
}));

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import {
  replayFailedOperations,
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
type Route = 'sdk' | 'cc-api';
const ID = 'R';
const TYPE = 'AWS::Test::Keeper';
const KEEP = { Name: 'n' };

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];
const warnings = (): string => vi.mocked(logger.warn!).mock.calls.flat().join('\n');

/** `automatic` is the deploy's own rollback of its failed update, which starts from the record. */
const ARMS = ['completed', 'revert-failed', 'automatic'] as const;
const ROUTES = [
  { name: 'one SDK route', before: 'sdk', forward: 'sdk' },
  { name: 'one Cloud Control route', before: 'cc-api', forward: 'cc-api' },
  { name: 'moved to Cloud Control', before: 'sdk', forward: 'cc-api' },
] as const satisfies readonly { name: string; before: Route; forward: Route }[];

interface Case {
  arm: (typeof ARMS)[number];
  route: (typeof ROUTES)[number];
  before: Bag;
  forward: Bag;
  /** How AWS holds what that deploy sent, where it answers another form. */
  stored?: Bag;
  /** Settings Cloud Control answers in another form. */
  cloudControl?: Bag;
  /** What the revert's own update leaves in AWS. */
  after: Bag;
  /** What an update sending the earlier values leaves; refused when absent. */
  putBack?: Bag | undefined;
  /** Reads after the second update that still answer the old value. */
  staleReads?: number;
  canonicalize?: (type: string, bag: Bag) => Bag;
  /** The names the failed update's calls accepted. */
  accepted?: readonly string[];
}

async function rollBack(c: Case) {
  let live: Bag = structuredClone({ ...c.before, ...c.forward, ...c.stored });
  let previous = live;
  let updates = 0;
  let stale = 0;
  const update = vi.fn(async (..._args: unknown[]) => {
    updates += 1;
    if (updates > 1 && c.putBack === undefined) throw new Error('InvalidRequest');
    previous = live;
    live = structuredClone(updates === 1 ? c.after : c.putBack!);
    stale = updates === 1 ? 0 : (c.staleReads ?? 0);
    return { physicalId: 'r-1', wasReplaced: false };
  });
  const read = (route: Route) => async (): Promise<Bag> => {
    const held = stale > 0 ? previous : live;
    if (stale > 0) stale -= 1;
    // The two routes spell one resource differently.
    return structuredClone(route === 'sdk' ? held : { ...held, OnlyCloudControl: 'x', ...c.cloudControl });
  };
  const providers = Object.fromEntries(
    (['sdk', 'cc-api'] as const).map((route) => [
      route,
      {
        create: vi.fn(),
        delete: vi.fn(),
        update,
        readCurrentState: vi.fn(read(route)),
        ...(c.canonicalize && { canonicalizeDriftProperties: c.canonicalize }),
      },
    ])
  ) as unknown as Record<Route, { readCurrentState: ReturnType<typeof vi.fn> }>;
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: ({ provisionedBy }: { provisionedBy?: Route }) => {
        const route = provisionedBy ?? 'sdk';
        return { provider: providers[route], provisionedBy: route };
      },
    },
    recordEvent: () => {},
  } as unknown as RollbackExecutorContext;
  const seenBy = (route: Route, bag: Bag): Bag =>
    structuredClone(route === 'sdk' ? bag : { ...bag, OnlyCloudControl: 'x', ...c.cloudControl });
  const base = { physicalId: 'r-1', resourceType: TYPE, attributes: {}, dependencies: [] };
  const previousState: ResourceState = {
    ...base,
    properties: KEEP,
    observedProperties: seenBy(c.route.before, c.before),
    provisionedBy: c.route.before,
  };
  const attemptedProperties = { ...KEEP, ...c.forward };
  const state: Record<string, ResourceState> = {
    [ID]:
      c.arm === 'completed'
        ? {
            ...base,
            properties: attemptedProperties,
            observedProperties: seenBy(c.route.forward, live),
            provisionedBy: c.route.forward,
          }
        : structuredClone(previousState),
  };
  const op = {
    logicalId: ID,
    changeType: 'UPDATE' as const,
    resourceType: TYPE,
    physicalId: 'r-1',
    previousState,
    provisionedBy: c.route.forward,
  };
  const result =
    c.arm === 'completed'
      ? await replayRollback(
          [{ ...op, properties: attemptedProperties, oldResourceRetained: false }],
          state,
          'S',
          ctx
        )
      : await replayFailedOperations([{ ...op, attemptedProperties }], state, 'S', ctx, {
          ...(c.arm === 'automatic' && {
            previousFromRecord: new Map([
              [ID, { names: new Set(c.accepted ?? ['Name']), items: new Map(), lateSuccess: false }],
            ]),
          }),
        });
  expect(result.failures).toBe(0);
  const record = state[ID]!;
  const changes = await computeDriftChanges({
    resource: record,
    logicalId: ID,
    provider: { ...(c.canonicalize && { canonicalizeDriftProperties: c.canonicalize }) } as never,
    comparisonBaseline: record.observedProperties ?? record.properties,
    aws: await read(record.provisionedBy ?? 'sdk')(),
    resolvePrincipalUniqueId: async () => undefined,
    readContext: buildReadCurrentStateContext({ resources: state } as never, ID),
  });
  return { live, record, update, providers, drift: changes.map((one) => one.path) };
}

beforeEach(() => vi.clearAllMocks());

const VALUES = [
  { name: 'boolean', path: 'Flag', before: false, forward: true, other: undefined },
  { name: 'inverted boolean', path: 'Flag', before: true, forward: false, other: undefined },
  { name: 'string', path: 'Mode', before: 'old', forward: 'new', other: 'default' },
  { name: 'number', path: 'Size', before: 5, forward: 9, other: 1 },
  { name: 'list', path: 'Items', before: ['a'], forward: ['b'], other: ['c'] },
  { name: 'object', path: 'Block', before: { M: 'a' }, forward: { M: 'b' }, other: { M: 'c' } },
] as const;

const cases = ARMS.flatMap((arm) =>
  ROUTES.flatMap((route) =>
    VALUES.flatMap((value) => {
      const name = `${arm} / ${route.name} / ${value.name}`;
      const bag = (held: unknown): Bag => ({ ...KEEP, ...(held !== undefined && { [value.path]: held }) });
      const world = (forward: unknown, after: unknown, ends: string) => ({
        name: `${name}: ${ends}`,
        path: value.path,
        same: JSON.stringify(after) === JSON.stringify(value.before),
        run: { arm, route, before: bag(value.before), forward: { [value.path]: forward }, after: bag(after) },
      });
      return [
        world(value.forward, value.forward, 'the forward value stays'),
        world(value.forward, value.before, 'the revert restores it'),
        ...(value.other === undefined
          ? []
          : [world(value.forward, value.other, 'the revert resets it to a default')]),
        world(value.forward, undefined, 'the revert removes it'),
        // The failed deploy declared what AWS held already.
        world(value.before, value.other ?? value.forward, 'declared as held, then reset'),
        world(value.before, value.before, 'declared as held, and kept'),
      ];
    })
  )
);

describe('nothing a rollback leaves behind is silent (#9141)', () => {
  it('covers every arm, route, value kind and end', () => {
    expect(cases.length).toBe(3 * 3 * (2 * 5 + 4 * 6));
  });

  it.each(cases)('$name', async ({ path, same, run }) => {
    const { drift, record } = await rollBack(run);
    const reported = drift.some((at) => at === path || at.startsWith(`${path}.`));
    expect({ reported, named: warnings().includes(path) }).toEqual({ reported: !same, named: !same });
    expect(record.provisionedBy).toBe(run.route.before);
    expect(drift.filter((at) => !at.startsWith(path))).toEqual([]);
  });
});

it.each(ROUTES)('names a value AWS answers in its own form and had none of before ($name, #9141)', async (route) => {
  await rollBack({
    arm: 'completed',
    route,
    before: KEEP,
    forward: { Mode: 'new' },
    stored: { Mode: 'NEW' },
    after: { ...KEEP, Mode: 'NEW' },
  });
  expect(warnings()).toContain('AWS still holds what the failed deploy left at Mode,');
});

it("keeps the other route's form of a setting changed outside cdkd out of the baseline (#9141)", async () => {
  const { drift, record } = await rollBack({
    arm: 'completed',
    route: ROUTES[2],
    before: { ...KEEP, Mode: 'old' },
    forward: { Mode: 'new' },
    after: { Name: 'changed', Mode: 'old' },
    cloudControl: { Name: 'N' },
  });
  expect(record.observedProperties).toEqual({ ...KEEP, Mode: 'old' });
  expect(drift).toEqual(['Name']);
});

describe('the wording tells a kept value from one the revert reset (#9141)', () => {
  const route = ROUTES[0];
  it('names the failed deploy only for a value it sent', async () => {
    const world = { arm: 'completed', route, before: { ...KEEP, Mode: 'old' } } as const;
    await rollBack({ ...world, forward: { Mode: 'new' }, after: { ...KEEP, Mode: 'new' } });
    expect(warnings()).toContain('AWS still holds what the failed deploy left at Mode,');
    vi.clearAllMocks();
    await rollBack({ ...world, forward: { Mode: 'old' }, after: { ...KEEP, Mode: 'default' } });
    expect(warnings()).toContain(
      'the rollback left AWS at another value than before the failed deploy at Mode,'
    );
    expect(warnings()).not.toContain('still holds');
  });

  it.each(ARMS)('%s: a member the failed deploy never sent is not what it left', async (arm) => {
    const { drift } = await rollBack({
      arm,
      route: ROUTES[0],
      before: { ...KEEP, Block: { M: 'a', N: 'kept' } },
      forward: { Block: { M: 'b' } },
      stored: { Block: { M: 'b', N: 'kept' } },
      accepted: ['Block'],
      after: { ...KEEP, Block: { M: 'a', N: 'default' } },
    });
    expect(drift).toEqual(['Block.N']);
    expect(warnings()).toContain(
      'the rollback left AWS at another value than before the failed deploy at Block.N,'
    );
    expect(warnings()).not.toContain('still holds');
  });

  it.each(ARMS)('%s: a block the revert emptied is not what the failed deploy left', async (arm) => {
    const held = (rules: unknown[]) => ({ ...KEEP, Controls: { Rules: rules } });
    const { drift } = await rollBack({
      arm,
      route: ROUTES[2],
      before: held([{ Ownership: 'Enforced' }]),
      forward: { Controls: { Rules: [{ Ownership: 'Writer' }] } },
      accepted: ['Controls'],
      after: held([]),
    });
    expect(drift).toEqual(['Controls.Rules']);
    expect(warnings()).toContain(
      'the rollback left AWS at another value than before the failed deploy at Controls.Rules,'
    );
    expect(warnings()).not.toContain('still holds');
  });
});

describe('no warning where AWS holds the earlier value again (#9141)', () => {
  const foldsDefault = (_type: string, bag: Bag): Bag =>
    bag['Tracing'] === 'PassThrough' ? { ...bag, Tracing: '' } : bag;

  it.each(ARMS)('%s: a default the provider spells as unset', async (arm) => {
    const world = {
      arm,
      route: ROUTES[0],
      before: { ...KEEP, Tracing: '' },
      forward: { Tracing: 'Active' },
      accepted: ['Tracing'],
      canonicalize: foldsDefault,
    } as const;
    await rollBack({ ...world, after: { ...KEEP, Tracing: 'PassThrough' } });
    expect(warnings()).toBe('');
    // The fold proves nothing about another value.
    await rollBack({ ...world, after: { ...KEEP, Tracing: 'Active' } });
    expect(warnings()).toContain('Tracing');
  });

  it('still names a member the drift comparison strips', async () => {
    const { Tracing: _none, ...KEPT } = { ...KEEP, Tracing: '' };
    await rollBack({
      arm: 'completed',
      route: ROUTES[0],
      before: { ...KEEP, Tracing: 'a' },
      forward: { Tracing: 'b' },
      after: { ...KEEP, Tracing: 'b' },
      canonicalize: () => KEPT,
    });
    expect(warnings()).toContain('Tracing');
  });

  it.each([1, 2, 3])('a put-back AWS answers %i read(s) late', async (staleReads) => {
    const { update } = await rollBack({
      arm: 'completed',
      route: ROUTES[0],
      before: { ...KEEP, Description: '' },
      forward: { Description: 'new' },
      after: { ...KEEP, Description: 'new' },
      putBack: { ...KEEP, Description: '' },
      staleReads,
    });
    expect(update).toHaveBeenCalledTimes(2);
    expect(warnings()).toBe('');
  });

  it('names a put-back AWS accepted and never applied, after a bounded number of reads', async () => {
    const { drift, providers } = await rollBack({
      arm: 'completed',
      route: ROUTES[0],
      before: { ...KEEP, Description: 'old' },
      forward: { Description: 'new' },
      after: { ...KEEP, Description: 'new' },
      putBack: { ...KEEP, Description: 'new' },
    });
    expect(warnings()).toContain('Description');
    expect(drift).toEqual(['Description']);
    expect(providers.sdk.readCurrentState.mock.calls.length).toBeLessThanOrEqual(6);
  });
});

it("sends no second update through a route that spells the earlier value otherwise (#9141)", async () => {
  const { update } = await rollBack({
    arm: 'completed',
    route: ROUTES[2],
    before: { ...KEEP, Mode: 'old' },
    forward: { Mode: 'new' },
    after: { ...KEEP, Mode: 'new' },
    putBack: { ...KEEP, Mode: 'old' },
  });
  expect(update).toHaveBeenCalledTimes(1);
  expect(warnings()).toContain('Mode');
});
