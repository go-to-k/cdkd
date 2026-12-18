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

// `NotificationConfiguration` is the bucket's other-writer key (#5736).
const TYPE = 'AWS::S3::Bucket';
const OWNED_KEY = 'NotificationConfiguration';
const KEY = 'SomeUndeclaredKey';
const LIVE = ['live'];
const EXPECTED = ['expected'];

function recorded(provenance: Provenance): unknown {
  if (provenance === 'captured-empty') return [];
  return ['recorded'];
}

function scenario(provenance: Provenance, rewrite: Rewrite) {
  const key = provenance === 'owned' ? OWNED_KEY : KEY;
  const baseline: Record<string, unknown> = { BucketName: 'b', [key]: recorded(provenance) };
  const aws: Record<string, unknown> = { BucketName: 'b', [key]: LIVE };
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
        baseline:
          rewrite === 'none'
            ? b
            : {
                ...b,
                [key]:
                  rewrite === 'toward-live' ? LIVE : rewrite === 'to-empty' ? {} : EXPECTED,
              },
        aws: a,
      }),
  } as unknown as ResourceProvider;
  return { key, baseline, aws, resource, provider };
}

/** Whether drift must report the key. */
function expectedReported(provenance: Provenance, rewrite: Rewrite): boolean {
  if (provenance === 'owned') return false;
  // A key recorded empty keeps its skip whatever the rule does: another
  // writer may fill it after the capture (#1498), and a rule completing the
  // baseline from the readback cannot tell that apart.
  if (provenance === 'captured-empty') return false;
  if (rewrite === 'toward-live') return false;
  if (rewrite === 'away-from-live') return true;
  // A recorded value rewritten to empty is an expectation too.
  if (rewrite === 'to-empty') return true;
  // No rewrite: the recorded value differs from the live one; only a key no
  // skip applies to is compared. (#8568's compare of a captured-empty key
  // needs a provider that declares reading it, which this one does not.)
  return provenance === 'plain';
}

const PROVENANCES: Provenance[] = ['plain', 'captured-empty', 'named-written', 'owned'];
const REWRITES: Rewrite[] = ['none', 'toward-live', 'away-from-live', 'to-empty'];

describe('cdkd drift compares a key the pair rule rewrote on the baseline (#8619)', () => {
  for (const provenance of PROVENANCES) {
    for (const rewrite of REWRITES) {
      it(`${provenance} key, ${rewrite} rewrite`, async () => {
        const { key, baseline, aws, resource, provider } = scenario(provenance, rewrite);
        const changes = await computeDriftChanges({
          resource,
          logicalId: 'Bucket',
          provider,
          comparisonBaseline: baseline,
          aws,
          resolvePrincipalUniqueId: async () => undefined,
        });
        const paths = changes.map((c) => c.path);
        if (expectedReported(provenance, rewrite)) {
          expect(paths).toContain(key);
          const change = changes.find((c) => c.path === key)!;
          expect(change.awsValue).toEqual(LIVE);
          expect(change.stateValue).not.toEqual(LIVE);
        } else {
          expect(paths).not.toContain(key);
        }
      });
    }
  }
});

describe('pairRewrittenBaselineKeys', () => {
  it('names a changed or removed recorded top-level key and nothing else', () => {
    const before = { Same: [1], Changed: { a: 1 }, Removed: 'x' };
    const after = { Same: [1], Changed: { a: 2 }, Added: 'y' };
    expect([...pairRewrittenBaselineKeys(before, after)].sort()).toEqual(['Changed', 'Removed']);
  });

  it('leaves out a key the baseline held empty, whatever the rewrite', () => {
    const before = { A: [], B: null, C: {} };
    const after = { A: {}, C: { ConsumptionMode: 'Stream' }, D: ['x'] };
    expect(pairRewrittenBaselineKeys(before, after).size).toBe(0);
    expect([...pairRewrittenBaselineKeys({ A: ['x'] }, { A: [] })]).toEqual(['A']);
    expect([...pairRewrittenBaselineKeys({ A: ['x'] }, {})]).toEqual(['A']);
  });

  it('is empty for the same bag or an equal copy', () => {
    const bag = { A: [1, { b: 2 }] };
    expect(pairRewrittenBaselineKeys(bag, bag).size).toBe(0);
    expect(pairRewrittenBaselineKeys(bag, structuredClone(bag)).size).toBe(0);
  });
});
