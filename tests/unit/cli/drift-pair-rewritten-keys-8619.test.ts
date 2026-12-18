import { describe, it, expect } from 'vite-plus/test';
import {
  computeDriftChanges,
  pairRewrittenBaselineKeys,
} from '../../../src/cli/commands/drift/compare-changes.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8619: the observed-baseline skips of an undeclared key decide
 * on capture provenance alone (captured empty, #1498; named by an in-place
 * re-capture, #8255). A provider's `canonicalizeDriftPair` can rewrite that
 * key's baseline to what it derives from `properties` (Cognito's pre-#7128
 * leftover factor, #7172), and the skip then hid the difference the rule
 * exists to report. Generated over every provenance x rewrite pair: a key the
 * rule rewrote from a recorded value is compared unless another writer owns it.
 */

type Provenance = 'plain' | 'captured-empty' | 'named-written' | 'owned';
// `to-empty`: the rule rewrites the key to `{}` (Cognito's token-only
// leftover reads `[]`; an ApiGatewayV2 legacy tag list `[]` becomes `{}`).
type Rewrite = 'none' | 'toward-live' | 'away-from-live' | 'to-empty';
// `held`: AWS still holds the recorded value (a re-capture records the read);
// `moved`: AWS changed it since, as another writer would.
type Live = 'held' | 'moved';

// `NotificationConfiguration` is the bucket's other-writer key (#5736).
const TYPE = 'AWS::S3::Bucket';
const OWNED_KEY = 'NotificationConfiguration';
const KEY = 'SomeUndeclaredKey';
const MOVED = ['moved'];
const EXPECTED = ['expected'];

function recorded(provenance: Provenance): unknown {
  if (provenance === 'captured-empty') return [];
  return ['recorded'];
}

function liveValue(provenance: Provenance, live: Live): unknown {
  return live === 'held' ? recorded(provenance) : MOVED;
}

function rewritten(provenance: Provenance, rewrite: Rewrite, live: Live): unknown {
  if (rewrite === 'none') return recorded(provenance);
  if (rewrite === 'toward-live') return liveValue(provenance, live);
  return rewrite === 'to-empty' ? {} : EXPECTED;
}

function scenario(provenance: Provenance, rewrite: Rewrite, live: Live) {
  const key = provenance === 'owned' ? OWNED_KEY : KEY;
  const baseline: Record<string, unknown> = { BucketName: 'b', [key]: recorded(provenance) };
  const aws: Record<string, unknown> = { BucketName: 'b', [key]: liveValue(provenance, live) };
  const resource: ResourceState = {
    physicalId: 'b',
    resourceType: TYPE,
    properties: { BucketName: 'b' },
    observedProperties: baseline,
    attributes: {},
    dependencies: [],
    ...(provenance === 'named-written' ? { undeclaredWrittenKeys: [KEY] } : {}),
  };
  const provider = {
    canonicalizeDriftPair: (
      _type: string,
      b: Record<string, unknown>,
      a: Record<string, unknown>
    ) =>
      Promise.resolve({
        baseline: rewrite === 'none' ? b : { ...b, [key]: rewritten(provenance, rewrite, live) },
        aws: a,
      }),
  } as unknown as ResourceProvider;
  return { key, baseline, aws, resource, provider };
}

/** Whether drift must report the key. */
function expectedReported(provenance: Provenance, rewrite: Rewrite, live: Live): boolean {
  if (provenance === 'owned') return false;
  // A key recorded empty keeps its skip whatever the rule does: another
  // writer may fill it after the capture (#1498), and a rule completing the
  // baseline from the readback cannot tell that apart.
  if (provenance === 'captured-empty') return false;
  const differs =
    JSON.stringify(rewritten(provenance, rewrite, live)) !==
    JSON.stringify(liveValue(provenance, live));
  if (!differs) return false;
  if (provenance === 'plain') return true;
  // named-written: compared only where the rule rewrote a value AWS still
  // holds, so the one difference is what the rule derived; where AWS moved,
  // the re-capture skip (#8255) keeps another writer's value out.
  return rewrite !== 'none' && live === 'held';
}

const PROVENANCES: Provenance[] = ['plain', 'captured-empty', 'named-written', 'owned'];
const REWRITES: Rewrite[] = ['none', 'toward-live', 'away-from-live', 'to-empty'];
const LIVES: Live[] = ['held', 'moved'];

describe('cdkd drift compares a key the pair rule rewrote on the baseline (#8619)', () => {
  for (const provenance of PROVENANCES) {
    for (const rewrite of REWRITES) {
      for (const live of LIVES) {
        it(`${provenance} key, ${rewrite} rewrite, live value ${live}`, async () => {
          const { key, baseline, aws, resource, provider } = scenario(provenance, rewrite, live);
          const changes = await computeDriftChanges({
            resource,
            logicalId: 'Bucket',
            provider,
            comparisonBaseline: baseline,
            aws,
            resolvePrincipalUniqueId: async () => undefined,
          });
          const paths = changes.map((c) => c.path);
          if (expectedReported(provenance, rewrite, live)) {
            expect(paths).toContain(key);
            const change = changes.find((c) => c.path === key)!;
            expect(change.awsValue).toEqual(liveValue(provenance, live));
            expect(change.stateValue).toEqual(rewritten(provenance, rewrite, live));
          } else {
            expect(paths).not.toContain(key);
          }
        });
      }
    }
  }
});

describe('pairRewrittenBaselineKeys', () => {
  it('names a changed or removed recorded top-level key and nothing else', () => {
    const before = { Same: [1], Changed: { a: 1 }, Removed: 'x' };
    const after = { Same: [1], Changed: { a: 2 }, Added: 'y' };
    expect([...pairRewrittenBaselineKeys(before, after, before)].sort()).toEqual(['Changed', 'Removed']);
  });

  it('leaves out a key the baseline held empty, whatever the rewrite', () => {
    const before = { A: [], B: null, C: {} };
    const after = { A: {}, C: { ConsumptionMode: 'Stream' }, D: ['x'] };
    expect(pairRewrittenBaselineKeys(before, after, before).size).toBe(0);
    expect([...pairRewrittenBaselineKeys({ A: ['x'] }, { A: [] }, { A: ['x'] })]).toEqual(['A']);
    expect([...pairRewrittenBaselineKeys({ A: ['x'] }, {}, { A: ['x'] })]).toEqual(['A']);
  });

  it('is empty for the same bag or an equal copy', () => {
    const bag = { A: [1, { b: 2 }] };
    expect(pairRewrittenBaselineKeys(bag, bag, bag).size).toBe(0);
    expect(pairRewrittenBaselineKeys(bag, structuredClone(bag), bag).size).toBe(0);
  });

  it('leaves out a key whose recorded value AWS no longer holds: a partial rewrite would expose another writer', () => {
    const before = { A: { own: 1, other: 1 } };
    const after = { A: { own: 2, other: 1 } };
    expect(pairRewrittenBaselineKeys(before, after, { A: { own: 1, other: 9 } }).size).toBe(0);
    expect([...pairRewrittenBaselineKeys(before, after, { A: { own: 1, other: 1 } })]).toEqual(['A']);
  });
});
