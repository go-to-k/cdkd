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
import { baselineAfterRevert } from '../../../src/deployment/rollback-executor/replay-revert-unapplied.js';
import { listsOwnTags } from '../../../src/provisioning/cloud-control/service-tag-types.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { planTagDiff } from '../../../src/provisioning/tag-list.js';
import { collectingTagSends, type TagSend } from '../../../src/provisioning/tag-sends.js';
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

const recordOf = (row: Row, declared: Tags, baseline?: Tags): ResourceState => ({
  physicalId: 'p-1',
  resourceType: row.type,
  provisionedBy: row.provisionedBy,
  properties: { [row.key]: row.spell(declared) },
  attributes: {},
  dependencies: [],
  ...(baseline && { observedProperties: { [row.key]: row.spell(baseline) } }),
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

const mapOf = (value: unknown): Tags =>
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
  kind: Kind, row: Row, from: Tags, to: Tags, baseline: Tags, live: Tags, sends: TagSend[]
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
      { logger, providerRegistry }, 'R', target, structuredClone(read), { R: target }, prior, undefined, [], journaled
    );
    await markUnappliedSentKeys(logger, row, 'R', target, prior, read, undefined, { sends });
    return target;
  }
  const { baseline: observedProperties } = await baselineAfterRevert({
    logicalId: 'R',
    record: target,
    earlier: { [row.key]: row.spell(baseline) },
    proof: { [row.key]: row.spell(baseline) },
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
  const { before, accepted } = HAND[hand]!;
  const live = WRITES[wrote]!(before, from, to);
  const baseline = accepted ?? TEMPLATE;
  const sends: TagSend[] = [];
  // Only an SDK provider that sends the difference says so (`tag-sends-class-9634.test.ts`).
  const isNoted = row.provisionedBy === 'sdk' && wrote === 'the changed tags';
  if (isNoted) collectingTagSends(sends, () => planTagDiff(list(from), list(to)));
  const now = await write(kind, row, from, to, baseline, live, sends);
  const { keys, refused } = await driftOf(row, now, live);
  // Of the tags the write left alone, does AWS hold one neither the template nor the baseline has?
  const isUnexpected = (key: string): boolean =>
    !key.startsWith('aws:') &&
    from[key] === to[key] &&
    live[key] !== to[key] &&
    live[key] !== baseline[key] &&
    // One no template has can be gone because the write replaced every tag.
    (key in to || key in live);
  const unexpected = [...new Set([...Object.keys(live), ...Object.keys(TEMPLATE)])].filter(isUnexpected);
  const at = `${row.type} ${row.key}, ${kind}: ${change}, by hand ${hand}, sends ${wrote}`;
  const problems: string[] = [];
  if (keys.includes(row.key) !== unexpected.length > 0) {
    problems.push(`${at}: drift ${JSON.stringify(keys)}, unexpected ${JSON.stringify(unexpected)}`);
  }
  const held = mapOf(now.observedProperties![row.key]);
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
];
describe.each(KINDS_OF_WRITE)('a %s that changes one tag', (kind) => {
  it.each(KINDS)('$type $key: every change by hand, against every write', async (row) => {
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
  expect(mapOf(target.observedProperties!['Tags'])).toEqual({ color: 'blue', team: 'core' });
});
