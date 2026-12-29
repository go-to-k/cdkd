/**
 * After a write that changes one member of a property, a change made outside cdkd to another member is
 * still drift, and `--revert` is not refused. Over every map, object and list of objects the registry
 * schemas declare at the top level, with the provider cdkd uses for the type, on each kind of write.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const denied = vi.hoisted(() => ({
  send: () =>
    Promise.reject(
      Object.assign(new Error('not authorized'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } })
    ),
  config: { region: () => Promise.resolve('us-east-1') },
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => new Proxy({}, { get: () => denied }),
}));

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { isTagListKey } from '../../../src/cli/commands/drift/revert-merge.js';
import { sentUnshownDriftKeys } from '../../../src/cli/commands/drift/revert-deploy-sent.js';
import { installExpectedBaseline } from '../../../src/deployment/deploy-engine/observed-capture-expected.js';
import { markUnappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { baselineAfterRevert } from '../../../src/deployment/rollback-executor/replay-revert-unapplied.js';
import { DERIVED_MEMBERS, withNewerUnsentMembers } from '../../../src/deployment/unsent-members.js';
import { elbv2AttributeKeys } from '../../../src/provisioning/elbv2-attributes-patch.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

type Bag = Record<string, unknown>;
type Members = Record<string, number>;
type Shape = 'map' | 'object' | 'list';

const registry = loadProviderRegistries().realAws;
const TEXTS = ['red', 'blue', 'hand', 'okay', 'more'];
const valueAs = (kind: unknown, n: number): unknown => (kind === 's' ? TEXTS[n] : 100 + n);
const isPlain = (kind: unknown): boolean => ['s', 'n', 'i'].includes(kind as string);

interface Row {
  type: string;
  key: string;
  shape: Shape;
  /** The kind of a member's value. */
  of: string;
  spell: (members: Members) => unknown;
  provider: ResourceProvider;
  provisionedBy: 'sdk' | 'cc-api';
}

function shapeOf(schema: unknown): Pick<Row, 'shape' | 'of' | 'spell'> | undefined {
  if (typeof schema !== 'object' || schema === null) return undefined;
  const bag = schema as Bag;
  if ('{}' in bag) {
    const kind = bag['{}'];
    if (!isPlain(kind)) return undefined;
    return {
      shape: 'map',
      of: kind as string,
      spell: (members) => Object.fromEntries(Object.entries(members).map(([k, n]) => [k, valueAs(kind, n)])),
    };
  }
  if ('[]' in bag) {
    const entry = bag['[]'];
    if (typeof entry !== 'object' || entry === null) return undefined;
    const members = Object.entries(entry as Bag);
    const name = members.find(([k, kind]) => kind === 's' && /(?:Id|Key|Name)$/.test(k))?.[0];
    const value = members.find(([k, kind]) => k !== name && isPlain(kind) && !/(?:Id|Key|Name|Arn)$/.test(k));
    if (name === undefined || value === undefined) return undefined;
    return {
      shape: 'list',
      of: value[1] as string,
      spell: (held) => Object.entries(held).map(([k, n]) => ({ [name]: k, [value[0]]: valueAs(value[1], n) })),
    };
  }
  const plain = Object.entries(bag).filter(([, kind]) => isPlain(kind));
  if (plain.length < 2) return undefined;
  const [a, b] = plain as [[string, string], [string, string]];
  return {
    shape: 'object',
    of: b[1],
    spell: ({ a: x, b: y }) => ({
      ...(x !== undefined && { [a[0]]: valueAs(a[1], x) }),
      ...(y !== undefined && { [b[0]]: valueAs(b[1], y) }),
    }),
  };
}

const routeOf = (type: string): Pick<Row, 'provider' | 'provisionedBy'> | undefined => {
  try {
    const { provider, provisionedBy } = registry.getProviderFor({ resourceType: type } as never);
    return { provider, provisionedBy: provisionedBy ?? 'sdk' };
  } catch {
    return undefined;
  }
};

const ROWS: Row[] = [...PROPERTY_SCALAR_TYPES].flatMap(([type, text]) =>
  Object.entries(JSON.parse(text) as Bag).flatMap(([key, schema]): Row[] => {
    const shape = isTagListKey(key) ? undefined : shapeOf(schema);
    const route = shape && routeOf(type);
    return shape && route ? [{ type, key, ...shape, ...route }] : [];
  })
);

const FROM: Members = { a: 0, b: 0 };
const TO: Members = { a: 1, b: 0 };
interface Hand {
  before: Members;
  accepted?: Members;
  hasNoBaseline?: true;
  /** An object's members have fixed names. */
  isNamed?: true;
}
const HAND: Record<string, Hand> = {
  nothing: { before: FROM },
  'an edit': { before: { a: 0, b: 2 } },
  'an edit of the member the write sends': { before: { a: 2, b: 0 } },
  'an accepted edit': { before: { a: 0, b: 2 }, accepted: { a: 0, b: 2 } },
  'an accepted edit, then another': { before: { a: 0, b: 2 }, accepted: { a: 0, b: 3 } },
  'an edit, with no baseline': { before: { a: 0, b: 2 }, hasNoBaseline: true },
  'an addition': { before: { ...FROM, x: 2 }, isNamed: true },
  'an accepted addition': { before: { ...FROM, x: 2 }, accepted: { ...FROM, x: 2 }, isNamed: true },
  'an accepted addition, then an edit': {
    before: { ...FROM, x: 3 }, accepted: { ...FROM, x: 2 }, isNamed: true,
  },
  'a removal': { before: { a: 0 }, isNamed: true },
  'an accepted removal': { before: { a: 0 }, accepted: { a: 0 }, isNamed: true },
};
const WRITES: Record<string, (held: Members) => Members> = {
  'the changed member': (held) => ({ ...held, a: 1 }),
  'the whole property': () => ({ ...TO }),
};
const KINDS_OF_WRITE = ['deploy', 'deploy after an unfinished one', 'rollback'] as const;
type Kind = (typeof KINDS_OF_WRITE)[number];

const logger = { debug: vi.fn(), warn: vi.fn() } as never;
const recordOf = (row: Row, declared: Members, baseline?: Members): ResourceState => ({
  physicalId: 'p-1',
  resourceType: row.type,
  provisionedBy: row.provisionedBy,
  properties: { [row.key]: row.spell(declared) },
  attributes: {},
  dependencies: [],
  ...(baseline && { observedProperties: { [row.key]: row.spell(baseline) } }),
});

async function driftOf(row: Row, record: ResourceState, live: Members): Promise<{ isReported: boolean; refused: string[] }> {
  const aws = { [row.key]: row.spell(live) };
  const changes = await computeDriftChanges({
    resource: record,
    logicalId: 'R',
    provider: row.provider,
    comparisonBaseline: record.observedProperties!,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return {
    isReported: changes.some((c) => c.path.split(/[.[]/)[0] === row.key),
    refused: sentUnshownDriftKeys(record, { changes, awsProperties: aws } as never),
  };
}

async function write(kind: Kind, row: Row, baseline: Members | undefined, live: Members): Promise<ResourceState> {
  const read = { [row.key]: row.spell(live) };
  const target = recordOf(row, TO);
  if (kind === 'rollback') {
    const earlier = baseline && { [row.key]: row.spell(baseline) };
    const { baseline: observedProperties } = await baselineAfterRevert({
      logicalId: 'R',
      record: { ...target, ...(earlier && { observedProperties: earlier }) },
      earlier,
      proof: earlier,
      reverted: [{ [row.key]: row.spell(FROM) }],
      converged: new Set(),
      read,
      provider: row.provider,
      logger,
    });
    return { ...target, observedProperties };
  }
  const isAfterUnfinished = kind === 'deploy after an unfinished one';
  const prior = recordOf(row, FROM, isAfterUnfinished ? undefined : baseline);
  // The unfinished deploy changed the member `a` too.
  const journaled = isAfterUnfinished
    ? { record: recordOf(row, { ...FROM, a: 4 }, baseline), later: [prior.properties!], mayRepeat: [] }
    : undefined;
  await installExpectedBaseline(
    { logger, providerRegistry: { getProviderFor: () => row } as never },
    'R', target, structuredClone(read), { R: target }, prior, undefined, [], journaled
  );
  await markUnappliedSentKeys(logger, row, 'R', target, prior, read);
  return target;
}

async function check(row: Row, kind: Kind, hand: string, wrote: string): Promise<string[]> {
  const { before, accepted, hasNoBaseline } = HAND[hand]!;
  const live = WRITES[wrote]!(before);
  const baseline = hasNoBaseline ? undefined : (accepted ?? FROM);
  const now = await write(kind, row, baseline, live);
  const { isReported, refused } = await driftOf(row, now, live);
  const known = baseline ?? TO;
  // The service adds attributes or members of its own to these, so the revert keeps an added one.
  const keepsAdded =
    (elbv2AttributeKeys(row.type).includes(row.key) && known['x'] === undefined) || DERIVED_MEMBERS[row.type] === row.key;
  // Nothing recorded tells an edited rule from a declared one EC2 spells its own way.
  if (hasNoBaseline && row.type === 'AWS::EC2::SecurityGroup') return [];
  const isUnexpected =
    (live['b'] !== TO['b'] && live['b'] !== known['b']) || ('x' in live && live['x'] !== known['x'] && !keepsAdded);
  const at = `${row.type} ${row.key} (${row.shape}), ${kind}: by hand ${hand}, sends ${wrote}`;
  const problems: string[] = [];
  if (isReported !== isUnexpected) problems.push(`${at}: ${isReported ? 'reported' : 'hidden'}`);
  // Values the schema alone makes up can miss what a provider needs to tell that it sent them.
  if (refused.length > 0 && !(await marksUnchanged(row))) problems.push(`${at}: revert refused`);
  // A revert sends the whole baseline: it must hold what the write sent, and nothing found outside.
  const held = now.observedProperties?.[row.key];
  const holds = (name: string, value: number): boolean =>
    JSON.stringify(held).includes(JSON.stringify(row.spell({ [name]: value })).slice(1, -1));
  if (isUnexpected && live['b'] !== undefined && live['b'] !== known['b'] && live['b'] !== TO['b'] && holds('b', live['b'])) {
    problems.push(`${at}: the baseline took the edit`);
  }
  if (isUnexpected && !keepsAdded && live['x'] !== undefined && live['x'] !== known['x'] && holds('x', live['x'])) {
    problems.push(`${at}: the baseline took the addition`);
  }
  if (!JSON.stringify(held).includes(String(JSON.stringify(Object.values(row.spell({ a: 1 }) as Bag).at(-1))).replace(/^\{|\}$/g, ''))) {
    problems.push(`${at}: the baseline lost what the write sent: ${JSON.stringify(held)}`);
  }
  return problems;
}

const marks = new Map<Row, boolean>();
/** Whether the write marks the property as not shown with nothing changed by hand. */
async function marksUnchanged(row: Row): Promise<boolean> {
  if (!marks.has(row)) {
    const { sentUnshownKeys } = await write('deploy', row, FROM, TO);
    marks.set(row, sentUnshownKeys?.includes(row.key) === true);
  }
  return marks.get(row)!;
}

/** Whether drift compares such a member at all: some are write-only, or folded by the provider. */
async function compares(row: Row, hand: string): Promise<boolean> {
  const { before } = HAND[hand]!;
  const record = recordOf(row, FROM, FROM);
  // A made-up value a provider spells its own way differs from itself.
  const isStable = !(await driftOf(row, record, FROM)).isReported;
  return isStable && (await driftOf(row, record, before)).isReported;
}

it('covers every shape on both routes', async () => {
  const kinds = new Set(ROWS.map((row) => `${row.provisionedBy} ${row.shape}`));
  expect(kinds).toEqual(new Set(['sdk', 'cc-api'].flatMap((by) => ['map', 'object', 'list'].map((s) => `${by} ${s}`))));
  expect(ROWS.length).toBeGreaterThan(900);
  const marked = await Promise.all(ROWS.map(marksUnchanged));
  expect(marked.filter(Boolean).length).toBeLessThan(ROWS.length / 20);
});

const SAMPLES = [
  ...new Map(ROWS.map((row) => [[row.provisionedBy, row.shape, row.of].join(), row])).values(),
  ...ROWS.filter((row) =>
    [
      'AWS::ApiGateway::Stage Variables', 'AWS::ApiGatewayV2::Stage StageVariables',
      'AWS::ElasticLoadBalancingV2::TargetGroup TargetGroupAttributes',
      'AWS::EC2::SecurityGroup SecurityGroupIngress', 'AWS::EC2::SecurityGroup SecurityGroupEgress',
      'AWS::S3::Bucket MetricsConfigurations', 'AWS::S3::Bucket IntelligentTieringConfigurations',
    ].includes(`${row.type} ${row.key}`)
  ),
];

describe.each(KINDS_OF_WRITE)('a %s that changes one member', (kind) => {
  it.each(SAMPLES)('$type $key: every change by hand, against every write', async (row) => {
    const problems: string[] = [];
    for (const hand of Object.keys(HAND)) {
      if (HAND[hand]!.isNamed && row.shape === 'object') continue;
      for (const wrote of Object.keys(WRITES)) problems.push(...(await check(row, kind, hand, wrote)));
    }
    expect(problems).toEqual([]);
  });

  it('every property: every change by hand', async () => {
    const problems: string[] = [];
    let compared = 0;
    for (const row of ROWS) {
      if (!(await compares(row, 'an edit'))) continue;
      compared++;
      for (const hand of Object.keys(HAND)) {
        if (HAND[hand]!.isNamed && (row.shape === 'object' || !(await compares(row, 'an addition')))) continue;
        for (const wrote of Object.keys(WRITES)) problems.push(...(await check(row, kind, hand, wrote)));
      }
    }
    expect(problems).toEqual([]);
    expect(compared).toBeGreaterThan(700);
  }, 120_000);
});

it('a rollback takes the newer baseline of a member no reverted write sent', async () => {
  const problems: string[] = [];
  for (const row of SAMPLES) {
    const extra: Members = row.shape === 'object' ? {} : { x: 2 };
    const older = { [row.key]: row.spell({ a: 1, b: 0 }) };
    const newer = { [row.key]: row.spell({ a: 0, b: 2, ...extra }) };
    const merged = await withNewerUnsentMembers(
      older, () => newer,
      { resourceType: row.type, before: [{ [row.key]: row.spell(FROM) }], after: { [row.key]: row.spell(TO) } },
      () => false
    );
    const want = row.spell({ a: 1, b: 2, ...extra });
    if (JSON.stringify(merged[row.key]) !== JSON.stringify(want)) {
      problems.push(`${row.type} ${row.key}: ${JSON.stringify(merged[row.key])}`);
    }
  }
  expect(problems).toEqual([]);
});

/** One member through a whole story: '' is absent. */
interface Story {
  /** The template before an unfinished deploy, before this write, and of this write. */
  first: string;
  from: string;
  to: string;
  /** The earlier baseline: `first`, or a value accepted. */
  accepted: string;
  /** What someone set after that, if anything. */
  hand: string | undefined;
}
const STORY_SHAPES: Record<string, { type: string; key: string; spell: (members: [string, string][]) => unknown; isGrant?: true }> = {
  'a map': { type: 'AWS::ApiGateway::Stage', key: 'Variables', spell: (all) => Object.fromEntries(all) },
  'a named list': {
    type: 'AWS::S3::Bucket', key: 'MetricsConfigurations',
    spell: (all) => all.map(([Id, Prefix]) => ({ Id, Prefix })),
  },
  'security group rules': {
    type: 'AWS::EC2::SecurityGroup', key: 'SecurityGroupIngress', isGrant: true,
    spell: (all) =>
      all.map(([name, Description]) => {
        const port = name.charCodeAt(0);
        return { IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp: '10.0.0.0/8', Description };
      }),
  },
};
const VALUES = ['', 'red', 'blue', 'tan'];

it.each(Object.entries(STORY_SHAPES))('%s: random stories of three members agree with a model', async (_name, { type, key, spell, isGrant }) => {
  let seed = 9714;
  const pick = (n: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
  const route = routeOf(type)!;
  const problems: string[] = [];
  let checked = 0;
  for (let run = 0; run < 6000 && problems.length < 5; run++) {
    const kind = KINDS_OF_WRITE[pick(3)]!;
    const stories = Object.fromEntries(
      ['a', 'b', 'c'].map((name) => {
        const first = VALUES[pick(4)]!;
        const from = kind === 'deploy after an unfinished one' && pick(3) === 0 ? VALUES[pick(4)]! : first;
        const to = pick(3) === 0 ? VALUES[pick(4)]! : from;
        const accepted = pick(4) === 0 ? VALUES[pick(4)]! : first;
        return [name, { first, from, to, accepted, hand: pick(3) === 0 ? VALUES[pick(4)]! : undefined }];
      })
    ) as Record<string, Story>;
    const all = Object.entries(stories);
    const bagOf = (of: (story: Story) => string, isReversed = false): Bag => {
      const members = all.map(([name, story]) => [name, of(story)] as [string, string]).filter(([, value]) => value !== '');
      return { [key]: spell(isReversed ? members.reverse() : members) };
    };
    const text = (bag: Bag): string => JSON.stringify(bag[key]);
    const [first, from, to] = [bagOf((s) => s.first), bagOf((s) => s.from), bagOf((s) => s.to)];
    if (text(from) === text(to) || [first, from, to].some((bag) => ['[]', '{}'].includes(text(bag)))) continue;
    const isReversed = pick(2) === 0;
    // Each write sends its own changes alone.
    const live = (s: Story): string => (s.from !== s.to ? s.to : (s.hand ?? (s.first !== s.from ? s.from : s.accepted)));
    const isSent = (s: Story): boolean => s.from !== s.to || s.first !== s.from;
    const read = bagOf(live, isReversed);
    const earlier = bagOf((s) => s.accepted, isReversed);
    const recordOfBag = (properties: Bag, observedProperties?: Bag): ResourceState => ({
      physicalId: 'p-1', resourceType: type, provisionedBy: route.provisionedBy, properties: structuredClone(properties),
      attributes: {}, dependencies: [], ...(observedProperties && { observedProperties: structuredClone(observedProperties) }),
    });
    let baseline: Bag;
    if (kind === 'rollback') {
      ({ baseline } = await baselineAfterRevert({
        logicalId: 'R', record: recordOfBag(to, earlier), earlier, proof: earlier, reverted: [from],
        converged: new Set(), read, provider: route.provider, logger,
      }));
    } else {
      const isAfter = kind === 'deploy after an unfinished one';
      const target = recordOfBag(to);
      await installExpectedBaseline(
        { logger, providerRegistry: { getProviderFor: () => route } as never },
        'R', target, structuredClone(read), { R: target }, recordOfBag(from, isAfter ? undefined : earlier), undefined, [],
        isAfter ? { record: recordOfBag(first, earlier), later: [from], mayRepeat: [] } : undefined
      );
      baseline = target.observedProperties!;
    }
    checked++;
    const held = Object.values((baseline[key] ?? {}) as Bag).map((one) => JSON.stringify(one));
    const isAnyUnshown = all.some(
      ([, s]) => s.first === '' && s.from !== '' && s.from === s.to && live(s) === ''
    );
    for (const [name, story] of all) {
      const entryOf = (value: string): string | undefined =>
        value === '' ? undefined : JSON.stringify(Object.values(spell([[name, value]]) as Bag)[0]);
      const isMap = !Array.isArray(baseline[key]);
      const has = (value: string): boolean =>
        isMap ? ((baseline[key] as Bag)?.[name] ?? '') === value : held.includes(entryOf(value) ?? '');
      const found = VALUES.slice(1).filter(has).join() || '';
      const want = isSent(story) ? story.to : story.accepted;
      const shown = live(story);
      const allowed = [want];
      // Set back by hand to what the template says.
      if (shown === story.to) allowed.push(shown);
      // The baseline may lack a declared one because it was unread: the template says.
      if (!isMap && want === '' && story.to !== '' && !(isGrant && shown === '')) allowed.push(story.to);
      // A removal by an unfinished deploy may have failed; a value set by hand since looks the same.
      if (story.first !== '' && story.from === '' && story.to === '') allowed.push(shown);
      // One an unfinished deploy added and AWS does not show may be any AWS shows without a reason.
      if (!isMap && isAnyUnshown && (story.to === '' || shown === '')) allowed.push(shown);
      if (!allowed.includes(found)) {
        problems.push(`${kind} ${name}: '${found}', not '${want}' of ${JSON.stringify(stories)}`);
      }
    }
  }
  expect(problems).toEqual([]);
  expect(checked).toBeGreaterThan(2000);
}, 60_000);
