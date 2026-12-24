import type { ReadCurrentStateContext } from '../types/resource.js';
import { hasOwnKey } from '../utils/own-keys.js';

export const ANALYZER_TYPE = 'AWS::AccessAnalyzer::Analyzer';
export const ARCHIVE_RULES_KEY = 'ArchiveRules';

/**
 * Compared although recorded empty: AWS never adds an archive rule by itself, and separate
 * `AWS::AccessAnalyzer::ArchiveRule` resources are told apart by name.
 */
export function undeclaredArchiveRulesComparedKeys(
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): readonly string[] {
  return resourceType === ANALYZER_TYPE &&
    context?.siblings !== undefined &&
    !hasOwnKey(properties ?? {}, ARCHIVE_RULES_KEY)
    ? [ARCHIVE_RULES_KEY]
    : [];
}

export const archiveRuleName = (rule: unknown): string | undefined => {
  const name = (rule as { RuleName?: unknown } | null | undefined)?.RuleName;
  return typeof name === 'string' ? name : undefined;
};
