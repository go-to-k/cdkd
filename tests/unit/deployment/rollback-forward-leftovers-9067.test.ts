import * as fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#9067: after a rollback, a setting only the failed deploy declared is either back at
 * the value AWS held before that deploy, or reported by `cdkd drift`. Never live and unreported.
 */

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/retry.js')>()),
  withRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
}));
const createOnly = vi.hoisted(() => ({ paths: [] as string[][] }));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: vi.fn(async () => createOnly.paths),
}));

import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { priorBaselineOf } from '../../../src/deployment/rollback-executor/prior-baseline.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import {
  replayFailedOperations,
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { settledWithDropped } from '../../../src/deployment/rollback-executor/dropped-before.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const ID = 'R';
const TYPE = 'AWS::Test::Keeper';
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];
const warnings = (): string => vi.mocked(logger.warn!).mock.calls.flat().join('\n');

const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);
const keyed = (v: unknown, id = 'Key'): v is Bag[] =>
  Array.isArray(v) && v.length > 0 && v.every((e) => isBag(e) && typeof e[id] === 'string');

/** An API that keeps every setting a request leaves out, and replaces each one it names. */
const replacing = (live: Bag, sent: Bag): Bag => structuredClone({ ...live, ...sent });

/** An API that keeps whatever a request leaves out. */
function keepingMerge(live: unknown, sent: unknown): unknown {
  if (isBag(live) && isBag(sent)) {
    const out: Bag = { ...live };
    for (const [k, v] of Object.entries(sent)) out[k] = keepingMerge(live[k], v);
    return out;
  }
  if (keyed(live) && keyed(sent)) {
    const fresh = sent.filter((s) => !live.some((l) => l['Key'] === s['Key']));
    return [...live.map((l) => sent.find((s) => s['Key'] === l['Key']) ?? l), ...fresh];
  }
  if (keyed(live, 'Id') && keyed(sent, 'Id')) {
    return sent.map((s) => keepingMerge(live.find((l) => l['Id'] === s['Id']), s));
  }
  return structuredClone(sent);
}

interface World {
  declared: Bag;
  /** What AWS held before the failed deploy. */
  before: Bag;
  forward: Bag;
}

interface Options {
  /** The update that puts a leftover back is refused. */
  refusesPutBack?: boolean;
  type?: string;
  /** Lists the provider calls unordered. */
  unordered?: string[];
  id?: string;
  observed?: Bag;
  outside?: Bag;
  /** The snapshot the current record holds when the rollback runs. */
  current?: Bag;
  siblings?: Record<string, ResourceState>;
  /** The second update answers success and names this key as not applied. */
  leavesUnsettled?: string;
  /** The refused second update first marks this name. */
  marks?: string;
  interrupted?: boolean;
  /** A change made outside cdkd once the revert is done. */
  afterRevert?: Bag;
  /** Such a change after the revert alone. */
  afterFirst?: Bag;
  /** The same, merged into what AWS holds. */
  mergesAfterRevert?: Bag;
  /** Keys every update answers as attributes, at their live value. */
  attributes?: string[];
  /** Attributes every update answers beside those. */
  answers?: Bag;
  /** A key no read answers. */
  unread?: string;
  /** What the read after the second update answers. */
  secondRead?: unknown;
  /** An API that replaces a whole block, resetting the members a request leaves out. */
  replacesBlocks?: boolean;
  /** The failed deploy moved the resource from an SDK provider to Cloud Control. */
  movesRoute?: boolean;
  /** Extra fields of the record the rollback restores. */
  restored?: Partial<ResourceState>;
  /** The failed deploy's bag as the journal has it, where the resolved one differs. */
  recorded?: Bag;
  /** The current record has no snapshot. */
  noCurrent?: boolean;
  /** The revert's own update answers this too. */
  reverted?: Bag;
}

async function rollBack(arm: 'completed' | 'failed', world: World, options: Options = {}) {
  const type = options.type ?? TYPE;
  const id = options.id ?? 'r-1';
  const apply = options.replacesBlocks === true ? replacing : (a: Bag, b: Bag) => keepingMerge(a, b) as Bag;
  let live = apply(world.before, world.forward);
  const afterForward = structuredClone(live);
  live = keepingMerge(live, options.outside ?? {}) as Bag;
  let updates = 0;
  const isInterrupted = (): boolean => options.interrupted === true && updates > 0;
  const provider = {
    create: vi.fn(),
    delete: vi.fn(),
    update: vi.fn(async (_l: string, _p: string, _t: string, desired: Bag, _prev?: Bag, context?: { markUnsettled?: (name: string) => void }) => {
      updates += 1;
      if (updates > 1 && options.marks !== undefined) context?.markUnsettled?.(options.marks);
      if (updates > 1 && options.refusesPutBack) throw new Error('InvalidRequest');
      if (updates > 1 && options.leavesUnsettled !== undefined) {
        return {
          physicalId: id,
          wasReplaced: false,
          leftUnsettled: [options.leavesUnsettled],
          ...(options.answers && { attributes: options.answers }),
        };
      }
      live = apply(live, desired);
      const attributes = options.attributes?.map((name) => [name, live[name]] as const);
      live = keepingMerge({ ...live, ...options.afterRevert, ...(updates === 1 && options.afterFirst) }, options.mergesAfterRevert ?? {}) as Bag;
      return {
        physicalId: id,
        wasReplaced: false,
        ...(attributes && { attributes: { ...Object.fromEntries(attributes), ...options.answers } }),
        ...(updates === 1 && options.reverted),
      };
    }),
    ...(options.unordered && { getDriftUnorderedPaths: () => options.unordered! }),
    readCurrentState: vi.fn(async () => {
      if (updates < 2 || options.secondRead === undefined) {
        const { [options.unread ?? '']: _left, ...read } = structuredClone(live);
        return read;
      }
      if (options.secondRead instanceof Error) throw options.secondRead;
      return options.secondRead as Bag;
    }),
  };
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, ...(options.movesRoute && { provisionedBy: 'cc-api' }) }),
    },
    recordEvent: () => {},
  } as unknown as RollbackExecutorContext;
  const base = { physicalId: id, resourceType: type, attributes: {}, dependencies: [] };
  const previousState: ResourceState = {
    ...base,
    properties: world.declared,
    observedProperties: options.observed ?? world.before,
    ...(options.movesRoute && { provisionedBy: 'sdk' as const }),
    ...options.restored,
  };
  const state: Record<string, ResourceState> = {
    [ID]:
      arm === 'completed'
        ? {
            ...base,
            properties: options.recorded ?? world.forward,
            ...(options.noCurrent !== true && { observedProperties: options.current ?? afterForward }),
            ...(options.movesRoute && { provisionedBy: 'cc-api' as const }),
          }
        : { ...structuredClone(previousState), ...(options.current && { observedProperties: options.current }) },
    ...options.siblings,
  };
  const op = { logicalId: ID, changeType: 'UPDATE' as const, resourceType: type, physicalId: id, previousState, ...(options.movesRoute && { provisionedBy: 'cc-api' as const }) };
  const result =
    arm === 'completed'
      ? await replayRollback([{ ...op, properties: options.recorded ?? world.forward, oldResourceRetained: false }], state, 'S', ctx, { isInterrupted })
      : await replayFailedOperations([{ ...op, attemptedProperties: world.forward }], state, 'S', ctx, { isInterrupted });
  expect(result.failures).toBe(0);
  const changes = await computeDriftChanges({
    resource: state[ID]!,
    logicalId: ID,
    provider: {} as never,
    comparisonBaseline: state[ID]!.observedProperties ?? state[ID]!.properties,
    aws: structuredClone(live),
    resolvePrincipalUniqueId: async () => undefined,
    readContext: buildReadCurrentStateContext({ resources: state } as never, ID),
  });
  return { live, record: state[ID]!, provider, drift: changes.map((c) => c.path).sort() };
}

beforeEach(() => {
  vi.clearAllMocks();
  createOnly.paths = [];
});

const attributes = (idle: string, more: Bag[] = []) => [{ Key: 'idle', Value: idle }, ...more];

describe.each(['completed', 'failed'] as const)('the rollback of a %s update', (arm) => {
  const applied = arm === 'completed';
  it.each<[string, string | undefined, string, string[] | undefined]>([
    ['makes', undefined, '4', undefined],
    ['makes without applying the setting', 'B', '4', []],
    ['keeps', undefined, '3', ['1']],
  ])('claims no earlier version for the one a put-back %s (#9140)', async (_name, leavesUnsettled, second, expected) => {
    const { record, provider } = await rollBack(
      arm,
      { declared: { A: '1' }, before: { A: '1', B: 'old', LatestVersionNumber: '1' }, forward: { A: '2', B: 'new' } },
      {
        type: 'AWS::EC2::LaunchTemplate',
        // Cloud Control answers the version among the properties.
        current: { A: '2', B: 'new', LatestVersionNumber: '2' },
        afterRevert: { LatestVersionNumber: '3' },
        attributes: [],
        answers: { LatestVersionNumber: second },
        reverted: { attributes: { LatestVersionNumber: '3' } },
        restored: { attributes: { LatestVersionNumber: '1' } },
        ...(leavesUnsettled && { leavesUnsettled }),
      }
    );
    expect(provider.update).toHaveBeenCalledTimes(applied ? 2 : 1);
    const current = applied ? second : '3';
    const earlier = applied ? expected : ['1'];
    expect(record.attributes).toEqual({ LatestVersionNumber: current });
    expect(vi.mocked(logger.warn).mock.calls.flat().join('\n')).not.toContain('LatestVersionNumber');
    // An accepted change may have moved the baseline the setting comes from.
    expect(record.sameContentVersions).toEqual(earlier && { LatestVersionNumber: { current, earlier } });
  });
  it('keeps a tag only the failed deploy declared out of the baseline (#9094)', async () => {
    const tag = (Key: string) => ({ Key, Value: '1' });
    const before = { Tags: [tag('A')] };
    const forward = { Tags: [tag('A'), tag('B')] };
    const { record, drift, provider } = await rollBack(arm, { declared: before, before, forward });
    expect(record.observedProperties).toEqual(before);
    expect(drift).toEqual(['Tags']);
    const [, , , , context] = provider.readCurrentState.mock.calls.at(-1) as unknown as [string, string, string, Bag, Bag];
    // A failed update has only its attempted properties.
    expect(context['previousProperties']).toEqual(forward);
  });

  it.each<[string, World]>([
    ['a top-level setting', { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } }],
    [
      'a member of a declared block',
      { declared: { C: { T: 'x' } }, before: { C: { T: 'x', Inverted: false } }, forward: { C: { T: 'x', Inverted: true } } },
    ],
    [
      'an attribute of an undeclared list',
      { declared: { A: 'a' }, before: { A: 'a', L: attributes('60') }, forward: { A: 'a', L: attributes('120') } },
    ],
    [
      'an attribute beside a declared one',
      {
        declared: { L: [{ Key: 'log', Value: 'off' }] },
        before: { L: attributes('60', [{ Key: 'log', Value: 'off' }]) },
        forward: { L: attributes('120', [{ Key: 'log', Value: 'off' }]) },
      },
    ],
    [
      'an undeclared block, sent whole',
      { declared: { A: 'a' }, before: { A: 'a', P: { U: 1, D: 2 } }, forward: { A: 'a', P: { U: 9, D: 2 } } },
    ],
  ])('puts back what an applied update set, and only reports it after a failed one: %s', async (_name, world) => {
    const { live, record, drift, provider } = await rollBack(arm, world);
    expect(record.properties).toEqual(world.declared);
    expect(record.observedProperties).toEqual(world.before);
    expect(provider.update).toHaveBeenCalledTimes(applied ? 2 : 1);
    expect(warnings()).toMatch(applied ? /^$/ : /still holds what the failed deploy left at/);
    if (applied) expect(live).toEqual(world.before);
    expect(drift.length > 0).toBe(!applied);
  });

  it.runIf(applied)('sends the block as AWS held it before', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', P: { U: 1, D: 2 } }, forward: { A: 'a', P: { U: 9 } } };
    const { provider } = await rollBack(arm, world);
    expect(provider.update.mock.calls[1]!.slice(3, 5)).toEqual([
      { A: 'a', P: { U: 1, D: 2 } },
      { A: 'a', P: { U: 9, D: 2 } },
    ]);
  });

  it('reports a setting that was unset, and names no value', async () => {
    const world = { declared: { C: { T: 'x' } }, before: { C: { T: 'x' } }, forward: { C: { T: 'x', Path: '/private-9067' } } };
    const { drift, provider } = await rollBack(arm, world);
    expect(drift).toEqual(['C.Path']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(warnings()).toMatch(/still holds what the failed deploy left at C\.Path/);
    expect(warnings()).not.toContain('/private-9067');
  });

  it.runIf(applied)('reports a setting whose second update is refused, and the rollback still succeeds', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { drift, live } = await rollBack(arm, world, { refusesPutBack: true });
    expect(live['Days']).toBe(2);
    expect(drift).toEqual(['Days']);
    expect(warnings()).toMatch(/at Days,/);
  });

  it.each([['***'], ['{{resolve:secretsmanager:s:SecretString}}'], [{ P: '***' }]])(
    'never sends an earlier value recorded as %j',
    async (Token) => {
      const world = { declared: { A: 'a' }, before: { A: 'a', Token: 'was' }, forward: { A: 'a', Token: 'new' } };
      const { provider } = await rollBack(arm, world, { observed: { A: 'a', Token } });
      expect(provider.update).toHaveBeenCalledTimes(1);
    }
  );

  it('never sends a value whose change replaces the resource', async () => {
    createOnly.paths = [['C', 'Zone']];
    const world = { declared: { C: { T: 'x' } }, before: { C: { T: 'x', Zone: 'a' } }, forward: { C: { T: 'x', Zone: 'b' } } };
    const { provider, drift } = await rollBack(arm, world);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(drift).toEqual(['C.Zone']);
  });

  it('reports a value the failed deploy declared as AWS already held it, once the revert cleared it', async () => {
    const Connect = { Enabled: true, Namespace: 'n' };
    const world = { declared: { A: 'a' }, before: { A: 'a', Connect }, forward: { A: 'a', Connect } };
    const { record } = await rollBack(arm, world, { unread: 'Connect' });
    expect(record.observedProperties).toEqual({ A: 'a', Connect });
    expect(warnings()).toMatch(/at Connect,/);
  });

  it('reports, and leaves alone, a value changed outside cdkd after the failed deploy', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { provider, live, drift } = await rollBack(arm, world, { outside: { Days: 90 } });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(live['Days']).toBe(90);
    expect(drift).toEqual(['Days']);
  });

  it.runIf(applied)('keeps a change made outside cdkd beside it in the same undeclared block', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', P: { U: 1, D: 2 } }, forward: { A: 'a', P: { U: 9 } } };
    const { live, provider } = await rollBack(arm, world, { outside: { P: { D: 7 } } });
    expect(provider.update.mock.calls[1]![3]).toEqual({ A: 'a', P: { U: 1, D: 7 } });
    expect(live).toEqual({ A: 'a', P: { U: 1, D: 7 } });
  });

  it('reports, and never overwrites, a value accepted after the failed deploy', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 60 } };
    const { provider, live, drift } = await rollBack(arm, world, {
      outside: { Days: 90 },
      current: { A: 'a', Days: 90 },
    });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(live['Days']).toBe(90);
    expect(drift).toEqual(['Days']);
  });

  it.each([
    ['reordered', ['q', 'p']],
    ['given a member', [{ T: 'p', Extra: 1 }]],
  ])('never overwrites a list that was %s since', async (_name, L) => {
    const sent = typeof L[0] === 'string' ? ['p', 'q'] : [{ T: 'p' }];
    const world = { declared: { A: 'a' }, before: { A: 'a', L: ['z'] }, forward: { A: 'a', L: sent } };
    const { provider, drift } = await rollBack(arm, world, { outside: { L } });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(drift).toEqual(['L']);
  });

  it.runIf(applied)('puts back a flag whose name ends in Tags, and leaves a tag list to its own rule', async () => {
    const world = {
      declared: { A: 'a' },
      before: { A: 'a', EnableECSManagedTags: false, Tags: [{ Key: 'k', Value: 'v' }] },
      forward: { A: 'a', EnableECSManagedTags: true, Tags: [{ Key: 'k', Value: 'w' }] },
    };
    const { provider, live } = await rollBack(arm, world);
    expect(provider.update.mock.calls[1]![3]).toEqual({ A: 'a', EnableECSManagedTags: false });
    expect(live['EnableECSManagedTags']).toBe(false);
  });

  it.each([
    ['its own scaler', 'service/c/r-1', false],
    ["another service's scaler", 'service/c/other', true],
  ])('never sends a count a scaler can write; with %s, reported: %s', async (_name, ResourceId, reported) => {
    const resourceType = 'AWS::ApplicationAutoScaling::ScalableTarget';
    const SCALER = { ScalableDimension: 'ecs:service:DesiredCount', ServiceNamespace: 'ecs', ResourceId };
    const own = { Cluster: 'c', ServiceName: 'r-1' };
    const world = { declared: own, before: { ...own, DesiredCount: 1 }, forward: { ...own, DesiredCount: 5 } };
    const { provider } = await rollBack(arm, world, {
      type: 'AWS::ECS::Service',
      id: 'c|r-1',
      siblings: { Sib: { physicalId: 's', resourceType, properties: SCALER, attributes: {}, dependencies: [] } },
    });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(/still holds .* at DesiredCount/.test(warnings())).toBe(reported);
  });

  it('leaves the access policy a custom resource of the stack writes', async () => {
    const world = {
      declared: { DomainName: 'r-1' },
      before: { DomainName: 'r-1', AccessPolicies: 'old' },
      forward: { DomainName: 'r-1', AccessPolicies: 'new' },
    };
    const { provider } = await rollBack(arm, world, {
      type: 'AWS::OpenSearchService::Domain',
      siblings: {
        Policy: {
          physicalId: 'p',
          resourceType: 'Custom::OpenSearchAccessPolicy',
          properties: { DomainName: 'r-1' },
          attributes: {},
          dependencies: [],
        },
      },
    });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(warnings()).toBe('');
  });

  it.runIf(applied)('marks unsettled what the second update reports as not applied', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { record, drift } = await rollBack(arm, world, { leavesUnsettled: 'Days' });
    expect(record.unsettledProperties).toEqual(['Days']);
    expect(record.observedProperties).toEqual(world.before);
    expect(drift).toEqual(['Days']);
  });

  it.runIf(applied).each([
    ['the read after it fails', new Error('Throttling')],
    ['the read after it lacks the setting', { A: 'a' }],
  ])('keeps that mark when %s', async (_name, secondRead) => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { record } = await rollBack(arm, world, { leavesUnsettled: 'Days', secondRead });
    expect(record.unsettledProperties).toEqual(['Days']);
    expect(record.observedProperties?.['A']).toBe('a');
  });

  it.runIf(applied)('keeps the names a second update that fails late marks', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { record } = await rollBack(arm, world, { refusesPutBack: true, marks: 'Days' });
    expect(record.unsettledProperties).toEqual(['Days']);
  });

  it('reports a cleared document, and one value AWS answers under two names', async () => {
    const policies = [{ Type: 'Expiration' }];
    const strategy = [{ Type: 'spread' }];
    const world = {
      declared: { A: 'a' },
      before: { A: 'a', Policies: policies },
      forward: { A: 'a', Policies: '[{}]', PlacementStrategies: strategy },
    };
    const { record, provider } = await rollBack(arm, world, { outside: { Policies: [], PlacementStrategy: strategy } });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(record.observedProperties).toEqual(world.before);
    expect(warnings()).toMatch(/at Policies, PlacementStrategies, PlacementStrategy,/);
  });

  it.each([
    ['its own policy', 'c|r-1', false],
    ["another group's policy", 'other', true],
  ])('a group under %s', async (_name, AutoScalingGroupName, reported) => {
    const world = { declared: { A: 'a' }, before: { A: 'a', DesiredCapacity: 1 }, forward: { A: 'a', DesiredCapacity: 5 } };
    const { provider } = await rollBack(arm, world, {
      type: 'AWS::AutoScaling::AutoScalingGroup',
      id: 'c|r-1',
      siblings: {
        Sib: {
          physicalId: 's',
          resourceType: 'AWS::AutoScaling::ScalingPolicy',
          properties: { AutoScalingGroupName },
          attributes: {},
          dependencies: [],
        },
      },
    });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(/still holds .* at DesiredCapacity/.test(warnings())).toBe(reported);
  });

  it('sends nothing over a declared value changed outside cdkd since the revert', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { provider, live, drift } = await rollBack(arm, world, { afterRevert: { A: 'by hand' } });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(live['A']).toBe('by hand');
    expect(drift).toContain('Days');
  });

  it.runIf(applied).each([
    ['a declared member', { C: { T: 'by hand' } }],
    ['a member the template does not declare', { C: { Extra: 'by hand' } }],
  ])('sends nothing over %s of a block changed outside cdkd', async (_name, afterRevert) => {
    const world = {
      declared: { C: { T: 'x' } },
      before: { C: { T: 'x', Extra: 'e', On: false } },
      forward: { C: { T: 'y', On: true } },
    };
    const { provider } = await rollBack(arm, world, { mergesAfterRevert: afterRevert });
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it.runIf(applied)('records the attributes the second update answers', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', DBPort: 8182 }, forward: { A: 'a', DBPort: 8183 } };
    const { record } = await rollBack(arm, world, { attributes: ['DBPort'] });
    expect(record.attributes).toEqual({ DBPort: 8182 });
  });

  it('keeps what the failed deploy emptied and the read leaves out', async () => {
    const strategy = [{ Type: 'spread' }];
    const world = { declared: { A: 'a' }, before: { A: 'a', L: strategy }, forward: { A: 'a', L: [] } };
    const { record } = await rollBack(arm, world, { unread: 'L' });
    expect(record.observedProperties).toEqual(world.before);
    expect(warnings()).toMatch(/at L,/);
  });

  it('never sends an earlier value with a mask inside it', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Path: '/x/***' }, forward: { A: 'a', Path: '/y' } };
    const { provider, drift } = await rollBack(arm, world);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(drift).toEqual(['Path']);
  });

  it('reports a document sent as JSON text and read back parsed', async () => {
    const policy = { Type: 'Expiration', Attributes: { Timestamp: 't' } };
    const world = { declared: { A: 'a' }, before: { A: 'a', Policies: [] }, forward: { A: 'a', Policies: JSON.stringify([policy]) } };
    const { provider } = await rollBack(arm, world, { outside: { Policies: [policy] } });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(warnings()).toMatch(/at Policies,/);
  });

  it('sends nothing more once the rollback is interrupted', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { provider, drift } = await rollBack(arm, world, { interrupted: true });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(drift).toEqual(['Days']);
  });

  it('sends one update and reads once when nothing is left over', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'b' } };
    const { provider } = await rollBack(arm, world);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(provider.readCurrentState).toHaveBeenCalledTimes(1);
  });

  it('reports what an API that replaces a block reset, and sends no guess', async () => {
    const world = {
      declared: { A: 'a' },
      before: { A: 'a', P: { Min: 8, Upper: true } },
      forward: { A: 'a', P: { Min: 12 } },
    };
    const { record, drift } = await rollBack(arm, world, { replacesBlocks: true });
    expect(record.observedProperties).toEqual(world.before);
    expect(drift).toContain('P.Upper');
    expect(warnings()).toMatch(/P\.Upper/);
  });

  it('reports what stays when the failed deploy moved the resource to Cloud Control', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { provider, record, drift } = await rollBack(arm, world, { movesRoute: true });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(record.observedProperties).toEqual(world.before);
    expect(drift).toEqual(['Days']);
    expect(warnings()).toMatch(/at Days,/);
  });

  it('does not name a masked member the failed deploy left out of a block', async () => {
    const P = { U: 1, S: 's' };
    const world = { declared: { A: 'a' }, before: { A: 'a', P }, forward: { A: 'a', P: { U: 1 } } };
    await rollBack(arm, world, { observed: { A: 'a', P: { U: 1, S: '***' } } });
    expect(warnings()).toBe('');
  });

  it('does not name a member only the earlier route answers', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', P: { U: 1 } }, forward: { A: 'a', P: { U: 1 } } };
    await rollBack(arm, world, { observed: { A: 'a', P: { U: 1, Old: 'x' } }, movesRoute: true });
    expect(warnings()).toBe('');
  });

  it('looks at a resource with a masked secret too, and stores nothing it read', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { live, record } = await rollBack(arm, world, {
      observed: { A: 'a', Days: 30, Token: '***' },
      outside: { Token: 'in-the-clear' },
    });
    expect(live['Days']).toBe(applied ? 30 : 2);
    expect(record.observedProperties).toEqual({ A: 'a', Days: 30, Token: '***' });
    expect(warnings()).toMatch(applied ? /^$/ : /at Days,/);
    expect(JSON.stringify(record)).not.toContain('in-the-clear');
  });

  it('keeps the baseline of a resource with a masked secret when nothing can be left over', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'b' } };
    const observed = { A: 'a', Days: 30, Token: '***' };
    const { provider, record } = await rollBack(arm, world, { observed });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(record.observedProperties).toEqual(observed);
  });

  it.runIf(applied).each([
    ['a masked member', { U: 1, Token: '***' }, { U: 9 }],
    ['a member the failed deploy took from a secret', { U: 1, Token: 'x' }, { U: 9, Token: '***' }],
  ])('sends no block with %s', async (_name, P, recorded) => {
    const world = { declared: { A: 'a' }, before: { A: 'a', P: { U: 1, Token: 'x' } }, forward: { A: 'a', P: { U: 9 } } };
    const { provider, drift } = await rollBack(arm, world, {
      observed: { A: 'a', P },
      recorded: { A: 'a', P: recorded },
    });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(drift.length).toBeGreaterThan(0);
  });

  it.runIf(applied)('puts back a member of an entry another member names', async () => {
    const origin = (more: Bag): Bag => ({ Origins: [{ Id: 'o', Domain: 'd', ...more }] });
    const world = { declared: origin({}), before: origin({ Attempts: 3 }), forward: origin({ Attempts: 1 }) };
    const { provider } = await rollBack(arm, world);
    expect(provider.update.mock.calls[1]!.slice(3, 5)).toEqual([origin({ Attempts: 3 }), origin({ Attempts: 1 })]);
  });

  it.each([
    ['a revert that is partial', { outcome: 'partial', reason: 'x' }],
    ['a revert that replaced the resource', { wasReplaced: true }],
  ])('sends nothing more after %s', async (_name, reverted) => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { provider } = await rollBack(arm, world, { reverted });
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it.runIf(applied)('tells the second update what the revert was told', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { provider } = await rollBack(arm, world, { restored: { typedPayloadLeaves: ['A'] as never } });
    const [first, second] = provider.update.mock.calls.map((call) => call[5] as Bag);
    for (const key of ['restoredObservedProperties', 'recordedAttributes', 'typedPayloadLeaves', 'expectedRegion', 'replayingState']) {
      expect(second![key]).toBeDefined();
      expect(second![key]).toEqual(first![key]);
    }
  });

  it.runIf(applied)('sends no block whose live value is masked', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', P: { U: 1, S: 's' } }, forward: { A: 'a', P: { U: 9 } } };
    const { provider } = await rollBack(arm, world, { outside: { P: { S: '***' } } });
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it.runIf(applied)('keeps the recorded identity when the second update answers another', async () => {
    const own = { DBClusterIdentifier: 'r-1' };
    const world = { declared: own, before: { ...own, DBPort: 8182 }, forward: { ...own, DBPort: 8183 } };
    const { record } = await rollBack(arm, world, {
      type: 'AWS::Neptune::DBCluster',
      restored: { attributes: { ClusterResourceId: 'cluster-OLD' } },
      attributes: ['DBPort'],
      answers: { ClusterResourceId: 'cluster-NEW' },
    });
    expect(record.attributes).toEqual({ ClusterResourceId: 'cluster-OLD', DBPort: 8182 });
  });

  it.runIf(applied)('keeps a mark on a setting that was not left over, and clears one the read disproves', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { record } = await rollBack(arm, world, { leavesUnsettled: 'A' });
    expect(record.unsettledProperties).toEqual(['A']);
    const settled = await rollBack(arm, world, { leavesUnsettled: 'Days', secondRead: { A: 'a', Days: 30 } });
    expect(settled.record.unsettledProperties).toBeUndefined();
  });

  it('leaves a key another resource of the stack writes', async () => {
    const world = {
      declared: { Name: 'b' },
      before: { Name: 'b', Policy: { Sid: 'old' } },
      forward: { Name: 'b', Policy: { Sid: 'new' } },
    };
    const sibling = { physicalId: 's', resourceType: 'AWS::Events::EventBusPolicy', properties: {}, attributes: {}, dependencies: [] };
    const { provider } = await rollBack(arm, world, { type: 'AWS::Events::EventBus', siblings: { Rule: sibling } });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(warnings()).toBe('');
  });

  it.runIf(applied).each(['in this stack', 'in another stack'])('sends nothing when a scaler %s holds a declared count', async (where) => {
    const own = { Cluster: 'c', ServiceName: 'r-1', DesiredCount: 1 };
    const world = {
      declared: own,
      before: { ...own, DesiredCount: 5, EnableECSManagedTags: false },
      forward: { ...own, EnableECSManagedTags: true },
    };
    const { provider } = await rollBack(arm, world, {
      type: 'AWS::ECS::Service',
      id: 'c|r-1',
      afterRevert: { DesiredCount: 5 },
      current: { ...own, DesiredCount: 5, EnableECSManagedTags: true },
      ...(where === 'in this stack' && {
        siblings: {
          Sib: {
            physicalId: 's',
            resourceType: 'AWS::ApplicationAutoScaling::ScalableTarget',
            properties: { ScalableDimension: 'ecs:service:DesiredCount', ServiceNamespace: 'ecs', ResourceId: 'service/c/r-1' },
            attributes: {},
            dependencies: [],
          },
        },
      }),
    });
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it('reports a block the failed deploy declared only in part and the revert cleared', async () => {
    const Connect = { Enabled: true, Namespace: 'n', Services: [{ PortName: 'web' }] };
    const world = { declared: { A: 'a' }, before: { A: 'a', Connect }, forward: { A: 'a', Connect: { Enabled: true, Namespace: 'n' } } };
    const { record } = await rollBack(arm, world, { unread: 'Connect' });
    expect(record.observedProperties).toEqual({ A: 'a', Connect });
    expect(warnings()).toMatch(/Connect/);
  });

  it.each([['nothing', {}], ['an empty block', { R: {} }]])('records a cleared block whole when the read answers %s', async (_name, answer) => {
    const R = { Arn: 'q', Max: 5 };
    const world = { declared: { A: 'a' }, before: { A: 'a', R }, forward: { A: 'a', R: { Arn: 'q', Max: 3 } } };
    const { record } = await rollBack(arm, world, 'R' in answer ? { afterRevert: answer } : { unread: 'R' });
    expect(record.observedProperties).toEqual({ A: 'a', R });
  });

  it('records a cleared block whole when only a part of it is gone', async () => {
    const R = { Arn: 'q', Max: 5 };
    const world = { declared: { A: 'a' }, before: { A: 'a', R }, forward: { A: 'a', R: { Arn: 'q', Max: 3 } } };
    const { record } = await rollBack(arm, world, { afterRevert: { R: { Max: 1 } } });
    expect(record.observedProperties).toEqual({ A: 'a', R });
  });

  it.runIf(applied)('never sends a declared value over one accepted since the failed deploy', async () => {
    const world = { declared: { A: 'a', Role: 'old' }, before: { A: 'a', Role: 'old', Days: 30 }, forward: { A: 'a', Role: 'old', Days: 2 } };
    const { provider, record } = await rollBack(arm, world, {
      current: { A: 'a', Role: 'new', Days: 2 },
      afterRevert: { Role: 'new' },
    });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(record.observedProperties).toEqual({ A: 'a', Role: 'new', Days: 30 });
  });

  it.runIf(applied)('leaves a list whose entries hold no single value alone when it was changed', async () => {
    const own = { A: 'a', Targets: [{ Key: 'env', Values: ['dev'] }] };
    const world = { declared: own, before: { ...own, Days: 30 }, forward: { ...own, Days: 2 } };
    const { provider } = await rollBack(arm, world, { afterRevert: { Targets: [{ Key: 'env', Values: ['byhand'] }] } });
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it.runIf(applied)('judges declared attributes one by one', async () => {
    const own = { A: 'a', L: [{ Key: 'idle', Value: '60' }] };
    const before = { ...own, L: attributes('61', [{ Key: 'log', Value: 'off' }]), Days: 30 };
    const world = { declared: own, before, forward: { ...own, Days: 2 } };
    const put = await rollBack(arm, world, { current: { ...before, Days: 2 }, afterRevert: { L: attributes('60', [{ Key: 'log', Value: 'off' }]) } });
    expect(put.provider.update).toHaveBeenCalledTimes(2);
    const moved = await rollBack(arm, world, { current: { ...before, Days: 2 }, afterRevert: { L: attributes('60', [{ Key: 'log', Value: 'on' }]) } });
    expect(moved.provider.update).toHaveBeenCalledTimes(1);
  });

  it.runIf(applied)('keeps an attribute neither deploy declared as it was recorded', async () => {
    const list = (delay: string) => attributes('60', [{ Key: 'delay', Value: delay }]);
    const world = { declared: { L: attributes('60') }, before: { L: list('300') }, forward: { L: attributes('120') } };
    const { record } = await rollBack(arm, world, { afterRevert: { L: list('17') } });
    expect(record.observedProperties).toEqual({ L: list('300') });
    const more = await rollBack(arm, world, { afterRevert: { L: [...list('300'), { Key: 'new', Value: '1' }] } });
    expect(more.record.observedProperties).toEqual({ L: list('300') });
  });

  it('says nothing of a list declared as AWS held it and answered in another order', async () => {
    const L = ['p', 'q'];
    await rollBack(arm, { declared: { A: 'a' }, before: { A: 'a', L }, forward: { A: 'a', L } }, { afterRevert: { L: ['q', 'p'] } });
    const X = { X: 1 };
    await rollBack(arm, { declared: { A: 'a' }, before: { A: 'a', X }, forward: { A: 'a', X: '{"X":1}' } });
    expect(warnings()).toBe('');
  });

  it('reports the order the failed deploy sent', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', L: ['p', 'q'] }, forward: { A: 'a', L: ['q', 'p'] } };
    const { live, record } = await rollBack(arm, world, { refusesPutBack: true });
    expect(live['L']).toEqual(['q', 'p']);
    expect(record.observedProperties).toEqual({ A: 'a', L: ['p', 'q'] });
    expect(warnings()).toMatch(/at L,/);
  });

  it.runIf(applied)('never sends a declared value AWS did not hold before the failed deploy either', async () => {
    const world = { declared: { A: 'a', Role: 'old' }, before: { A: 'a', Role: 'new', Days: 30 }, forward: { A: 'a', Role: 'old', Days: 2 } };
    const { provider } = await rollBack(arm, world, { current: { A: 'a', Role: 'new', Days: 2 }, afterRevert: { Role: 'new' } });
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it.runIf(applied).each<[string, unknown, unknown, boolean]>([
    ['a cluster ARN for its name', 'c1', 'arn:aws:ecs:us-east-1:1:cluster/c1', true],
    ['a one-item list', 's3:Get', ['s3:Get'], true],
    ['members AWS adds to an entry', [{ Name: 'x', H: [] }], [{ Name: 'x', H: [], N: 1 }], true],
    ['ids in another order', ['sg-0000001', 'sg-0000002'], ['sg-0000002', 'sg-0000001'], true],
    ['a document as text', '{"S":[{"E":1}]}', { S: [{ E: 1 }] }, true],
    ['a longer list', ['com.orders'], ['com.orders', 'com.billing'], false],
    ['a longer word', ['com.orders'], ['com.orders.paid'], false],
    ['another order', ['a', 'b'], ['b', 'a'], false],
    ['a longer version in a list', { v: ['1'] }, { v: ['1.1'] }, false],
    ['an ARN in a list', { b: ['orders'] }, { b: ['arn:aws:s3:::orders'] }, false],
    ['a longer version in a list entry', { v: [{ prefix: '1' }] }, { v: [{ prefix: '1.beta' }] }, false],
    ['a longer version in a block', { API_VERSION: '1' }, { API_VERSION: '1.1' }, false],
    ['text for a number in a list entry', [{ N: 1 }], [{ N: '1' }], false],
    ['text for a block in a list', { s: ['{}'] }, { s: [{ exists: true }] }, false],
    ['text for a boolean in a list', { e: [true] }, { e: ['true'] }, false],
    ['text for a number', { Port: 80 }, { Port: '80' }, true],
    ['another case', 'MyName', 'myname', false],
    ['another name', 'c1', 'arn:aws:ecs:us-east-1:1:cluster/xc1', false],
    ['another number', 1, 10, false],
    ['a key for an alias', 'alias/k', 'arn:aws:kms:us-east-1:1:key/2', false],
  ])('reads %s as the declared value: %#', async (_name, sent, read, sends) => {
    const own = { A: 'a', V: sent };
    const world = { declared: own, before: { A: 'a', V: read, Days: 30 }, forward: { ...own, Days: 2 } };
    const { provider } = await rollBack(arm, world, { current: { A: 'a', V: read, Days: 2 }, afterRevert: { V: read } });
    expect(provider.update).toHaveBeenCalledTimes(sends ? 2 : 1);
  });

  it.runIf(applied).each([
    ['EngineVersion', '8.0', '8.0.39', 2],
    ['EngineVersion', '15', '15.4', 2],
    ['EngineVersion', '8.0', '8.01', 1],
    ['Prefix', '1', '1.1', 1],
  ])('reads %s %s as %s: %i updates', async (key, sent, read, updates) => {
    const own = { A: 'a', [key]: sent };
    const { provider } = await rollBack(
      arm,
      { declared: own, before: { A: 'a', [key]: read, Days: 30 }, forward: { ...own, Days: 2 } },
      { current: { A: 'a', [key]: read, Days: 2 }, afterRevert: { [key]: read } }
    );
    expect(provider.update).toHaveBeenCalledTimes(updates);
  });

  it.runIf(applied)('sends beside ids the read answers in another order', async () => {
    const [x, y] = ['sg-0000001', 'sg-0000002'];
    const own = { A: 'a', V: [x, y] };
    const { provider } = await rollBack(
      arm,
      { declared: own, before: { ...own, Days: 30 }, forward: { ...own, Days: 2 } },
      { afterRevert: { V: [y, x] } }
    );
    expect(provider.update).toHaveBeenCalledTimes(2);
  });

  it.runIf(applied)('reports the order the failed deploy sent as text', async () => {
    const own = { A: 'a' };
    const { record } = await rollBack(
      arm,
      { declared: own, before: { ...own, L: [1, 2] }, forward: { ...own, L: ['2', '1'] } },
      { current: { ...own, L: [2, 1] }, afterRevert: { L: [2, 1] } }
    );
    expect(record.observedProperties).toEqual({ A: 'a', L: [1, 2] });
    expect(warnings()).toMatch(/\bL\b/);
  });

  it.runIf(applied).each([
    ['a boolean', ['true'], [true]],
    ['a block', [{ prefix: 'prod' }], ['{"prefix":"prod"}']],
  ])('tells %s in a list from its text', async (_name, before, sent) => {
    const own = { A: 'a' };
    const { record } = await rollBack(arm, {
      declared: own,
      before: { ...own, P: { e: before } },
      forward: { ...own, P: { e: sent } },
    });
    expect(record.observedProperties).toEqual({ A: 'a', P: { e: before } });
  });

  it.runIf(applied)("never sends a function's layers over another order", async () => {
    const [a, b] = ['arn:aws:lambda:us-east-1:1:layer:a:1', 'arn:aws:lambda:us-east-1:1:layer:b:1'];
    const own = { A: 'a', Layers: [a, b] };
    const world = { declared: own, before: { A: 'a', Layers: [b, a], Timeout: 60 }, forward: { ...own, Timeout: 3 } };
    const { provider } = await rollBack(arm, world, {
      type: 'AWS::Lambda::Function',
      current: { A: 'a', Layers: [b, a], Timeout: 3 },
      afterRevert: { Layers: [b, a] },
    });
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it.runIf(applied).each([
    ['a list drift reads in any order', ['V'], 2],
    ['a list whose order drift compares', [], 1],
  ] as const)('sends beside %s', async (_name, unordered, updates) => {
    const own = { A: 'a', V: ['x', 'y'] };
    const V = ['y', 'x'];
    const { provider } = await rollBack(
      arm,
      { declared: own, before: { A: 'a', V, Days: 30 }, forward: { ...own, Days: 2 } },
      { current: { A: 'a', V, Days: 2 }, afterFirst: { V }, unordered: [...unordered] }
    );
    expect(provider.update).toHaveBeenCalledTimes(updates);
    expect(warnings()).not.toMatch(/also changed/);
  });

  it.runIf(applied)('does not take ids read in another order for a change', async () => {
    const [x, y] = ['sg-0000001', 'sg-0000002'];
    const own = { A: 'a', V: [x, y] };
    const { provider } = await rollBack(
      arm,
      { declared: own, before: { ...own, Days: 30 }, forward: { ...own, Days: 2 } },
      { secondRead: { A: 'a', V: [y, x], Days: 30 } }
    );
    expect(provider.update).toHaveBeenCalledTimes(2);
    expect(warnings()).not.toMatch(/also changed/);
  });

  it.runIf(applied)('names a declared list the second update changed too', async () => {
    const own = { A: 'a', Kinds: [{ Type: 'm' }] };
    const Kinds = [{ Type: 'm', Weight: 2 }];
    const world = { declared: own, before: { A: 'a', Kinds, Days: 30 }, forward: { ...own, Days: 2 } };
    const { record, live } = await rollBack(arm, world, {
      current: { A: 'a', Kinds, Days: 2 },
      afterFirst: { Kinds },
    });
    expect(live).toEqual({ ...own, Days: 30 });
    expect(record.observedProperties).toEqual({ A: 'a', Kinds, Days: 30 });
    expect(warnings()).toMatch(/also changed Kinds,/);
  });

  it.runIf(applied)('keeps no mark for a setting whose update succeeded', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { provider, record } = await rollBack(arm, world, { marks: 'A' });
    expect(provider.update).toHaveBeenCalledTimes(2);
    expect(record.unsettledProperties).toBeUndefined();
  });

  it('says nothing of a value back in another order, or masked in the record', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', L: ['p', 'q'] }, forward: { A: 'a', L: ['z'] } };
    await rollBack(arm, world, { afterRevert: { L: ['q', 'p'] } });
    const masked = { declared: { A: 'a' }, before: { A: 'a', Note: '***' }, forward: { A: 'a', Note: 'new' } };
    await rollBack(arm, masked, { afterRevert: { Note: 'original' } });
    expect(warnings()).toBe('');
  });

  it.runIf(applied)('does not ask for a forced deployment again', async () => {
    const own = { ServiceName: 'r-1', ForceNewDeployment: { EnableForceNewDeployment: true } };
    const world = { declared: own, before: { ...own, Days: 30 }, forward: { ...own, Days: 2 } };
    const { provider } = await rollBack(arm, world);
    expect(provider.update.mock.calls[1]!.slice(3, 5)).toEqual([
      { ServiceName: 'r-1', Days: 30 },
      { ServiceName: 'r-1', Days: 2 },
    ]);
  });

  it('keeps what the failed deploy switched off and the read leaves out', async () => {
    const world = {
      declared: { A: 'a' },
      before: { A: 'a', Connect: { Enabled: true, Namespace: 'n' } },
      forward: { A: 'a', Connect: { Enabled: false } },
    };
    const { record } = await rollBack(arm, world, { unread: 'Connect' });
    expect(record.observedProperties).toEqual(world.before);
    expect(warnings()).toMatch(/at Connect,/);
  });

  it('does not take an unrelated flag that moved alike for the same setting', async () => {
    const world = {
      declared: { A: 'a' },
      before: { A: 'a', Tagging: false, Exec: false },
      forward: { A: 'a', Tagging: true },
    };
    await rollBack(arm, world, { refusesPutBack: true, outside: { Exec: true } });
    expect(warnings()).toMatch(/at Tagging, which/);
  });

  it('does not promise a drift report for a setting that held nothing', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', L: [] }, forward: { A: 'a', L: ['x'] } };
    await rollBack(arm, world);
    expect(warnings()).toMatch(/has nothing to compare it with: declare the value/);
  });

  it('never leaves a setting live and unreported, whatever the shape', async () => {
    const scalar = fc.oneof(fc.integer({ min: 1, max: 9 }), fc.boolean(), fc.constantFrom('p', 'q', 'r'));
    const slot = fc.record({
      earlier: fc.option(scalar, { nil: undefined }),
      declared: fc.boolean(),
      forward: fc.option(scalar, { nil: undefined }),
    });
    const place = fc.constantFrom('top', 'member', 'block', 'attribute', 'undeclared attribute');
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(place, slot), { minLength: 1, maxLength: 6 }),
        fc.boolean(),
        fc.boolean(),
        async (cells, refusesPutBack, replacesBlocks) => {
          vi.clearAllMocks();
          const world: World = { declared: { A: 'a' }, before: { A: 'a' }, forward: { A: 'a' } };
          const put = (bag: Bag, where: string, i: number, value: unknown): void => {
            if (value === undefined) return;
            if (where === 'top') bag[`T${i}`] = value;
            else if (where.endsWith('attribute')) {
              const list = where === 'attribute' ? 'L' : 'U';
              bag[list] = [...((bag[list] as Bag[]) ?? []), { Key: `k${i}`, Value: String(value) }];
            } else {
              const name = where === 'member' ? 'M' : 'B';
              bag[name] = { ...(bag[name] as Bag), [`m${i}`]: value };
            }
          };
          for (const bag of [world.declared, world.before, world.forward]) {
            put(bag, 'member', 99, 'fixed');
            put(bag, 'attribute', 99, 'fixed');
          }
          cells.forEach(([place, { earlier, declared, forward }], i) => {
            // Such an API resets a declared block the same way on every deploy.
            const where = replacesBlocks && place !== 'top' ? 'block' : place;
            const own = declared && earlier !== undefined && where !== 'block' && where !== 'undeclared attribute';
            put(world.before, where, i, earlier);
            if (own) put(world.declared, where, i, earlier);
            put(world.forward, where, i, forward ?? (own ? earlier : undefined));
          });
          const { live, drift } = await rollBack(arm, world, { refusesPutBack, replacesBlocks });
          for (const key of new Set([...Object.keys(live), ...Object.keys(world.before)])) {
            const sorted = (v: unknown): unknown => (keyed(v) ? [...v].sort((a, b) => (String(a['Key']) < String(b['Key']) ? -1 : 1)) : v);
            const restored = JSON.stringify(sorted(live[key])) === JSON.stringify(sorted(world.before[key]));
            const parts = (bag: Bag): Map<string, unknown> => {
              const held = bag[key];
              if (keyed(held)) return new Map(held.map((e) => [String(e['Key']), e['Value']]));
              return new Map(isBag(held) ? Object.entries(held) : []);
            };
            const [now, was] = [parts(live), parts(world.before)];
            const moved = [...new Set([...now.keys(), ...was.keys()])].filter((m) => now.get(m) !== was.get(m));
            const own = drift.filter((path) => path.split('.')[0] === key);
            const reported = own.includes(key) || (own.length > 0 && moved.every((m) => own.some((path) => path.includes(m))));
            // A key AWS never held before is reported from the unset keys of a known type's schema.
            const unseen = !Object.hasOwn(world.before, key);
            expect(restored || reported || (unseen && warnings().includes(key))).toBe(true);
          }
        }
      ),
      { numRuns: 400 }
    );
  });
});

it('reports a top-level setting a known type had unset', async () => {
  const world = { declared: { GroupName: 'g' }, before: { GroupName: 'g' }, forward: { GroupName: 'g', Precedence: 5 } };
  const { record } = await rollBack('completed', world, { type: 'AWS::Cognito::UserPoolGroup' });
  expect(record.observedProperties).toEqual({ GroupName: 'g' });
});

describe('unfinished deploys rolled back one after the other', () => {
  const before9067: Bag = { A: 'a', Days: 30, C: { T: 'x', Inverted: false } };
  const base = { physicalId: 'r-1', resourceType: TYPE, attributes: {}, dependencies: [] };
  const oldest = { A: 'a', C: { T: 'x' } };
  const first = { A: 'b', C: { T: 'y' } };
  const second = { A: 'c', C: { T: 'z' } };
  const added = { C: { T: 'z', Path: '/p', Inverted: true }, Days: 2 };

  interface Runs {
    /** The bag each deploy sent, oldest first. The last one adds the settings. */
    bags: Bag[];
    snapshot?: Bag;
    /** The record the first deploy left has a snapshot of its own. */
    kept?: boolean;
    refusesPutBack?: boolean;
    /** The key a revert clears, as an API that turns a feature off. */
    clears?: string;
    /** Each deploy is undone by a command of its own. */
    separately?: boolean;
    /** What the template before every deploy declared beside `oldest`. */
    base?: Bag;
    /** No read works while the deploy of this number, oldest first, is undone. */
    readFailsAt?: number;
    /** Such a read answers nothing instead of failing. */
    readsNothing?: boolean;
    /** The oldest deploy's update failed. */
    oldestFailed?: boolean;
    /** The oldest deploy moved the resource to Cloud Control. */
    movesRoute?: boolean;
  }

  async function undo({ bags, ...options }: Runs) {
    const snapshot = options.snapshot ?? before9067;
    let live = bags.reduce<Bag>((held, bag) => keepingMerge(held, bag) as Bag, structuredClone(snapshot));
    const provider = {
      update: vi.fn(async (_l: string, _p: string, _t: string, desired: Bag) => {
        if (options.refusesPutBack && (desired['Days'] === 30 || (desired['C'] as Bag)['Inverted'] === false)) throw new Error('InvalidRequest');
        live = keepingMerge(live, desired) as Bag;
        if (options.clears) delete live[options.clears];
        return { physicalId: 'r-1', wasReplaced: false };
      }),
      readCurrentState: vi.fn(async () => {
        if (segments.length === options.readFailsAt) {
          if (options.readsNothing) return undefined;
          throw new Error('ThrottlingException');
        }
        return structuredClone(live);
      }),
    };
    const routed = options.movesRoute === true;
    const route = routed ? { provisionedBy: 'cc-api' as const } : {};
    const op = { logicalId: ID, changeType: 'UPDATE' as const, resourceType: TYPE, physicalId: 'r-1', ...route };
    const before = (i: number): ResourceState =>
      // A failed update leaves the record, snapshot included, as it was.
      i === 0 || (i === 1 && options.oldestFailed)
        ? { ...base, properties: { ...oldest, ...options.base }, observedProperties: snapshot, ...(routed && { provisionedBy: 'sdk' as const }) }
        : {
            ...base,
            ...route,
            properties: bags[i - 1]!,
            ...(i === 1 && options.kept && { observedProperties: keepingMerge(snapshot, bags[0]) as Bag }),
          };
    const segments = bags.map((properties, i) => {
      const failed = i === 0 && options.oldestFailed === true;
      const one = { ...op, previousState: before(i) };
      return {
        timestamp: i + 1,
        runId: `r${i}`,
        operations: failed ? [] : [{ ...one, properties, oldResourceRetained: false }],
        ...(failed && { failedOperations: [{ ...one, attemptedProperties: properties }] }),
      };
    });
    let state: Record<string, ResourceState> = { [ID]: { ...base, ...route, properties: bags.at(-1)! } };
    while (segments.length > 0) {
      const segment = segments.at(-1)!;
      const ctx = {
        region: 'us-east-1',
        logger,
        providerRegistry: { getProviderFor: () => ({ provider, ...route }) },
        recordEvent: () => {},
        // An automatic rollback has only the segments of earlier runs.
        ccCreateHistory: { state: { resources: state }, segments: options.separately ? segments.slice(0, -1) : segments },
      } as unknown as RollbackExecutorContext;
      const result = segment.failedOperations
        ? await replayFailedOperations(segment.failedOperations as never, state, 'S', ctx, {})
        : await replayRollback(segment.operations, state, 'S', ctx, {});
      expect(result.failures).toBe(0);
      segments.pop();
      // The next command loads the state again.
      if (options.separately) state = structuredClone(state);
    }
    return { live, record: state[ID]!, provider };
  }

  const runs: [string, Runs][] = [
    ['two', { bags: [first, { ...first, ...added }] }],
    ['two, the older with a snapshot', { bags: [first, { ...first, ...added }], kept: true }],
    ['two, by separate commands', { bags: [first, { ...first, ...added }], separately: true }],
    ['three', { bags: [first, second, { ...second, ...added }] }],
    ['three, by separate commands', { bags: [first, second, { ...second, ...added }], separately: true }],
    ['two, the older a failed update', { bags: [first, { ...first, ...added }], oldestFailed: true }],
  ];

  it.each(runs)("puts back the newest one's setting: %s", async (_name, options) => {
    const { live, record } = await undo(options);
    expect(live['Days']).toBe(30);
    expect(live['C']).toEqual({ T: 'x', Path: '/p', Inverted: false });
    expect(record.observedProperties).toEqual(before9067);
    expect(warnings()).toMatch(/at C\.Path,/);
  });

  it.each([...runs, ['two, the older on another route', { bags: [first, { ...first, ...added }], movesRoute: true }] as [string, Runs]])(
    'keeps reporting what it cannot put back: %s',
    async (_name, options) => {
      const { live, record } = await undo({ ...options, refusesPutBack: true });
      expect(live['Days']).toBe(2);
      expect(record.properties).toEqual(oldest);
      expect(record.observedProperties).toEqual(before9067);
      expect(warnings()).toMatch(/Days/);
    }
  );

  it.each([1, 2, 3])('keeps the setting in sight when the reads of revert %s fail', async (readFailsAt) => {
    const { live, record } = await undo({ bags: [first, second, { ...second, ...added }], refusesPutBack: true, readFailsAt });
    expect(live['Days']).toBe(2);
    expect(record.observedProperties?.['Days'] ?? 30).toBe(30);
    expect(warnings()).toMatch(/Days/);
    if (readFailsAt === 3) expect(warnings()).toMatch(/did not check whether AWS still holds .*Days/);
  });

  it('keeps an attribute of a list in sight through separate commands', async () => {
    const list = (idle: string, delay: string): Bag => ({ L: [{ Key: 'idle', Value: idle }, { Key: 'delay', Value: delay }] });
    const { record, provider } = await undo({
      bags: [{ ...first, L: [{ Key: 'idle', Value: '9' }] }, { ...first, L: [{ Key: 'idle', Value: '9' }, { Key: 'delay', Value: '17' }] }],
      snapshot: { ...before9067, ...list('60', '300') },
      base: { L: [{ Key: 'idle', Value: '60' }] },
      separately: true,
      kept: true,
    });
    expect(provider.update.mock.calls.some((call) => JSON.stringify(call[3]).includes('"300"'))).toBe(true);
    expect(record.observedProperties).toEqual({ ...before9067, ...list('60', '300') });
  });

  it("does not carry one copy's leftover to the copy an older deploy had", async () => {
    const state = {};
    const op = { logicalId: ID, resourceType: TYPE, properties: { A: 'b', Days: 2 } };
    const run = (physicalId: string, was: number, live: Bag, forward: Bag) =>
      withRefreshedObservedBaseline(
        { ...base, physicalId, properties: { A: 'a' }, observedProperties: { A: 'a', Days: was } },
        {
          provider: { readCurrentState: async () => live },
          op: { ...op, properties: forward },
          desiredProps: { A: 'a' },
          restored: { ...base, properties: { A: 'a' } },
          stateResources: state,
          secrets: new Map(),
          noEcho: { substituted: [] },
          mask: (text: string) => text,
          logger,
          inScope: (fn: () => unknown) => fn(),
          publicTokens: new Set(),
          applied: true,
        } as never
      );
    await run('copy-2', 30, { A: 'a', Days: 2 }, { A: 'b', Days: 2 });
    const older = await run('copy-1', 45, { A: 'a', Days: 45 }, { A: 'b' });
    expect(older.observedProperties).toEqual({ A: 'a', Days: 45 });
    const same = await run('copy-2', 45, { A: 'a', Days: 2 }, { A: 'b' });
    expect(same.observedProperties).toEqual({ A: 'a', Days: 30 });
  });

  it('names what it could not check when the read answers nothing', async () => {
    const { record } = await undo({ bags: [first, { ...first, ...added }], refusesPutBack: true, readFailsAt: 2, readsNothing: true });
    expect(record.observedProperties?.['Days']).toBe(30);
    expect(warnings()).toMatch(/did not check whether AWS still holds .*Days/);
  });

  it('keeps a block whole through a failed read', async () => {
    const Connect = { Enabled: true, Namespace: 'n', Services: ['web'] };
    const { record } = await undo({
      bags: [first, { ...first, Connect: { Enabled: true, Namespace: 'n' } }],
      snapshot: { ...before9067, Connect },
      readFailsAt: 2,
      clears: 'Connect',
    });
    expect(record.observedProperties).toEqual({ ...before9067, Connect });
  });

  it("keeps an attribute in sight through a failed read when the older template declares another", async () => {
    const list = (more: Bag[]): Bag => ({ L: [{ Key: 'idle', Value: '60' }, ...more] });
    const { record } = await undo({
      bags: [first, { ...first, L: [{ Key: 'protect', Value: 'true' }] }],
      snapshot: { ...before9067, ...list([{ Key: 'protect', Value: 'false' }]) },
      base: list([]),
      refusesPutBack: true,
      readFailsAt: 2,
    });
    expect(record.observedProperties?.['L']).toEqual(list([{ Key: 'protect', Value: 'false' }])['L']);
  });

  it('drops a leftover the older template declares', async () => {
    const { record } = await undo({ bags: [first, { ...first, Days: 2 }], base: { Days: 5 }, refusesPutBack: true, kept: true });
    expect(record.observedProperties?.['Days']).toBe(5);
    expect(record.properties['Days']).toBe(5);
  });

  it('takes no value of an older snapshot that a later template turned into a secret', () => {
    const old: ResourceState = { ...base, properties: { A: 'gone-value' }, observedProperties: { A: 'gone-value', Note: 'gone-value', Days: 30 } };
    const record: ResourceState = { ...base, properties: { A: '{{resolve:secretsmanager:s}}' } };
    const op = { logicalId: ID, changeType: 'UPDATE' as const, resourceType: TYPE, physicalId: 'r-1', previousState: old, properties: record.properties };
    const prior = priorBaselineOf(record, { logicalId: ID, properties: { A: 'x' } }, {
      state: { resources: { [ID]: record } },
      segments: [{ timestamp: 1, runId: 'r', operations: [op] }],
    } as never);
    expect(prior?.snapshot).toEqual({ Days: 30 });
  });

  describe('a setting an earlier failed deploy dropped (#9673)', () => {
    const target = (Id: string, Input = Id): Bag => ({ Id, Input });
    /** What the first deploy declares and the second drops, the rest of the template, and another value. */
    const DROPPED: Record<string, [Bag, Bag, Bag]> = {
      'a list entry': [{ L: [target('a'), target('b')] }, { L: [target('a')] }, { L: [target('a'), target('b', 'z')] }],
      'a map member': [{ M: { A: '1', B: '2' } }, { M: { A: '1' } }, { M: { A: '1', B: '9' } }],
      'a nested member': [{ M: { In: { A: '1', B: '2' } } }, { M: { In: { A: '1' } } }, { M: { In: { A: '1', B: '9' } } }],
      'a whole property': [{ P: { X: '1' } }, {}, { P: { X: '9' } }],
      'a scalar': [{ N: 5 }, {}, { N: 9 }],
    };
    const record0 = base;
    const undoTwice = async (o: { own: Bag; kept: Bag; failed: Bag; live: Bag; beside?: Bag; type?: string; route?: 'sdk' | 'cc-api' }) => {
      const type = o.type ?? TYPE;
      const route = o.route === undefined ? {} : { provisionedBy: o.route };
      const base = { ...record0, resourceType: type, ...route };
      const state = { [ID]: { ...base, properties: o.failed } } as Record<string, ResourceState>;
      const snapshot = { ...o.own, ...o.beside };
      const op = { logicalId: ID, changeType: 'UPDATE' as const, resourceType: type, physicalId: 'r-1', ...route };
      const older = {
        timestamp: 1,
        runId: 'r0',
        operations: [{ ...op, properties: o.kept, previousState: { ...base, properties: o.own, observedProperties: snapshot } }],
      };
      const provider = {
        update: vi.fn(async () => ({ physicalId: 'r-1', wasReplaced: false })),
        readCurrentState: vi.fn(async () => structuredClone(o.live)),
      };
      const ctx = {
        region: 'us-east-1',
        logger,
        providerRegistry: { getProviderFor: () => ({ provider, ...route }) },
        recordEvent: () => {},
        ccCreateHistory: { state: { resources: state }, segments: [older] },
      } as unknown as RollbackExecutorContext;
      const undone = { ...op, properties: o.failed, oldResourceRetained: false, previousState: { ...base, properties: o.kept } };
      expect((await replayRollback([undone], state, 'S', ctx, {})).failures).toBe(0);
      return state[ID]!;
    };
    const cases = Object.entries(DROPPED).flatMap(([shape, [own, kept, other]]) =>
      [
        ['the same value again', own],
        ['another value', other],
      ].map(([what, failed]) => ({ name: `${shape}, ${what as string}`, own, kept, failed: failed as Bag }))
    );

    it.each(cases)('is not expected back: $name', async ({ own, kept, failed }) => {
      const record = await undoTwice({ own, kept, failed, live: kept });
      expect(record.observedProperties).toBeUndefined();
      expect(warnings()).not.toMatch(/left AWS at another value/);
    });

    it.each(cases)('stays in sight where AWS still holds what the failed deploy set: $name', async ({ own, kept, failed }) => {
      await undoTwice({ own, kept, failed, live: failed });
      expect(warnings()).toMatch(/AWS still holds what the failed deploy left/);
    });

    it.each(['9', '1'])('still names a member the failed deploy lost where AWS keeps the dropped property, the other at %s', async (A) => {
      const own = { M: { A: '1', B: '2' } };
      const failed = { M: { A } };
      const record = await undoTwice({ own, kept: {}, failed, live: failed });
      expect(warnings()).toMatch(/M\.B/);
      expect(record.observedProperties).toEqual(own);
    });

    it.each([
      ['a property AWS keeps by measurement', 'AWS::Glue::Crawler', true, 0, []],
      ['a kept property a deploy in between moved', 'AWS::Glue::Crawler', true, 1, [{ Description: 'q' }]],
      ['the same property on the SDK route', 'AWS::Glue::Crawler', false, 1, []],
      ['a property AWS resets by measurement', 'AWS::Glue::Job', true, 1, []],
    ])('names a value set again only where the drop would have removed it: %s', (_what, resourceType, onCloudControl, told, moved) => {
      const own = { Description: 'p' };
      const bags = { resourceType, desired: {}, forward: [own], forwardRead: undefined, earlier: own, live: own };
      expect(settledWithDropped([], bags, { before: own, later: [own, {}, ...moved], after: {}, onCloudControl })).toHaveLength(told);
    });

    it.each([
      ['cc-api', false],
      ['sdk', true],
    ] as const)('takes the measurement on the route of the revert: %s', async (route, told) => {
      const own = { Description: 'p' };
      await undoTwice({ own, kept: {}, failed: own, live: own, type: 'AWS::Glue::Crawler', route });
      expect(/AWS still holds/.test(warnings())).toBe(told);
    });

    it('says nothing of a setting no template dropped, which AWS held before too', async () => {
      const own = { M: { A: '1' } };
      const failed = { M: { A: '1', D: '5' } };
      await undoTwice({ own, kept: own, failed, live: failed, beside: failed });
      expect(warnings()).not.toMatch(/AWS still holds/);
    });

    it('takes another member left in a block the template keeps for no proof', async () => {
      await undoTwice({
        own: { M: { A: '1', B: '2' } },
        kept: { M: { A: '1' } },
        failed: { M: { A: '1', B: '9', C: '3' } },
        live: { M: { A: '1', C: '3' } },
      });
      expect(warnings()).toMatch(/M\.C/);
      expect(warnings()).not.toMatch(/M\.B/);
    });

    it('still names a setting no template declared, which the rollback reset', async () => {
      const own = { M: { A: '1' } };
      const record = await undoTwice({ own, kept: own, failed: { M: { A: '1', D: '7' } }, live: own, beside: { M: { A: '1', D: '5' } } });
      expect(warnings()).toMatch(/left AWS at another value than before the failed deploy at M\.D/);
      expect(record.observedProperties).toEqual({ M: { A: '1', D: '5' } });
    });
  });

  it('says nothing of a failed read when nothing could be left', async () => {
    await undo({ bags: [first, second], readFailsAt: 2 });
    expect(warnings()).not.toMatch(/did not check/);
  });

  it('sends no value an unfinished deploy in between may have moved', async () => {
    const { provider } = await undo({ bags: [{ ...first, Days: 5 }, first, { ...first, Days: 2 }] });
    expect(provider.update.mock.calls.slice(0, 1).map((call) => call[3])).toEqual([first]);
    expect(warnings()).toMatch(/at Days/);
  });

  it('sends and keeps no value of an older snapshot that may repeat a secret', async () => {
    const { provider, record } = await undo({
      bags: [first, { ...first, Days: 2, Note: 'n' }],
      snapshot: { ...before9067, Note: '***' },
    });
    expect(record.observedProperties).toEqual({ ...before9067, Note: '***' });
    expect(JSON.stringify(provider.update.mock.calls.map((call) => call.slice(3, 5)))).not.toMatch(/\*\*\*|resolve/);
  });

  it('names what stays on a resource with no snapshot anywhere', async () => {
    const world = { declared: { A: 'a' }, before: { A: 'a', Days: 30 }, forward: { A: 'a', Days: 2 } };
    const { record } = await rollBack('completed', world, { restored: { observedProperties: undefined as never }, noCurrent: true });
    expect(record.observedProperties).toBeUndefined();
    expect(warnings()).toMatch(/at Days, .* has nothing to compare it with/);
  });
});
