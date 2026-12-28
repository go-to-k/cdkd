/**
 * go-to-k/cdkd#9634: after a write that changes one tag, a change made outside cdkd to another tag is
 * still drift, and `--revert` is not refused. Over every type the registry capture says is taggable,
 * with the provider and tag property cdkd uses for it, on a deploy and on a rollback.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
import { withNewerUnsentTags } from '../../../src/deployment/unsent-tags.js';
import { NESTED_TAG_HOLDERS } from '../../../src/deployment/nested-tags.js';
import { JsonPatchGenerator } from '../../../src/provisioning/json-patch-generator.js';
import { baselineAfterRevert } from '../../../src/deployment/rollback-executor/replay-revert-unapplied.js';
import { listsOwnTags } from '../../../src/provisioning/cloud-control/service-tag-types.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import { PROPERTY_SHAPES } from '../../../src/provisioning/property-shape.generated.js';
import { DBPROXY_TAG_OPTIONS, noteFreshTags, planTagDiff } from '../../../src/provisioning/tag-list.js';
import {
  collectingTagSends, notePartsPlanned, OWN_TAGS, planningTagsOf, tagHolderAt, type TagSend,
} from '../../../src/provisioning/tag-sends.js';
import { loadProviderRegistries } from '../_provider-registries.js';

type Bag = Record<string, unknown>;
type Tags = Record<string, string>;
interface Schema {
  tagging?: { taggable?: boolean; tagUpdatable?: boolean; tagProperty?: string };
  properties?: Record<string, { type?: string }>;
}
const { types: SCHEMAS } = JSON.parse(
  readFileSync(join(process.cwd(), 'tests/fixtures/cfn-registry-tag-schemas.json'), 'utf8')
) as { types: Record<string, Schema> };

const registry = loadProviderRegistries().realAws;
const list = (tags: Tags): Bag[] => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
const map = (tags: Tags): Bag => ({ ...tags });

interface Row {
  type: string;
  key: string;
  spell: (tags: Tags) => unknown;
  /** Where the tags of one part of the resource are; its own are at `key`. */
  holder?: string;
  provider: ResourceProvider;
  provisionedBy: 'sdk' | 'cc-api';
}
const routeOf = (type: string): Pick<Row, 'provider' | 'provisionedBy'> => {
  const { provider, provisionedBy } = registry.getProviderFor({ resourceType: type } as never);
  return { provider, provisionedBy: provisionedBy ?? 'sdk' };
};
/** Every type with tags, and every registered type cdkd tags without the registry saying so. */
const ROWS: Row[] = Object.entries(SCHEMAS).flatMap(([type, { tagging, properties }]) => {
  const key = tagging?.tagProperty?.split('/').at(-1);
  if (key === undefined) return [];
  const shape = properties?.[key]?.type;
  const spells = shape === 'object' ? [map] : shape === 'array' ? [list] : [list, map];
  return spells.map((spell) => ({ type, key, spell, ...routeOf(type) }));
});
/** `tags` at a path such as `Rules[RuleId].Outcomes[Name]`, below its first key, beside another entry. */
function nested(path: string): Pick<Row, 'key' | 'spell' | 'holder'> {
  const [first, ...rest] = path.split('.').map((part) => part.replace(']', '').split('['));
  const at = (steps: typeof rest, by: string | undefined, tags: unknown): unknown => {
    const [step, ...others] = steps;
    const value = step === undefined ? { Tags: tags } : { [step[0]!]: at(others, step[1], tags) };
    return by === undefined
      ? value
      : [{ [by]: 'us-east-1', ...value }, { [by]: 'eu-west-1', Tags: list({ other: 'o' }) }];
  };
  return { key: first![0]!, holder: path, spell: (tags) => at(rest, first![1], list(tags)) };
}
const NESTED_ROWS: Row[] = [...NESTED_TAG_HOLDERS].flatMap(([type, paths]) =>
  paths.map((path) => ({ type, ...nested(path), ...routeOf(type) }))
);
/** The part a nested row's tags are of: the first entry of each list. */
const addressOf = ({ holder }: Row): string =>
  holder === undefined
    ? OWN_TAGS
    : tagHolderAt(...holder.split('.').map((part) => {
        const [name = '', by] = part.replace(']', '').split('[');
        return by === undefined ? name : ([name, 'us-east-1'] as const);
      }));
/** Applied when the resource is created only: no update changes one of these tags. */
const NOT_A_TAG_KEY = ['AWS::Cognito::UserPoolReplica'];

const TEMPLATE: Tags = { color: 'red', team: 'core' };
const NEXT: Record<string, Tags> = {
  'changes a tag': { color: 'blue', team: 'core' },
  'adds a tag': { color: 'red', team: 'core', more: 'm' },
  'removes a tag': { team: 'core' },
};
interface Hand {
  before: Tags;
  /** The baseline before the write, where the change was accepted. */
  accepted?: Tags;
  /** Its capture could not read the tags. */
  isUnread?: true;
}
const HAND: Record<string, Hand> = {
  'nothing': { before: TEMPLATE },
  'an edit': { before: { color: 'red', team: 'hand' } },
  'an accepted edit': { before: { color: 'red', team: 'hand' }, accepted: { color: 'red', team: 'hand' } },
  'an accepted edit, then another': { before: { color: 'red', team: 'hand' }, accepted: { color: 'red', team: 'ok' } },
  'a removal': { before: { color: 'red' } },
  'an accepted removal': { before: { color: 'red' }, accepted: { color: 'red' } },
  'an accepted removal, then an addition': { before: { color: 'red', team: 'hand' }, accepted: { color: 'red' } },
  'an addition': { before: { ...TEMPLATE, extra: 'x' } },
  'an accepted addition': { before: { ...TEMPLATE, extra: 'x' }, accepted: { ...TEMPLATE, extra: 'x' } },
  'an accepted addition, then an edit': {
    before: { ...TEMPLATE, extra: 'y' }, accepted: { ...TEMPLATE, extra: 'x' },
  },
  'a removal of an accepted addition': { before: TEMPLATE, accepted: { ...TEMPLATE, extra: 'x' } },
  'an edit and an addition, with the earlier tags unread': {
    before: { color: 'red', team: 'hand', extra: 'x' }, isUnread: true,
  },
  'a removal, with the earlier tags unread': { before: { color: 'red' }, isUnread: true },
  "a service's own tag": { before: { ...TEMPLATE, 'aws:owner': 's' } },
};
/** What AWS holds after a write that sends the difference, or replaces every tag. */
const WRITES: Record<string, (held: Tags, from: Tags, to: Tags) => Tags> = {
  'the changed tags': (held, from, to) => ({
    ...Object.fromEntries(Object.entries(held).filter(([key]) => !(key in from) || key in to)),
    ...Object.fromEntries(Object.entries(to).filter(([key, value]) => from[key] !== value)),
  }),
  'every tag': (held, _from, to) => ({
    ...Object.fromEntries(Object.entries(held).filter(([key]) => key.startsWith('aws:'))), ...to,
  }),
};

const recordOf = (row: Row, declared: Tags, baseline?: Tags | 'unread'): ResourceState => ({
  physicalId: 'p-1',
  resourceType: row.type,
  provisionedBy: row.provisionedBy,
  properties: { [row.key]: row.spell(declared) },
  attributes: {},
  dependencies: [],
  ...(baseline === 'unread'
    ? { observedProperties: { Other: 'o' }, unreadKeysAtCapture: [row.key] }
    : baseline && { observedProperties: { [row.key]: row.spell(baseline) } }),
});
const logger = { debug: vi.fn(), warn: vi.fn() } as never;

async function driftOf(row: Row, record: ResourceState, live: Tags): Promise<{ keys: string[]; refused: string[] }> {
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
    keys: [...new Set(changes.map((c) => c.path.split(/[.[]/)[0]!))],
    refused: sentUnshownDriftKeys(record, { changes, awsProperties: aws } as never),
  };
}

/** The tags in what a row spells: the first list of them, however deep. */
const mapOf = (value: unknown, row: Row): Tags => {
  if (row.holder === undefined) return tagsAsMap(value);
  const steps = row.holder.split('.').map((part) => part.split('[')[0]!);
  let bag = (Array.isArray(value) ? value[0] : value) as Bag;
  for (const step of steps.slice(1)) bag = ([bag[step]].flat() as Bag[])[0]!;
  return tagsAsMap(bag['Tags']);
};
const tagsAsMap = (value: unknown): Tags =>
  Array.isArray(value)
    ? Object.fromEntries((value as Bag[]).map((tag) => [tag['Key'], tag['Value']]))
    : { ...(value as Tags) };

const KINDS_OF_WRITE = ['deploy', 'deploy after an unfinished one', 'rollback'] as const;
type Kind = (typeof KINDS_OF_WRITE)[number];

/**
 * Each write starts from the same record; the rollback goes to `to` from a failed deploy of `from`. An
 * unfinished deploy changed another tag and saved no baseline: the earlier one is in its journal.
 */
async function write(
  kind: Kind, row: Row, from: Tags, to: Tags, baseline: Tags | 'unread', live: Tags, sends: TagSend[]
): Promise<ResourceState> {
  const read = { [row.key]: row.spell(live) };
  const target = recordOf(row, to);
  if (kind !== 'rollback') {
    const isAfterUnfinished = kind === 'deploy after an unfinished one';
    const prior = recordOf(row, from, isAfterUnfinished ? undefined : baseline);
    const journaled = isAfterUnfinished
      ? { record: recordOf(row, { ...from, color: 'orange' }, baseline), later: [prior.properties!], mayRepeat: [] }
      : undefined;
    const providerRegistry = { getProviderFor: () => row } as never;
    await installExpectedBaseline(
      { logger, providerRegistry }, 'R', target, structuredClone(read), { R: target }, prior, undefined, [], journaled, sends
    );
    await markUnappliedSentKeys(logger, row, 'R', target, prior, read, undefined, { sends });
    return target;
  }
  const earlier = baseline === 'unread' ? { Other: 'o' } : { [row.key]: row.spell(baseline) };
  const { baseline: observedProperties } = await baselineAfterRevert({
    logicalId: 'R',
    record: { ...target, observedProperties: earlier, ...(baseline === 'unread' && { unreadKeysAtCapture: [row.key] }) },
    earlier,
    proof: baseline === 'unread' ? undefined : { [row.key]: row.spell(baseline) },
    tagSends: sends,
    reverted: [{ [row.key]: row.spell(from) }],
    converged: new Set(),
    read,
    provider: row.provider,
    logger,
  });
  return { ...target, observedProperties };
}

async function check(
  row: Row, kind: Kind, change: string, hand: string, wrote: string
): Promise<string[]> {
  const [from, to] = [TEMPLATE, NEXT[change]!];
  const { before, accepted, isUnread } = HAND[hand]!;
  const live = WRITES[wrote]!(before, from, to);
  // Unread, only the template says what AWS should hold.
  const baseline: Tags = accepted ?? (isUnread ? { ...to } : TEMPLATE);
  const sends: TagSend[] = [];
  // Only an SDK provider that sends the difference says so (`tag-sends-class-9634.test.ts`).
  const isNoted = row.provisionedBy === 'sdk' && wrote === 'the changed tags';
  const isPart = row.provisionedBy === 'sdk' && row.holder !== undefined;
  collectingTagSends(sends, () => {
    if (isPart) notePartsPlanned();
    planningTagsOf([addressOf(row)], () => {
      if (isNoted) planTagDiff(list(from), list(to));
      // A part takes every tag only when AWS makes it anew.
      else if (isPart) noteFreshTags(list(to));
    });
  });
  const now = await write(kind, row, from, to, isUnread ? 'unread' : baseline, live, sends);
  const { keys, refused } = await driftOf(row, now, live);
  // Of the tags the write left alone, does AWS hold one neither the template nor the baseline has?
  const isUnexpected = (key: string): boolean =>
    !key.startsWith('aws:') &&
    from[key] === to[key] &&
    (!(key in to) || live[key] !== to[key]) &&
    live[key] !== baseline[key] &&
    // With no tag plan, one no template has can be gone because the write replaced every tag.
    (key in to || (key in live ? !isUnread : isNoted));
  const unexpected = [...new Set([live, TEMPLATE, baseline].flatMap((tags) => Object.keys(tags)))].filter(isUnexpected);
  const at = `${row.type} ${row.key}, ${kind}: ${change}, by hand ${hand}, sends ${wrote}`;
  const problems: string[] = [];
  if (keys.includes(row.key) !== unexpected.length > 0) {
    problems.push(`${at}: drift ${JSON.stringify(keys)}, unexpected ${JSON.stringify(unexpected)}`);
  }
  const held = mapOf(now.observedProperties![row.key], row);
  for (const key of unexpected) {
    if (held[key] !== baseline[key]) problems.push(`${at}: ${key} recorded as ${held[key]}`);
  }
  const isMarked = refused.length > 0 || (now.unsettledProperties ?? []).length > 0;
  // Unnoted, a write that sends every tag may be one AWS has yet to apply.
  const isUnnoted = kind !== 'rollback' && !isNoted;
  const lacksDeclared = Object.entries(to).some(([key, value]) => live[key] !== value);
  if (isMarked ? !isUnnoted : isUnnoted && lacksDeclared && keys.length > 0) {
    problems.push(`${at}: revert ${isMarked ? '' : 'not '}refused`);
  }
  return problems;
}

/** Types whose tags drift does not compare at all, so nothing can be hidden or reported there. */
async function comparesTags(row: Row): Promise<boolean> {
  if (row.provisionedBy === 'cc-api' && listsOwnTags(row.type)) return false;
  const { keys } = await driftOf(row, recordOf(row, TEMPLATE, TEMPLATE), { color: 'red', team: 'x' });
  return keys.includes(row.key);
}

it('covers the taggable types, and their tag properties are found by name', () => {
  expect(ROWS.length).toBeGreaterThan(1300);
  expect(new Set(ROWS.map((row) => row.provisionedBy))).toEqual(new Set(['sdk', 'cc-api']));
  expect(ROWS.filter((row) => !isTagListKey(row.key)).map((row) => row.type)).toEqual(NOT_A_TAG_KEY);
});

/** One type per route, property name and shape. */
const KINDS = [
  ...new Map(
    ROWS.filter((row) => !NOT_A_TAG_KEY.includes(row.type)).map((row) => [
      [row.provisionedBy, row.key, row.spell.name].join(), row,
    ])
  ).values(),
  ...NESTED_ROWS,
];
describe.each(KINDS_OF_WRITE)('a %s that changes one tag', (kind) => {
  it.each(KINDS)('$type $key $holder: every change by hand, against every write', async (row) => {
    const problems: string[] = [];
    for (const change of Object.keys(NEXT)) {
      for (const hand of Object.keys(HAND)) {
        for (const wrote of Object.keys(WRITES)) problems.push(...(await check(row, kind, change, hand, wrote)));
      }
    }
    expect(problems).toEqual([]);
  });

  it('every taggable type: an edit is reported, an accepted one is not', async () => {
    const problems: string[] = [];
    let compared = 0;
    for (const row of ROWS) {
      if (NOT_A_TAG_KEY.includes(row.type) || !(await comparesTags(row))) continue;
      compared++;
      for (const hand of ['an edit', 'an accepted edit', "a service's own tag"]) {
        problems.push(...(await check(row, kind, 'changes a tag', hand, 'the changed tags')));
      }
    }
    expect(problems).toEqual([]);
    expect(compared).toBeGreaterThan(1200);
  }, 120_000);
});

it('a tag the unfinished deploy changed is compared with the template', async () => {
  const row = KINDS.find((kind) => kind.key === 'Tags' && kind.spell === list)!;
  const target = recordOf(row, NEXT['changes a tag']!);
  const read = { Tags: list({ color: 'blue', team: 'hand' }) };
  await installExpectedBaseline(
    { logger, providerRegistry: { getProviderFor: () => row } as never }, 'R', target, read, { R: target },
    recordOf(row, TEMPLATE), undefined, [],
    { record: recordOf(row, { ...TEMPLATE, team: 'old' }, { ...TEMPLATE, team: 'hand' }), later: [], mayRepeat: [] }
  );
  expect(tagsAsMap(target.observedProperties!['Tags'])).toEqual({ color: 'blue', team: 'core' });
});

/** Every nested property the schemas name like tags, `[]` left out of its path. */
function nestedTagPaths(): Map<string, string[]> {
  const out = new Map<string, Set<string>>();
  const add = (type: string, path: string): void => {
    if (/\..*Tag(s|List)$/.test(path)) out.set(type, (out.get(type) ?? new Set()).add(path));
  };
  const walk = (type: string, node: unknown, path: string): void => {
    if (typeof node !== 'object' || node === null) return;
    for (const [name, value] of Object.entries(node)) {
      const at = name === '[]' ? path : path === '' ? name : `${path}.${name}`;
      add(type, at);
      walk(type, value, at);
    }
  };
  for (const [type, tree] of PROPERTY_SCALAR_TYPES) walk(type, JSON.parse(tree), '');
  for (const [type, paths] of PROPERTY_SHAPES) {
    for (const path of Object.keys(JSON.parse(paths) as Bag)) add(type, path.replaceAll('[]', ''));
  }
  return new Map([...out].map(([type, paths]) => [type, [...paths].sort()]));
}
const WHOLE = 'the update sends the block that holds it whole';
const SETTING = 'no tags: a setting or a filter';
/** Per SDK type, why a nested path is not in `NESTED_TAG_HOLDERS`. */
const NOT_A_DIFFERENCE: Record<string, Record<string, string>> = {
  'AWS::ApiGateway::Deployment': { 'StageDescription.Tags': 'the SDK provider does not handle StageDescription' },
  'AWS::BedrockAgentCore::Runtime': { 'AuthorizerConfiguration.': WHOLE },
  'AWS::Budgets::Budget': { 'Budget.FilterExpression.Tags': SETTING },
  'AWS::DLM::LifecyclePolicy': { 'Exclusions.': SETTING, 'PolicyDetails.': WHOLE },
  'AWS::DynamoDB::GlobalTable': { 'Replicas.ReplicaStreamSpecification.Tags': 'the read does not show it, so drift has nothing to lose' },
  'AWS::EC2::Instance': { 'MetadataOptions.InstanceMetadataTags': SETTING },
  'AWS::ECS::Service': { 'VolumeConfigurations.': WHOLE },
  'AWS::Events::Rule': { 'Targets.EcsParameters.': WHOLE },
  'AWS::Pipes::Pipe': { 'TargetParameters.EcsTaskParameters.': WHOLE },
  'AWS::Scheduler::Schedule': { 'Target.EcsParameters.': WHOLE },
};

describe('nested tags', () => {
  const paths = nestedTagPaths();
  const isSdk = (type: string): boolean => routeOf(type).provisionedBy === 'sdk';

  it('an SDK provider sends each whole, or its place is known', () => {
    const unknown = [...paths].filter(([type]) => isSdk(type)).flatMap(([type, at]) => {
      const known = (NESTED_TAG_HOLDERS.get(type) ?? []).map((path) => `${path.replace(/\[\w+\]/g, '')}.Tags`);
      const reasons = Object.keys(NOT_A_DIFFERENCE[type] ?? {});
      return at
        .filter((path) => !known.includes(path) && !reasons.some((start) => path.startsWith(start)))
        .map((path) => `${type} ${path}`);
    });
    expect(unknown).toEqual([]);
    expect([...paths.keys()].filter((type) => !isSdk(type)).length).toBeGreaterThan(35);
  });

  it('names only places the schemas have', () => {
    for (const [type, holders] of NESTED_TAG_HOLDERS) {
      for (const path of holders) expect(paths.get(type)).toContain(`${path.replace(/\[\w+\]/g, '')}.Tags`);
    }
    for (const [type, reasons] of Object.entries(NOT_A_DIFFERENCE)) {
      for (const start of Object.keys(reasons)) expect(paths.get(type)!.some((path) => path.startsWith(start))).toBe(true);
    }
  });

  it('a Cloud Control patch holds the whole property around them', () => {
    const [from, to] = ['red', 'blue'].map((color) => ({ Replicas: [{ Location: 'l', Tags: list({ color, team: 'core' }) }] }));
    expect(new JsonPatchGenerator().generatePatch(from!, to!)).toEqual([
      expect.objectContaining({ path: '/Replicas', value: to!.Replicas }),
    ]);
  });
});

describe('each part is judged by its own plan', () => {
  const type = 'AWS::DynamoDB::GlobalTable';
  const replicas = (here: Tags, there: Tags): Bag[] => [
    { Region: 'us-east-1', Tags: list(here) }, { Region: 'eu-west-1', Tags: list(there) },
  ];
  const row: Row = { type, key: 'Replicas', spell: (tags) => tags, ...routeOf(type) };
  const [red, blue] = [{ color: 'red', team: 'core' }, { color: 'blue', team: 'core' }];
  const bagsOf = (value: unknown): Tags[] => (value as Bag[]).map((entry) => tagsAsMap(entry['Tags']));

  async function run(
    kind: 'deploy' | 'rollback', [from, to]: [Bag[], Bag[]], accepted: Bag[], live: Bag[], planned: [string, Tags, Tags]
  ): Promise<{ baseline: Tags[]; keys: string[]; refused: string[] }> {
    const spelled = (value: Bag[]): ResourceState => ({ ...recordOf(row, {}), properties: { Replicas: value } });
    const [prior, target] = [{ ...spelled(from), observedProperties: { Replicas: accepted } }, spelled(to)];
    const [region, was, now] = planned;
    const sends: TagSend[] = [];
    collectingTagSends(sends, () => {
      notePartsPlanned();
      planningTagsOf([tagHolderAt(['Replicas', region])], () => planTagDiff(list(was), list(now)));
    });
    const read = { Replicas: live };
    if (kind === 'deploy') {
      const deps = { logger, providerRegistry: { getProviderFor: () => row } as never };
      await installExpectedBaseline(deps, 'R', target, structuredClone(read), { R: target }, prior, undefined, [], undefined, sends);
      await markUnappliedSentKeys(logger, row, 'R', target, prior, read, undefined, { sends });
    } else {
      const { baseline } = await baselineAfterRevert({
        logicalId: 'R', record: { ...target, observedProperties: prior.observedProperties! }, earlier: prior.observedProperties,
        proof: undefined, tagSends: sends, reverted: [prior.properties!], converged: new Set(), read, provider: row.provider, logger,
      });
      target.observedProperties = baseline;
    }
    const drift = await computeDriftChanges({
      resource: target, logicalId: 'R', provider: row.provider, comparisonBaseline: target.observedProperties!, aws: read,
      resolvePrincipalUniqueId: async () => undefined,
    });
    return {
      baseline: bagsOf(target.observedProperties!['Replicas']),
      keys: [...new Set(drift.map(({ path }) => path.split(/[.[]/)[0]!))],
      refused: sentUnshownDriftKeys(target, { changes: drift, awsProperties: read } as never),
    };
  }

  it.each(['deploy', 'rollback'] as const)('a %s that leaves a replica alone removed nothing from it', async (kind) => {
    const extra = { ...red, extra: 'x' };
    const { baseline, keys, refused } = await run(
      kind, [replicas(red, red), replicas(blue, red)], replicas(red, extra), replicas(blue, red), ['us-east-1', red, blue]
    );
    expect({ baseline, keys, refused }).toEqual({ baseline: [blue, extra], keys: ['Replicas'], refused: [] });
  });

  it.each(['deploy', 'rollback'] as const)('a tag a %s sends to one replica is not one it sent to the other', async (kind) => {
    const [next, hand] = [{ color: 'red', team: 'next' }, { color: 'red', team: 'hand' }];
    const { baseline, keys, refused } = await run(
      kind, [replicas(red, red), replicas(red, next)], replicas(red, red), replicas(hand, next), ['eu-west-1', red, next]
    );
    expect({ baseline, keys, refused }).toEqual({ baseline: [red, next], keys: ['Replicas'], refused: [] });
  });
});

describe('stream tags, read only while the template declares them', () => {
  const type = 'AWS::DynamoDB::Table';
  const row: Row = { type, key: 'StreamSpecification', spell: (tags) => tags, ...routeOf(type) };
  const block = (tags: Tags | undefined, view = 'KEYS_ONLY'): Bag => ({
    StreamViewType: view, ...(tags && { Tags: list(tags) }),
  });
  const [own, withOrg] = [{ team: 'core' }, { team: 'core', org: 'o' }];
  const stream = tagHolderAt('StreamSpecification');
  const plan = (from: Tags, to: Tags) => () => planTagDiff(list(from), list(to));

  it.each<[string, Bag, Bag, Bag, Bag, Bag, () => unknown]>([
    // name, from, to, earlier baseline, live, expected, plan
    ['the first ones, beside an outside tag nobody could see', block(undefined), block(own), block(undefined), block(withOrg), block(withOrg), plan({}, own)],
    ['the first ones, where one sent reads back changed', block(undefined), block(own), block(undefined), block({ team: 'core' }), block(own), plan({}, own)],
    ['another one, where the removal of the last was accepted, beside a later outside tag', block(own), block({ ...own, more: 'm' }), block(undefined), block({ ...withOrg, more: 'm' }), block({ ...own, more: 'm' }), plan(own, { ...own, more: 'm' })],
    ['the last ones, beside an accepted outside tag', block(own), block(undefined), block(withOrg), block(undefined), block(undefined), plan(own, {})],
    ['a stream made anew, without the accepted outside tag', block(own), block(own, 'NEW_IMAGE'), block(withOrg), block(own, 'NEW_IMAGE'), block(own, 'NEW_IMAGE'), () => noteFreshTags(list(own))],
    ['the same stream, whose accepted tag was removed by hand', block({ team: 'old' }), block(own), block({ team: 'old', org: 'o' }), block(own), block(withOrg), plan({ team: 'old' }, own)],
  ])('%s', async (_name, from, to, earlier, live, expected, planned) => {
    const sends: TagSend[] = [];
    collectingTagSends(sends, () => {
      notePartsPlanned();
      // The table's own tags have the same names.
      planTagDiff(list(own), list(own));
      planningTagsOf([stream], planned);
    });
    const record = (value: Bag): ResourceState => ({ ...recordOf(row, {}), properties: { StreamSpecification: value } });
    const prior = { ...record(from), observedProperties: { StreamSpecification: earlier } };
    const target = record(to);
    const read = { StreamSpecification: live };
    await installExpectedBaseline(
      { logger, providerRegistry: { getProviderFor: () => row } as never }, 'R', target, structuredClone(read), { R: target }, prior, undefined, [], undefined, sends
    );
    expect(target.observedProperties).toEqual({ StreamSpecification: expected });
    const { baseline } = await baselineAfterRevert({
      logicalId: 'R', record: { ...record(to), observedProperties: prior.observedProperties }, earlier: prior.observedProperties,
      // The record a rollback restores has a baseline of its own.
      proof: { StreamSpecification: expected }, tagSends: sends, reverted: [prior.properties!], converged: new Set(), read, provider: row.provider, logger,
    });
    expect(baseline).toEqual({ StreamSpecification: expected });
  });

  it.each<[string, Bag, Bag, Bag]>([
    ['only the older', block(withOrg), block(undefined), block(withOrg)],
    ['only the newer', block(undefined), block(withOrg), block(undefined)],
    ['both', block(withOrg), block({ team: 'core', org: 'new' }), block({ team: 'core', org: 'new' })],
  ])('of two baselines, where %s shows them', (_name, older, newer, expected) => {
    const [from, to] = [{ StreamSpecification: block({ color: 'red' }) }, { StreamSpecification: block({ color: 'blue' }) }];
    expect(
      withNewerUnsentTags({ StreamSpecification: older }, { StreamSpecification: newer }, {
        resourceType: type, key: 'StreamSpecification', before: [from], after: to,
      })
    ).toEqual({ StreamSpecification: expected });
  });
});

describe('what the earlier baseline can say', () => {
  const row = KINDS.find((kind) => kind.key === 'Tags' && kind.spell === list && kind.provisionedBy === 'sdk')!;
  const [from, to] = [{ color: 'red', team: 'core' }, { color: 'blue', team: 'core' }];
  const deployed = async (prior: ResourceState, live: Tags): Promise<Tags> => {
    const target = recordOf(row, to);
    const deps = { logger, providerRegistry: { getProviderFor: () => row } as never };
    await installExpectedBaseline(deps, 'R', target, { Tags: list(live) }, { R: target }, prior);
    return tagsAsMap(target.observedProperties!['Tags']);
  };
  const accepted = { color: 'red', team: 'ok' };
  const hand = { color: 'blue', team: 'hand', extra: 'x' };

  it.each<[string, Partial<ResourceState>, Tags]>([
    ['the accepted value', {}, { color: 'blue', team: 'ok' }],
    ['nothing where an earlier update left the tags unsettled', { unsettledProperties: ['Tags'] }, { color: 'blue', team: 'core', extra: 'x' }],
    ['nothing where another route read it', { provisionedBy: 'cc-api' }, { color: 'blue', team: 'core', extra: 'x' }],
  ])('%s', async (_name, change, expected) => {
    expect(await deployed({ ...recordOf(row, from, accepted), ...change }, hand)).toEqual(expected);
  });

  it('nothing where an older cdkd recorded a refused Glue tag read as no tags', async () => {
    const glue = { ...row, ...routeOf('AWS::Glue::Job'), type: 'AWS::Glue::Job' };
    const target = recordOf(glue, to);
    const deps = { logger, providerRegistry: { getProviderFor: () => glue } as never };
    await installExpectedBaseline(
      deps, 'R', target, { Tags: list({ color: 'blue', team: 'hand' }) }, { R: target }, recordOf(glue, from, {})
    );
    expect(tagsAsMap(target.observedProperties!['Tags'])).toEqual({ color: 'blue', team: 'core' });
  });

  it.each<[string, Bag, Tags]>([
    ['the accepted value', {}, { color: 'blue', team: 'ok' }],
    ['nothing through another route', { otherRoute: true }, { color: 'blue', team: 'core', extra: 'x' }],
    ['nothing while AWS still changes the tags', { converged: new Set(['Tags']) }, { color: 'blue', team: 'core', extra: 'x' }],
  ])('on a rollback, %s', async (_name, change, expected) => {
    const { baseline } = await baselineAfterRevert({
      logicalId: 'R', record: recordOf(row, to), earlier: { Tags: list(accepted) }, proof: undefined,
      reverted: [{ Tags: list(from) }], converged: new Set(), read: { Tags: list(hand) },
      provider: row.provider, logger, ...change,
    });
    expect(tagsAsMap(baseline['Tags'])).toEqual(expected);
  });

  it('a tag whose value only changes its type was not sent', async () => {
    const prior = recordOf(row, from, { color: 'red', team: '1' });
    prior.properties = { Tags: [{ Key: 'color', Value: 'red' }, { Key: 'team', Value: 1 }] };
    const target = recordOf(row, { color: 'blue', team: '1' });
    const deps = { logger, providerRegistry: { getProviderFor: () => row } as never };
    await installExpectedBaseline(
      deps, 'R', target, { Tags: list({ color: 'blue', team: 'hand' }) }, { R: target }, prior
    );
    expect(tagsAsMap(target.observedProperties!['Tags'])).toEqual({ color: 'blue', team: '1' });
  });

  it('a tag without a value, which AWS answers as an empty one, was applied', async () => {
    const prior = recordOf(row, from, from);
    const target = recordOf(row, to);
    target.properties = { Tags: [{ Key: 'color' }, { Key: 'team', Value: 'core' }] };
    target.observedProperties = { Tags: list({ color: '', team: 'core' }) };
    const read = { Tags: list({ color: '', team: 'hand' }) };
    const sends: TagSend[] = [];
    collectingTagSends(sends, () =>
      planTagDiff(prior.properties!['Tags'], target.properties!['Tags'], DBPROXY_TAG_OPTIONS)
    );
    await markUnappliedSentKeys(logger, row, 'R', target, prior, read, undefined, { sends });
    expect((await driftOf(row, target, { color: '', team: 'hand' })).refused).toEqual([]);
    expect(target.unsettledProperties).toBeUndefined();
  });

  it('a number AWS answers as text was applied, so a revert of another tag is not refused', async () => {
    const prior = recordOf(row, from, from);
    const target = recordOf(row, to);
    target.properties = { Tags: [{ Key: 'color', Value: 1 }, { Key: 'team', Value: 'core' }] };
    const read = { Tags: list({ color: '1', team: 'hand' }) };
    target.observedProperties = { Tags: list({ color: '1', team: 'core' }) };
    const sends: TagSend[] = [];
    collectingTagSends(sends, () => planTagDiff(prior.properties!['Tags'], target.properties!['Tags']));
    await markUnappliedSentKeys(logger, row, 'R', target, prior, read, undefined, { sends });
    expect((await driftOf(row, target, { color: '1', team: 'hand' })).refused).toEqual([]);
    expect(target.unsettledProperties).toBeUndefined();
  });

  it.each([
    ['declared', { AmazonECSManaged: 'mine' }, 'mine'],
    ['not declared', {}, 'hand'],
  ])('AmazonECSManaged, %s', async (_name, extra, expected) => {
    const prior = recordOf(row, { ...from, ...extra }, { ...from, ...extra });
    const target = recordOf(row, { ...to, ...extra });
    const deps = { logger, providerRegistry: { getProviderFor: () => row } as never };
    await installExpectedBaseline(
      deps, 'R', target, { Tags: list({ ...to, AmazonECSManaged: 'hand' }) }, { R: target }, prior
    );
    expect(tagsAsMap(target.observedProperties!['Tags'])['AmazonECSManaged']).toBe(expected);
  });
});
