/**
 * go-to-k/cdkd#8593: the everyday-service pairs of the unreviewed
 * sibling-writer baseline, reviewed. Every pair recorded `none` must leave the
 * generated table and stop refusing a revert of each key it was refused on;
 * a pair the review found to be a real writer must stay refused.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import { siblingRevertRefusal } from '../../../src/cli/commands/drift/revert-sibling.js';
import { UNREVIEWED_SIBLING_WRITERS } from '../../../src/provisioning/unreviewed-sibling-writers.generated.js';
import { REVIEWED_NONE_PAIRS_8593 } from '../../../src/provisioning/sibling-owned-members/pairs-reviewed-8593.js';
import { REVIEWED_NONE_PAIRS_8593_OTHER_A } from '../../../src/provisioning/sibling-owned-members/pairs-reviewed-8593-other-a.js';
import { REVIEWED_NONE_PAIRS_8593_OTHER_B } from '../../../src/provisioning/sibling-owned-members/pairs-reviewed-8593-other-b.js';
import { SIBLING_WRITE_PAIRS } from '../../../src/provisioning/sibling-owned-members/pairs.js';
import { KEPT_REFUSALS_8593 } from '../../../src/provisioning/sibling-owned-members/kept-refusals-8593.js';
import type { DriftedOutcome } from '../../../src/cli/commands/drift/outcome.js';
import { deriveCandidates, loadSpec } from '../../../scripts/sibling-owned-candidates.js';

// A row the spec does not derive would pass every absence check below.
const CANDIDATES = deriveCandidates(loadSpec());

const REVIEWED = [
  ...REVIEWED_NONE_PAIRS_8593,
  ...REVIEWED_NONE_PAIRS_8593_OTHER_A,
  ...REVIEWED_NONE_PAIRS_8593_OTHER_B,
];

const BASELINE = new Set(
  readFileSync(new URL('../../../scripts/sibling-owned-unreviewed-baseline.txt', import.meta.url), 'utf8')
    .split('\n')
    .filter((l) => l !== '' && !l.startsWith('#'))
);

const outcome = (resourceType: string, paths: readonly string[]) =>
  ({
    resourceType,
    changes: paths.map((path) => ({ path, stateValue: 'a', awsValue: 'b' })),
  }) as unknown as Pick<DriftedOutcome, 'resourceType' | 'changes'>;

describe('reviewed none pairs (#8593)', () => {
  it('reviews a non-empty population, each pair once', () => {
    expect(REVIEWED_NONE_PAIRS_8593.length).toBe(79);
    expect(REVIEWED_NONE_PAIRS_8593_OTHER_A.length + REVIEWED_NONE_PAIRS_8593_OTHER_B.length).toBe(217);
    const ids = REVIEWED.map(([c, p]) => `${c} ${p}`);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(REVIEWED.map(([c, p, k, e]) => [c, p, k, e] as const))(
    '%s -> %s is recorded none, off the baseline and not refused on %s',
    (child, parent, key, evidence) => {
      expect(CANDIDATES.has(`${child} ${parent}`), 'a derived sibling-writer candidate').toBe(true);
      expect(evidence.length).toBeGreaterThan(20);
      expect(
        SIBLING_WRITE_PAIRS.some((p) => p.child === child && p.parent === parent && p.verdict === 'none')
      ).toBe(true);
      expect(BASELINE.has(`${child} ${parent}`)).toBe(false);
      // A pair reviewed for some keys keeps the others refused, each on its own baseline line.
      const refused = (UNREVIEWED_SIBLING_WRITERS.get(parent) ?? []).find((w) => w.child === child)?.keys ?? [];
      expect([...refused].sort()).toEqual(
        [...BASELINE].filter((l) => l.startsWith(`${child} ${parent} `)).map((l) => l.split(' ')[2]).sort()
      );
      // Only this child beside the parent: another unreviewed sibling of the
      // same parent may still refuse, which is not this pair's verdict.
      const keys = key.split(' / ');
      expect(siblingRevertRefusal(outcome(parent, keys), new Set([parent, child]))).toBeUndefined();
      expect(
        siblingRevertRefusal(outcome(parent, keys), new Set([parent, child]), { writeOnlyResend: [] })
      ).toBeUndefined();
      const previous = Object.fromEntries(keys.map((k) => [k, 'a']));
      const desired = Object.fromEntries(keys.map((k) => [k, 'b']));
      expect(
        siblingRevertRefusal(outcome(parent, keys), new Set([parent, child]), { previous, desired })
      ).toBeUndefined();
    }
  );

  it('records a verdict for every line the baseline keeps refused, and only those', () => {
    expect(Object.keys(KEPT_REFUSALS_8593).sort()).toEqual([...BASELINE].sort());
    for (const { why } of Object.values(KEPT_REFUSALS_8593)) expect(why.length).toBeGreaterThan(20);
  });

  it.each(
    Object.entries(KEPT_REFUSALS_8593)
      .filter(([, v]) => v.verdict === 'writer')
      .map(([pair]) => pair.split(' ') as [string, string, string?])
  )('still refuses the writer %s -> %s %s', (child, parent, only) => {
    const listed = (UNREVIEWED_SIBLING_WRITERS.get(parent) ?? []).find((w) => w.child === child)?.keys ?? [];
    const keys = only === undefined ? listed : listed.filter((key) => key === only);
    expect(keys.length).toBeGreaterThan(0);
    const key = keys[0] === '*' ? 'DesiredCapacity' : keys[0]!;
    expect(siblingRevertRefusal(outcome(parent, [key]), new Set([parent, child]))).toContain(
      `possible sibling writer ${child}`
    );
  });
});
