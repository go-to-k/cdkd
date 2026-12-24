import type { ReadCurrentStateContext } from '../types/resource.js';
import { analyzerName } from './sibling-owned-members/rows.js';
import { hasOwnKey } from '../utils/own-keys.js';

type Bag = Record<string, unknown>;

export const ANALYZER_TYPE = 'AWS::AccessAnalyzer::Analyzer';
export const ARCHIVE_RULES_KEY = 'ArchiveRules';

/**
 * Compared although recorded empty: AWS never adds an archive rule by itself, and separate
 * `AWS::AccessAnalyzer::ArchiveRule` resources are told apart by name.
 */
export function undeclaredArchiveRulesComparedKeys(
  resourceType: string,
  physicalId: string | undefined,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): readonly string[] {
  if (resourceType !== ANALYZER_TYPE || hasOwnKey(properties ?? {}, ARCHIVE_RULES_KEY)) return [];
  if (context?.siblings === undefined) return [];
  const attributable = Object.values(context.siblings).every(
    (sibling) =>
      sibling.resourceType !== 'AWS::AccessAnalyzer::ArchiveRule' ||
      (typeof sibling.properties?.['AnalyzerName'] === 'string' &&
        (typeof sibling.properties['RuleName'] === 'string' ||
          analyzerName(sibling.properties['AnalyzerName']) !== analyzerName(physicalId ?? '')))
  );
  return attributable ? [ARCHIVE_RULES_KEY] : [];
}

/** Not compared, whatever the snapshot holds: a rule there may be another resource's. */
export function unattributableArchiveRulesKeys(
  ...args: Parameters<typeof undeclaredArchiveRulesComparedKeys>
): readonly string[] {
  const [resourceType, , properties, context] = args;
  return resourceType === ANALYZER_TYPE &&
    context?.siblings !== undefined &&
    !hasOwnKey(properties ?? {}, ARCHIVE_RULES_KEY) &&
    undeclaredArchiveRulesComparedKeys(...args).length === 0
    ? [ARCHIVE_RULES_KEY]
    : [];
}

const rulesAt = (bag: Bag): unknown[] | undefined => {
  const rules = hasOwnKey(bag, ARCHIVE_RULES_KEY) ? bag[ARCHIVE_RULES_KEY] : [];
  return Array.isArray(rules) ? rules : undefined;
};

const nameOf = (rule: unknown): unknown => (rule as { RuleName?: unknown } | null)?.RuleName;

/**
 * `baseline` without the rules neither the earlier baseline nor another resource explains, and
 * with a rule edited since as the earlier baseline holds it. `unowned` is `baseline` without the
 * rules another resource writes, or may.
 */
export function withoutAddedArchiveRules(baseline: Bag, earlier: Bag, unowned: Bag): Bag {
  const live = rulesAt(baseline);
  const recorded = rulesAt(earlier);
  if (live === undefined || recorded === undefined || live.length === 0) return baseline;
  const foreign = new Set((rulesAt(unowned) ?? []).map(nameOf));
  const known = new Map(recorded.map((rule) => [nameOf(rule), rule]));
  const kept = live.flatMap((rule) => {
    if (!foreign.has(nameOf(rule))) return [rule];
    const was = known.get(nameOf(rule));
    return was === undefined ? [] : [was];
  });
  return { ...baseline, [ARCHIVE_RULES_KEY]: kept };
}
