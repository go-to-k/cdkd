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

import { logged, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';
import {
  nestedPendingSnapshot,
  nestedStackTagsMoved,
  restoreConditionVerdicts,
  restoreNestedStackTags,
  UNKNOWN_NESTED_STACK_TAGS,
} from '../../../src/deployment/nested-pending-snapshot.js';
import { setAsideSupersededSegments } from '../../../src/cli/commands/rollback/superseded-segments.js';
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

  const UNKNOWN = { D: UNKNOWN_NESTED_STACK_TAGS };

  it.each([
    ['the same tags', { team: 'b' }],
    ['no tags at all', {}],
  ])(
    'marks the rows of a nested stack whose journal predates the snapshot, so the next deploy with %s re-tags',
    async (_label, next) => {
      const { w, template, stacks } = await rolledBack(2, false, (world) => {
        const segments = [...world.journals.values()].flatMap((journal) => journal.segments);
        expect(segments.some((s) => s.previousNestedStackTags !== undefined)).toBe(true);
        for (const segment of segments) delete segment.previousNestedStackTags;
      });
      expect(w.states.get(stacks[0]!)!.nestedStackTags).toEqual(UNKNOWN);
      expect(await deployRun(w, template, next)).toBeUndefined();
      expect(sentIds(w)).toEqual(['update T']);
      expect(String(liveTags(w))).not.toContain('"a"');
      expect(w.states.get(stacks[0]!)!.nestedStackTags).toEqual(
        Object.keys(next).length > 0 ? { D: next } : undefined
      );
    }
  );

  it('marks the rows of a nested stack whose revert failed below it', async () => {
    const w = new World();
    const { template, stacks } = build(w, 2);
    await deployRun(w, template, { team: 'a' });
    w.failing.add('Boom');
    await deployRun(w, failing(template), { team: 'b' }, { noRollback: true });
    w.failing.add('T');
    await expect(cdkdRollback(w, registry)).rejects.toThrow();
    expect(liveTags(w)).toContain('"b"');
    expect(w.states.get(stacks[0]!)!.nestedStackTags).toEqual(UNKNOWN);
  });

  it('marks the rows of a nested stack whose revert skipped an operation below it', async () => {
    const w = new World();
    const { template, stacks } = build(w, 2);
    await deployRun(w, template, { team: 'a' });
    w.failing.add('Boom');
    await deployRun(w, failing(template), { team: 'b' }, { noRollback: true });
    const segment = w.journals.get(stacks[1]!)!.segments.at(-1)!;
    expect(segment.operations.map((op) => op.logicalId)).toContain('T');
    segment.importedResources = [
      { logicalId: 'T', physicalId: 'another-copy', resourceType: 'AWS::SNS::Topic' },
    ];
    await expect(cdkdRollback(w, registry)).rejects.toThrow('1 skipped');
    expect(liveTags(w)).toContain('"b"');
    expect(w.states.get(stacks[0]!)!.nestedStackTags).toEqual(UNKNOWN);
  });

  it('marks the rows before the first step, so a kill after a nested stack was put back re-tags it', async () => {
    const saved: Array<[string, unknown]> = [];
    const { w, stacks } = await rolledBack(2, false, (world) => {
      const save = world.backend.saveState;
      world.backend.saveState = async (name, region, state) => {
        saved.push([name, structuredClone(state.nestedStackTags)]);
        return save(name, region, state);
      };
    });
    const firstChild = saved.findIndex(([name]) => name === stacks[0]);
    const firstBelow = saved.findIndex(([name]) => name === stacks[1]);
    expect(firstBelow).toBeGreaterThanOrEqual(0);
    expect(firstChild).toBeGreaterThanOrEqual(0);
    expect(firstChild).toBeLessThan(firstBelow);
    expect(saved[firstChild]![1]).toEqual(UNKNOWN);
    expect(w.states.get(stacks[0]!)!.nestedStackTags).toEqual({ D: { team: 'a' } });
  });

  it('refuses before any step when the mark cannot be saved first', async () => {
    const w = new World();
    const { template, stacks } = build(w, 2);
    await deployRun(w, template, { team: 'a' });
    w.failing.add('Boom');
    await deployRun(w, failing(template), { team: 'b' }, { noRollback: true });
    const save = w.backend.saveState;
    w.backend.saveState = async (name, region, state) => {
      if (name === stacks[0]) throw new Error('the bucket refused the write');
      return save(name, region, state);
    };
    w.sent = [];
    await expect(cdkdRollback(w, registry)).rejects.toThrow('1 failed');
    expect(logged.all.join('\n')).toContain(
      'its record of the stack tags of its nested stacks could not be marked first, so no step ran.'
    );
    expect(w.sent.filter(({ id }) => id === 'T')).toEqual([]);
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
  const unknown = { D: UNKNOWN_NESTED_STACK_TAGS, E: UNKNOWN_NESTED_STACK_TAGS };
  const after = (
    snapshot: Parameters<typeof restoreNestedStackTags>[1],
    clean: boolean,
    current: unknown
  ): unknown => {
    const state = {
      ...(current !== undefined && { nestedStackTags: structuredClone(current) as never }),
      resources: {
        E: { physicalId: 'e', resourceType: 'AWS::CloudFormation::Stack', properties: {} },
        Q: { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {} },
      },
    };
    restoreNestedStackTags(state, snapshot, current, clean);
    return 'nestedStackTags' in state ? state.nestedStackTags : 'absent';
  };
  const a = { previousNestedStackTags: { D: { team: 'a' } } };
  const v = (verdict: boolean, fingerprint: string) => ({ verdict, fingerprint });

  it.each<[string, Parameters<typeof restoreNestedStackTags>[1], boolean, unknown, unknown]>([
    ['no snapshot: the child never succeeded in this run', undefined, true, failed, failed],
    ['no snapshot, unclean', undefined, false, failed, failed],
    ['a snapshot of tags, clean revert', a, true, failed, { D: { team: 'a' } }],
    ['a snapshot of tags, unclean revert', a, false, failed, unknown],
    ['a snapshot of none, clean revert', { previousNestedStackTags: {} }, true, failed, 'absent'],
    ['a snapshot of none, unclean revert', { previousNestedStackTags: {} }, false, failed, unknown],
    ['an older snapshot without the field', {}, true, failed, unknown],
    ['tags the run did not move, unclean revert', a, false, { D: { team: 'a' } }, { D: { team: 'a' } }],
    ['a run that removed every tag, unclean revert', a, false, undefined, unknown],
  ])('%s', (_label, snapshot, clean, current, expected) => {
    expect(after(snapshot, clean, current)).toEqual(expected);
  });

  it.each<[string, Parameters<typeof restoreConditionVerdicts>[1], boolean, unknown]>([
    ['no snapshot', undefined, true, { A: v(true, 'f2'), B: v(true, 'g') }],
    ['an unclean revert', { previousConditionVerdicts: { A: v(false, 'f1') } }, false, { A: v(true, 'f2'), B: v(true, 'g') }],
    ['an older snapshot without the field', {}, true, { A: v(true, 'f2'), B: v(true, 'g') }],
    ['a clean revert: the earlier verdict of a moved fingerprint, and a condition the run added', { previousConditionVerdicts: { A: v(false, 'f1') } }, true, { A: v(false, 'f1'), B: v(true, 'g') }],
    ['a clean revert keeps a newer reading of the same fingerprint', { previousConditionVerdicts: { B: v(false, 'g') } }, true, { A: v(true, 'f2'), B: v(true, 'g') }],
    ['a clean revert from none keeps the run\'s', { previousConditionVerdicts: {} }, true, { A: v(true, 'f2'), B: v(true, 'g') }],
  ])('condition verdicts: %s', (_label, snapshot, clean, expected) => {
    const state = { conditionVerdicts: { A: v(true, 'f2'), B: v(true, 'g') } };
    restoreConditionVerdicts(state, snapshot, clean);
    expect('conditionVerdicts' in state ? state.conditionVerdicts : 'absent').toEqual(expected);
  });

  it('puts back a verdict the run dropped, and leaves a record with none without the field', () => {
    const dropped: { conditionVerdicts?: Record<string, ReturnType<typeof v>> } = {};
    restoreConditionVerdicts(dropped, { previousConditionVerdicts: { A: v(true, 'f') } }, true);
    expect(dropped.conditionVerdicts).toEqual({ A: v(true, 'f') });
    const none: { conditionVerdicts?: Record<string, ReturnType<typeof v>> } = {};
    restoreConditionVerdicts(none, { previousConditionVerdicts: {} }, true);
    expect(none).not.toHaveProperty('conditionVerdicts');
  });

  it('snapshots the condition verdicts, none as {}', () => {
    const snap = (conditionVerdicts: unknown) =>
      nestedPendingSnapshot({ outputs: {}, conditionVerdicts: conditionVerdicts as never }, () => false)
        .previousConditionVerdicts;
    expect(snap({ A: v(true, 'f') })).toEqual({ A: v(true, 'f') });
    expect(snap(undefined)).toEqual({});
    expect(snap({ A: { verdict: 'yes' } })).toEqual({});
  });

  it('leaves a child with no nested stack alone, also under an older snapshot', () => {
    const state = { resources: {} };
    expect(nestedStackTagsMoved({}, undefined, state.resources)).toBe(false);
    restoreNestedStackTags(state, {}, undefined, false);
    expect(state).not.toHaveProperty('nestedStackTags');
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

  it('leaves the snapshot off a segment cdkd rollback reduces to its proven orphans', () => {
    const orphan = {
      logicalId: 'Q',
      changeType: 'CREATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'q',
      physicalIdRecoveredFromError: true,
    };
    const { segments } = setAsideSupersededSegments(
      [
        {
          runId: 'r',
          timestamp: 1,
          reason: 'no-rollback-failure',
          initialDeploy: false,
          operations: [],
          failedOperations: [orphan as never],
          previousOutputs: { outputs: {} },
          previousNestedStackTags: { D: { team: 'a' } },
          previousConditionVerdicts: {},
        },
      ],
      [{ timestamp: 1, runId: 'r' }]
    );
    expect(segments).toHaveLength(1);
    expect(segments[0]).not.toHaveProperty('previousOutputs');
    expect(segments[0]).not.toHaveProperty('previousNestedStackTags');
    expect(segments[0]).not.toHaveProperty('previousConditionVerdicts');
  });

  it('marks a key AWS refuses on a stack tag, so no deploy expects it', () => {
    expect(Object.keys(UNKNOWN_NESTED_STACK_TAGS).every((key) => key.startsWith('aws:'))).toBe(true);
  });
});
