/**
 * A rollback puts every nested stack's record back as it was before the failed deploy, for each
 * input below and however deep the stack sits: a field a child's successful run writes and its
 * revert leaves (go-to-k/cdkd#9538's `nestedStackTags`) fails here when one of these inputs moves
 * it. Only `lastModified` may differ, so a new field moved by these inputs is checked without
 * listing it; one moved only by another input (a condition, an import) needs that input here.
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

import { isDeepStrictEqual } from 'node:util';
import type { StackState } from '../../../src/types/state.js';
import { resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';
import { cdkdRollback, deployRun } from './_world-rollback-driver.js';

beforeEach(() => {
  resetDoubles();
});

interface Knobs {
  tags: Record<string, string>;
  rowTag: string;
  output: string;
  display: string;
}
const BASE: Knobs = { tags: { team: 'a' }, rowTag: 'r1', output: 'o1', display: 'd1' };

/** What the failed deploy changes; each moves a different part of a child's record. */
const INPUTS: Record<string, { knobs: Partial<Knobs>; earlierFailure?: true }> = {
  'the stack tags': { knobs: { tags: { team: 'b' } } },
  'the stack tags, to none': { knobs: { tags: {} } },
  "a nested stack row's own Tags": { knobs: { rowTag: 'r2' } },
  "a nested stack's output": { knobs: { output: 'o2' } },
  'a resource property': { knobs: { display: 'd2' } },
  'everything at once': { knobs: { tags: { team: 'b' }, rowTag: 'r2', output: 'o2', display: 'd2' } },
  'the stack tags, over an earlier failed deploy': {
    knobs: { tags: { team: 'b' } },
    earlierFailure: true,
  },
};

/** R -> C -> ... `depth` deep; every nested stack has an output, every row its own Tags. */
function build(w: World, depth: number, k: Knobs): Bag {
  const rows = ['C', 'D', 'E'].slice(0, depth);
  let template: Bag = {
    Resources: { T: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: k.display } } },
  };
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = w.nested({ ...template, Outputs: { O: { Value: k.output } } });
    (row['Properties'] as Bag)['Tags'] = [{ Key: 'row', Value: k.rowTag }];
    template = { Resources: { [rows[i]!]: row } };
  }
  return template;
}

const withoutClock = (states: Map<string, StackState>): Record<string, Bag> =>
  Object.fromEntries(
    [...states].map(([name, { lastModified: _clock, ...rest }]) => [name, structuredClone(rest)])
  );

describe('a rolled-back deploy leaves every nested stack record as before it (#9538)', () => {
  describe.each([1, 2, 3])('%i nested stack(s) deep', (depth) => {
    describe.each(Object.keys(INPUTS))('changing %s', (name) => {
      const input = INPUTS[name]!;
      const drivers = [
        ['the automatic rollback', true],
        ['cdkd rollback', false],
      ] as const;
      // `cdkd rollback` stops at the earlier failure's `--revert-failed` first.
      it.each(input.earlierFailure ? drivers.slice(0, 1) : drivers)('%s', async (_driver, automatic) => {
        const w = new World();
        const k = { ...BASE, ...input.knobs };
        expect(await deployRun(w, build(w, depth, BASE), BASE.tags)).toBeUndefined();
        if (input.earlierFailure) {
          w.failing.add('T');
          const half = build(w, depth, { ...BASE, display: 'half' });
          expect(await deployRun(w, half, BASE.tags, { noRollback: true })).toBeInstanceOf(Error);
        }
        const before = withoutClock(w.states);
        expect(Object.keys(before)).toHaveLength(depth + 1);

        w.failing.add('Boom');
        const failing = build(w, depth, k);
        (failing['Resources'] as Bag)['Boom'] = {
          Type: 'AWS::SNS::Topic',
          Properties: { DisplayName: 'boom' },
          DependsOn: 'C',
        };
        const error = await deployRun(w, failing, k.tags, { noRollback: !automatic });
        expect(String(error)).toContain('Boom');
        const moved = w.written.filter((saved): saved is StackState => {
          if (typeof saved !== 'object' || saved === null || !('stackName' in saved)) return false;
          const { lastModified: _clock, ...rest } = saved as StackState;
          return (
            rest.stackName.includes('~') && !isDeepStrictEqual(rest, before[rest.stackName])
          );
        });
        expect(moved.length, 'the failed deploy saved no changed nested record').toBeGreaterThan(0);
        if (!automatic) await cdkdRollback(w, registry);

        expect(withoutClock(w.states)).toEqual(before);
      });
    });
  });
});
