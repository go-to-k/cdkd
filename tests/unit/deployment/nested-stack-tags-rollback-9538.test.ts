/**
 * go-to-k/cdkd#9538: a rollback that reverts a nested stack puts back the stack tags its record
 * holds for its own nested stacks, so the next deploy re-tags a grandchild the rollback re-tagged.
 * The property twin of TaggedAfterSuccess (CdkdNestedTagsRevert.tla:88).
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
const registry = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => registry.current),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

import { resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';
import {
  nestedPendingSnapshot,
  restoreNestedStackTags,
} from '../../../src/deployment/nested-pending-snapshot.js';
import { cdkdRollback, deployRun } from './_world-rollback-driver.js';

beforeEach(() => {
  resetDoubles();
});

const topic = (extra: Bag = {}): Bag => ({
  Type: 'AWS::SNS::Topic',
  Properties: { DisplayName: 'fixed' },
  ...extra,
});

/** R -> C -> ... with T in the deepest of `depth` nested stacks. */
function build(w: World, depth: number): { template: Bag; stacks: string[] } {
  const rows = ['C', 'D', 'E'].slice(0, depth);
  let template: Bag = { Resources: { T: topic() } };
  for (let i = rows.length - 1; i >= 0; i--) {
    template = { Resources: { [rows[i]!]: w.nested(template) } };
  }
  return { template, stacks: rows.map((_, i) => ['R', ...rows.slice(0, i + 1)].join('~')) };
}

const failing = (template: Bag): Bag => ({
  Resources: { ...(template['Resources'] as Bag), Boom: topic({ DependsOn: 'C' }) },
});
const liveTags = (w: World): string => JSON.stringify(w.live.get('T')?.['Tags']);
const sentIds = (w: World): string[] => w.sent.map(({ op, id }) => `${op} ${id}`);

/** Deploys with team=a, fails a deploy with team=b after C ran, and rolls it back. */
async function rolledBack(
  depth: number,
  automatic: boolean,
  beforeRollback: (w: World) => void = () => undefined
): Promise<{ w: World; template: Bag; stacks: string[] }> {
  const w = new World();
  const { template, stacks } = build(w, depth);
  expect(await deployRun(w, template, { team: 'a' })).toBeUndefined();
  const tagged = liveTags(w);
  expect(tagged).toContain('"a"');
  w.failing.add('Boom');
  const error = await deployRun(w, failing(template), { team: 'b' }, { noRollback: !automatic });
  expect(String(error)).toContain('Boom');
  if (!automatic) {
    expect(liveTags(w)).toContain('"b"');
    beforeRollback(w);
    await cdkdRollback(w, registry);
  }
  expect(liveTags(w)).toBe(tagged);
  return { w, template, stacks };
}

describe('a rolled-back deploy that changed the stack tags (#9538)', () => {
  describe.each([
    ['grandchild', 2],
    ['great-grandchild', 3],
  ])('as a %s', (_label, depth) => {
    it.each([
      ['the automatic rollback', true],
      ['cdkd rollback', false],
    ])('is re-tagged by the next deploy after %s', async (_driver, automatic) => {
      const { w, template } = await rolledBack(depth, automatic);
      expect(await deployRun(w, template, { team: 'b' })).toBeUndefined();
      expect(sentIds(w)).toEqual(['update T']);
      expect(liveTags(w)).toContain('"b"');
      expect(liveTags(w)).not.toContain('"a"');
      expect(await deployRun(w, template, { team: 'b' })).toBeUndefined();
      expect(w.sent).toEqual([]);
    });
  });

  it('puts back the tags each reverted nested stack recorded before the deploy', async () => {
    const w = new World();
    const { template, stacks } = build(w, 3);
    await deployRun(w, template, { team: 'a' });
    const before = stacks.map((name) => w.states.get(name)!.nestedStackTags);
    expect(before.map((tags) => JSON.stringify(tags ?? {}))).toEqual([
      '{"D":{"team":"a"}}',
      '{"E":{"team":"a"}}',
      '{}',
    ]);
    w.failing.add('Boom');
    expect(String(await deployRun(w, failing(template), { team: 'b' }))).toContain('Boom');
    expect(stacks.map((name) => w.states.get(name)!.nestedStackTags)).toEqual(before);
  });

  it('drops the tags of a nested stack whose journal predates the snapshot, so the next deploy re-tags', async () => {
    const { w, template, stacks } = await rolledBack(2, false, (world) => {
      const segments = [...world.journals.values()].flatMap((journal) => journal.segments);
      expect(segments.some((s) => s.previousNestedStackTags !== undefined)).toBe(true);
      for (const segment of segments) delete segment.previousNestedStackTags;
    });
    expect(w.states.get(stacks[0]!)!.nestedStackTags).toBeUndefined();
    expect(await deployRun(w, template, { team: 'b' })).toBeUndefined();
    expect(sentIds(w)).toEqual(['update T']);
    expect(liveTags(w)).toContain('"b"');
  });

  it('keeps the record of a nested stack whose own deploy failed: it never recorded new tags', async () => {
    const w = new World();
    const { template, stacks } = build(w, 2);
    await deployRun(w, template, { team: 'a' });
    const before = w.states.get(stacks[0]!)!.nestedStackTags;
    w.failing.add('T');
    expect(await deployRun(w, template, { team: 'b' })).toBeInstanceOf(Error);
    expect(w.states.get(stacks[0]!)!.nestedStackTags).toEqual(before);
    expect(await deployRun(w, template, { team: 'b' })).toBeUndefined();
    expect(sentIds(w)).toEqual(['update T']);
  });
});

describe('nestedPendingSnapshot / restoreNestedStackTags (#9538)', () => {
  const failed = { D: { team: 'b' } };
  const after = (
    snapshot: Parameters<typeof restoreNestedStackTags>[1],
    clean: boolean
  ): unknown => {
    const state: { nestedStackTags?: Record<string, Record<string, string>> } = {
      nestedStackTags: structuredClone(failed),
    };
    restoreNestedStackTags(state, snapshot, clean);
    return 'nestedStackTags' in state ? state.nestedStackTags : 'absent';
  };

  it.each<[string, Parameters<typeof restoreNestedStackTags>[1], boolean, unknown]>([
    ['no snapshot: the child never succeeded in this run', undefined, true, failed],
    ['no snapshot, unclean', undefined, false, failed],
    ['a snapshot of tags, clean revert', { previousNestedStackTags: { D: { team: 'a' } } }, true, { D: { team: 'a' } }],
    ['a snapshot of tags, unclean revert', { previousNestedStackTags: { D: { team: 'a' } } }, false, 'absent'],
    ['a snapshot of none', { previousNestedStackTags: {} }, true, 'absent'],
    ['an older snapshot without the field', {}, true, 'absent'],
  ])('%s', (_label, snapshot, clean, expected) => {
    expect(after(snapshot, clean)).toEqual(expected);
  });

  it('snapshots the tags, none as {}, and leaves a malformed field out', () => {
    const snap = (nestedStackTags: unknown) =>
      nestedPendingSnapshot({ outputs: {}, nestedStackTags: nestedStackTags as never }, () => false)
        .previousNestedStackTags;
    expect(snap({ D: { team: 'a' } })).toEqual({ D: { team: 'a' } });
    expect(snap(undefined)).toEqual({});
    expect(snap('x')).toBeUndefined();
    expect(snap({ D: { team: 1 } })).toBeUndefined();
  });
});
