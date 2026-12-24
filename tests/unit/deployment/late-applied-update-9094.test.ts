/**
 * An update AWS applies after the deploy's own read. That read holds the value the update replaced,
 * and as the drift baseline it made `cdkd drift` report the update itself, and `--revert` undo it.
 *
 * Over every SDK provider that reads back and every scalar or object property its schema declares,
 * through the deploy's real mark, the rollback's real baseline and drift's real comparison, for each
 * way the read can precede the apply (the provider says the key is moving, `--no-wait`, neither):
 * once AWS holds the sent value drift is clean, and while it does not drift reports the key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { markUnappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { baselineAfterRevert } from '../../../src/deployment/rollback-executor/replay-revert-unapplied.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { withUnsettledRecordChanges } from '../../../src/cli/commands/drift/unsettled-changes.js';
import { scalarTypeTreeFor } from '../../../src/provisioning/schema-scalar-coerce.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const { realAws } = loadProviderRegistries();
const VALUES: Record<string, readonly [unknown, unknown]> = {
  s: ['cdkd-v0', 'cdkd-v1'],
  i: [1, 2],
  n: [1.5, 2.5],
  b: [false, true],
};

/** A read never holds these: AWS returns a state machine's definition as `Definition`. */
const NEVER_READ = new Set(['AWS::StepFunctions::StateMachine.DefinitionString']);

/** Keys whose generated value AWS could not hold. */
const OWN_VALUES: Record<string, readonly [unknown, unknown]> = {
  // `BatchReportMode`, its first member, is dropped unless the source reports its status.
  'AWS::CodeBuild::Project.BuildBatchConfig': [{ TimeoutInMins: 10 }, { TimeoutInMins: 20 }],
};

interface Case {
  id: string;
  type: string;
  key: string;
  provider: ResourceProvider;
  before: unknown;
  after: unknown;
}

const cases: Case[] = [];
for (const type of realAws.getRegisteredTypes().sort()) {
  if (realAws.getProviderType(type) !== 'sdk') continue;
  const provider = realAws.getProvider(type);
  if (provider.readCurrentState === undefined) continue;
  for (const [key, node] of Object.entries((await scalarTypeTreeFor(type)) ?? {})) {
    if (NEVER_READ.has(`${type}.${key}`)) continue;
    const own = OWN_VALUES[`${type}.${key}`];
    if (own) {
      cases.push({ id: `${type}.${key}`, type, key, provider, before: own[0], after: own[1] });
      continue;
    }
    if (typeof node === 'string') {
      const pair = VALUES[node];
      if (pair) cases.push({ id: `${type}.${key}`, type, key, provider, before: pair[0], after: pair[1] });
      continue;
    }
    const item = (node as Record<string, unknown>)['[]'];
    if (typeof item === 'string' && VALUES[item]) {
      const [a, b] = VALUES[item]!;
      cases.push({ id: `${type}.${key}`, type, key, provider, before: [a], after: [b] });
      continue;
    }
    const member = Object.entries(node).find(
      ([sub, code]) => sub !== '[]' && typeof code === 'string' && VALUES[code] !== undefined
    );
    if (member === undefined) continue;
    const [sub, code] = member as [string, string];
    const [a, b] = VALUES[code]!;
    cases.push({ id: `${type}.${key}`, type, key, provider, before: { [sub]: a }, after: { [sub]: b } });
  }
}

/** Answers `moving` for the keys AWS is still changing, or has no such hook. */
function withTransition(provider: ResourceProvider, moving: boolean): ResourceProvider {
  return Object.assign(Object.create(provider) as ResourceProvider, {
    ownUpdateInTransition: undefined,
    unsettledInTransition: moving
      ? async (_p: string, _l: string, _t: string, names: ReadonlySet<string>) => names
      : undefined,
  });
}

const record = (c: Case, value: unknown, observed?: unknown): ResourceState => ({
  physicalId: 'p-1',
  resourceType: c.type,
  provisionedBy: 'sdk',
  properties: { [c.key]: value },
  attributes: {},
  dependencies: [],
  ...(observed !== undefined && { observedProperties: { [c.key]: observed } }),
});

async function driftOf(c: Case, resource: ResourceState, live: unknown): Promise<string[]> {
  const aws = { [c.key]: live };
  const compared = await computeDriftChanges({
    resource,
    logicalId: 'R',
    provider: c.provider,
    comparisonBaseline: resource.observedProperties!,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  const changes = await withUnsettledRecordChanges({ resource, provider: c.provider, aws, changes: compared });
  return changes.map((change) => change.path);
}

type Mode = 'moving' | 'no-wait' | 'unknown';
const MODES: readonly Mode[] = ['moving', 'no-wait', 'unknown'];

async function inMode<T>(mode: Mode, run: () => Promise<T>): Promise<T> {
  vi.stubEnv('CDKD_NO_WAIT', mode === 'no-wait' ? 'true' : undefined);
  try {
    return await run();
  } finally {
    vi.stubEnv('CDKD_NO_WAIT', undefined);
  }
}

function other(value: unknown): unknown {
  if (typeof value === 'string') return `${value}-other`;
  if (typeof value === 'number') return value + 10;
  if (Array.isArray(value)) return value.map(other);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, other(v)]));
}

async function rollback(c: Case, provider: ResourceProvider, held: unknown): Promise<ResourceState> {
  const restored = record(c, c.after);
  const { baseline } = await baselineAfterRevert({
    logicalId: 'R',
    record: restored,
    earlier: { [c.key]: held },
    proof: { [c.key]: held },
    // A template may spell a number as a string.
    reverted: [{ [c.key]: typeof c.before === 'number' ? String(c.before) : c.before }],
    converged: new Set(),
    read: { [c.key]: c.before },
    provider,
    logger: { debug: () => {}, warn: () => {} },
  });
  return { ...restored, observedProperties: baseline };
}

const WRITERS = {
  deploy: async (c: Case, provider: ResourceProvider): Promise<ResourceState> => {
    const saved = record(c, c.after, c.before);
    await markUnappliedSentKeys(
      { warn: () => {} },
      { provider },
      'R',
      saved,
      record(c, c.before, c.before),
      { [c.key]: c.before }
    );
    return saved;
  },
  rollback: (c: Case, provider: ResourceProvider): Promise<ResourceState> =>
    rollback(c, provider, c.after),
  // `drift --accept` had taken a value the template does not hold (a boolean has no third one, and a block AWS may merge).
  'rollback over an accepted value': (c: Case, provider: ResourceProvider): Promise<ResourceState> =>
    rollback(c, provider, typeof c.after === 'object' && !Array.isArray(c.after) ? c.after : other(c.after)),
};

beforeEach(() => vi.stubEnv('AWS_REGION', 'us-east-1'));
afterEach(() => vi.unstubAllEnvs());

describe('an update AWS applies after the read is not drift, whatever wrote the baseline', () => {
  it('covers the SDK read-back surface', () => {
    expect(new Set(cases.map((c) => c.type)).size).toBeGreaterThanOrEqual(140);
    expect(cases.length).toBeGreaterThanOrEqual(1650);
  });

  for (const writer of Object.keys(WRITERS) as (keyof typeof WRITERS)[]) {
    it.each(MODES)(`${writer}, %s`, async (mode) => {
      const wrong: string[] = [];
      const silent: string[] = [];
      for (const c of cases) {
        const saved = await inMode(mode, () => WRITERS[writer](c, withTransition(c.provider, mode === 'moving')));
        if ((await driftOf(c, saved, c.after)).length > 0) wrong.push(c.id);
        if ((await driftOf(c, saved, c.before)).length > 0) continue;
        // Some properties drift never compares, whatever the baseline.
        if ((await driftOf(c, record(c, c.after, c.after), c.before)).length > 0) silent.push(c.id);
      }
      expect(wrong).toEqual([]);
      expect(silent).toEqual([]);
    });
  }
});

describe('what else the baseline holds after such an update', () => {
  const QUEUE = 'AWS::SQS::Queue';
  const NEPTUNE = 'AWS::Neptune::DBInstance';
  const CLUSTER = 'AWS::Neptune::DBCluster';
  const bag = (type: string, properties: Record<string, unknown>, observed: Record<string, unknown>): ResourceState => ({
    physicalId: 'p-1',
    resourceType: type,
    provisionedBy: 'sdk',
    properties,
    attributes: {},
    dependencies: [],
    observedProperties: observed,
  });
  const deploy = async (
    type: string,
    [before, baseline]: [Record<string, unknown>, Record<string, unknown>],
    after: Record<string, unknown>,
    mode: Mode,
    read = baseline
  ): Promise<ResourceState> => {
    const saved = bag(type, after, structuredClone(read));
    await inMode(mode, () =>
      markUnappliedSentKeys(
        { warn: () => {} },
        { provider: withTransition(realAws.getProvider(type), mode !== 'unknown') },
        'R',
        saved,
        bag(type, before, baseline),
        read
      )
    );
    return saved;
  };

  it.each(MODES)('the sent value, so accepting another property loses nothing: %s', async (mode) => {
    const start = { VisibilityTimeout: 30, DelaySeconds: 0 };
    const saved = await deploy(QUEUE, [start, start], { ...start, VisibilityTimeout: 60 }, mode);
    expect(saved.observedProperties).toEqual({ ...start, VisibilityTimeout: 60 });
    expect(saved.unsettledProperties).toEqual(mode === 'unknown' ? ['VisibilityTimeout'] : undefined);
  });

  it.each(MODES)('a tag added outside cdkd, but not one the update drops: %s', async (mode) => {
    const tag = (Key: string, Value: string) => ({ Key, Value });
    const saved = await deploy(
      QUEUE,
      [
        { Tags: [tag('A', '1'), tag('dropped', '1')] },
        { Tags: [tag('A', '1'), tag('dropped', '1'), tag('outside', 'x')] },
      ],
      { Tags: [tag('A', '2')] },
      mode
    );
    expect(saved.observedProperties!['Tags']).toEqual([tag('A', '2'), tag('outside', 'x')]);
  });

  it.each(MODES)('the sent value after a second deploy sends an unsettled property again: %s', async (mode) => {
    const start = { VisibilityTimeout: 30 };
    const sent = { VisibilityTimeout: 60 };
    const saved = await deploy(QUEUE, [start, start], sent, 'unknown');
    expect(saved.unsettledProperties).toEqual(['VisibilityTimeout']);
    // What the second deploy records before the drain: the mark, and the same stale read.
    saved.observedProperties = { ...start };
    await inMode(mode, () =>
      markUnappliedSentKeys({ warn: () => {} }, { provider: realAws.getProvider(QUEUE) }, 'R', saved, bag(QUEUE, sent, sent), start)
    );
    expect(saved.observedProperties).toEqual(sent);
    expect(saved.unsettledProperties).toEqual(['VisibilityTimeout']);
  });

  it('what AWS shows at a mark Cloud Control left, whose record keeps the replaced value', async () => {
    const old = { VisibilityTimeout: 30 };
    const applied = { VisibilityTimeout: 60 };
    const saved = { ...bag(QUEUE, old, { ...applied }), provisionedBy: 'cc-api' as const, unsettledProperties: ['VisibilityTimeout'] };
    await markUnappliedSentKeys({ warn: () => {} }, { provider: realAws.getProvider(QUEUE) }, 'R', saved, bag(QUEUE, old, old), applied);
    expect(saved.observedProperties).toEqual(applied);
  });

  it('asks the provider nothing under --no-wait where the read is proven stale', async () => {
    const asked = vi.fn(async (_id: string, _type: string, names: ReadonlySet<string>) => names);
    const start = { VisibilityTimeout: 30 };
    const saved = bag(QUEUE, { VisibilityTimeout: 60 }, { ...start });
    const provider = Object.create(realAws.getProvider(QUEUE), { ownUpdateInTransition: { value: asked } });
    await inMode('no-wait', () =>
      markUnappliedSentKeys({ warn: () => {} }, { provider }, 'R', saved, bag(QUEUE, start, start), start)
    );
    expect(saved.observedProperties).toEqual({ VisibilityTimeout: 60 });
    expect(asked).not.toHaveBeenCalled();
  });

  it('keeps every tag where the recorded mask positions are those of the read', async () => {
    const tags = ['A', 'B'].map((Key) => ({ Key, Value: '1' }));
    const saved = bag(QUEUE, { Tags: [tags[1]] }, { Tags: tags });
    saved.observedMaskedLeaves = [['Tags', '1', 'Value']] as never;
    await markUnappliedSentKeys({ warn: () => {} }, { provider: realAws.getProvider(QUEUE) }, 'R', saved, bag(QUEUE, { Tags: tags }, { Tags: tags }), { Tags: tags });
    expect(saved.observedProperties).toEqual({ Tags: tags });
  });

  it('no first-time string while something else moves: AWS may hold it under another name', async () => {
    const arn = 'arn:aws:kms:us-east-1:123456789012:key/k';
    const db = { DBInstanceClass: 'db.t4g.micro' };
    const read = { ...db, PerformanceInsightsKMSKeyId: arn };
    const saved = await deploy(
      'AWS::RDS::DBInstance',
      [db, read],
      { ...db, PerformanceInsightsKMSKeyId: 'alias/aws/rds' },
      'moving'
    );
    expect(saved.observedProperties).toEqual(read);
  });

  it.each(MODES)('the new tag value where AWS has only removed the dropped one: %s', async (mode) => {
    const [a1, a2, b] = [['A', '1'], ['A', '2'], ['B', '1']].map(([Key, Value]) => ({ Key, Value }));
    const before = { Tags: [a1, b] };
    const saved = await deploy(QUEUE, [before, before], { Tags: [a2] }, mode, { Tags: [a1] });
    expect(saved.observedProperties!['Tags']).toEqual([a2]);
  });

  it.each(MODES)('no tag an update only removes, for every type that reads tags: %s', async (mode) => {
    const tagged = [...new Map(cases.map((c) => [c.type, c])).values()].filter((c) =>
      c.provider.getDriftReadbackKeys?.(c.type)?.includes('Tags')
    );
    expect(tagged.length).toBeGreaterThanOrEqual(60);
    const reported: string[] = [];
    for (const c of tagged) {
      const { type } = c;
      // The template and the read both spell these tags as a map.
      const isMap = type.startsWith('AWS::ApiGatewayV2::');
      const tags = (...keys: string[]) =>
        isMap ? Object.fromEntries(keys.map((k) => [k, '1'])) : keys.map((Key) => ({ Key, Value: '1' }));
      for (const [before, after] of [[tags('A', 'B'), tags('A')], [tags('B'), undefined]]) {
        const saved = await deploy(
          type,
          [{ Tags: before }, { Tags: before }],
          after === undefined ? {} : { Tags: after },
          mode
        );
        for (const live of after === undefined ? [tags(), undefined] : [after]) {
          const changes = await driftOf({ ...c, key: 'Tags' }, saved, live);
          if (changes.length > 0) reported.push(`${type} ${JSON.stringify(live)}`);
        }
      }
    }
    expect(reported).toEqual([]);
  });

  it.each([
    ['moving', ['sg-new']],
    ['no-wait', ['sg-new']],
    // AWS may spell an added value its own way, so nothing tells the two apart.
    ['unknown', ['sg-old']],
  ] as const)('a list declared for the first time: %s', async (mode, expected) => {
    const saved = await deploy(CLUSTER, [{}, { VpcSecurityGroupIds: ['sg-old'] }], { VpcSecurityGroupIds: ['sg-new'] }, mode);
    expect(saved.observedProperties!['VpcSecurityGroupIds']).toEqual(expected);
    expect(saved.unsettledProperties).toBeUndefined();
  });

  it.each([
    ['moving', 'db.r5.xlarge'],
    ['no-wait', 'db.r5.xlarge'],
    ['unknown', 'db.r5.2xlarge'],
  ] as const)('a value sent over one taken by --accept: %s', async (mode, expected) => {
    const saved = await deploy(
      NEPTUNE,
      [{ DBInstanceClass: 'db.r5.large' }, { DBInstanceClass: 'db.r5.2xlarge' }],
      { DBInstanceClass: 'db.r5.xlarge' },
      mode
    );
    expect(saved.observedProperties!['DBInstanceClass']).toBe(expected);
  });
});
