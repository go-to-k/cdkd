/**
 * go-to-k/cdkd#8875 (recurrence of #8709): cdkd sent an in-place update for a removal
 * CloudFormation answers with a replacement. Every property the generated sources say may replace
 * has a measured verdict, or a line in the unmeasured baseline. A baseline line is never a
 * replacement rule: a wrong replacement destroys data.
 */
import { describe, it, expect } from 'vite-plus/test';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { PROVIDER_REPLACEMENT_PLANNERS } from '../../../src/analyzer/diff-calculator/provider-replacement.js';
import { REPLACEMENT_EVIDENCE } from '../../../src/analyzer/replacement-rules/evidence.js';
import {
  UNMEASURED_DOCS_NOT_SUPPORTED_CANDIDATES,
  UNMEASURED_SPEC_REPLACEMENT_CANDIDATES,
} from '../../../src/analyzer/replacement-rules/evidence-baseline.js';
import { MEASURED_REMOVAL_REPLACEMENTS } from '../../../src/analyzer/replacement-rules/removal-arm.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import { CC_WRITE_ONLY_REMOVALS } from '../../../src/provisioning/cc-write-only-removals.js';
import { findTopLevelRequiredViolation } from '../../../src/provisioning/top-level-required.js';
import {
  deriveReplacementGapRows,
  readReplacementGapBaseline,
  renderGapRow,
  REPLACEMENT_GAP_BASELINE,
  replacementGapRows,
  type ReplacementGapRow,
} from '../../../scripts/replacement-gap-population.ts';

const registry = new ReplacementRulesRegistry();

function changeDecided({ type, path }: ReplacementGapRow): boolean {
  const top = path.split('.')[0]!;
  if (registry.isClassified(type, top)) return true;
  if (PROVIDER_REPLACEMENT_PLANNERS.get(type)?.properties.includes(top)) return true;
  const key = `${type}#${path}`;
  // A parent's verdict judged the member too; a member's verdict does not judge its parent.
  const chain = path.split('.').map((_, i, all) => `${type}#${all.slice(0, i + 1).join('.')}`);
  return (
    chain.some((k) => REPLACEMENT_EVIDENCE.has(k)) ||
    UNMEASURED_SPEC_REPLACEMENT_CANDIDATES.has(key) ||
    UNMEASURED_DOCS_NOT_SUPPORTED_CANDIDATES.has(key)
  );
}

function removalDecided({ type, path }: ReplacementGapRow): boolean {
  return (
    MEASURED_REMOVAL_REPLACEMENTS.has(`${type}#${path}`) ||
    CC_TOP_LEVEL_REMOVALS.get(type)?.[path] !== undefined ||
    CC_WRITE_ONLY_REMOVALS.get(type)?.[path] !== undefined ||
    findTopLevelRequiredViolation(type, {}, undefined)?.missing.includes(path) === true
  );
}

const decided = (row: ReplacementGapRow): boolean =>
  row.arm === 'change' ? changeDecided(row) : removalDecided(row);

describe('replacement candidates with no verdict (go-to-k/cdkd#8875)', () => {
  const rows = replacementGapRows();
  const baseline = readReplacementGapBaseline();

  it('reads both sources (floors)', () => {
    const count = (arm: string) => rows.filter((r) => r.arm === arm).length;
    expect(count('change')).toBeGreaterThanOrEqual(150);
    expect(count('removal')).toBeGreaterThanOrEqual(300);
    const keys = new Set(rows.map(renderGapRow));
    // One only the registry names, one only the spec names.
    expect(keys.has('removal AWS::Elasticsearch::Domain VPCOptions')).toBe(true);
    expect(keys.has('removal AWS::CloudFront::KeyValueStore ImportSource')).toBe(true);
  });

  it('every candidate is measured or named in the baseline, and the baseline names nothing else', () => {
    const open = new Set(rows.filter((row) => !decided(row)).map(renderGapRow));
    const listed = new Set(baseline);
    expect(
      [...open].filter((key) => !listed.has(key)),
      `measure CloudFormation's outcome, or add the line to ${REPLACEMENT_GAP_BASELINE}`
    ).toEqual([]);
    expect(
      baseline.filter((key) => !open.has(key)),
      `measured, or no longer a candidate: drop the line from ${REPLACEMENT_GAP_BASELINE}`
    ).toEqual([]);
    expect(baseline).toEqual([...open].sort());
  });

  it('derives both arms, and neither for a path the schema already makes create-only', () => {
    const derive = (createOnly: string[][]) =>
      deriveReplacementGapRows(
        new Map([['AWS::A::B', [['X', 'Y']]]]),
        [{ type: 'AWS::A::B', path: ['Z', 'W'] }],
        new Map([['AWS::A::B', createOnly]])
      ).map(renderGapRow);
    expect(derive([])).toEqual([
      'change AWS::A::B X.Y',
      'removal AWS::A::B X',
      'removal AWS::A::B Z',
    ]);
    expect(derive([['X'], ['Z']])).toEqual([]);
    // A create-only member does not decide the removal of its whole block.
    expect(derive([['X', 'Y']])).toEqual(['removal AWS::A::B X', 'removal AWS::A::B Z']);
  });
});
