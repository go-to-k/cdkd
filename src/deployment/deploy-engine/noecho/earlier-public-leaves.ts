import type { ResourceState } from '../../../types/state.js';
import { isMaskLeaf, holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import {
  noEchoLeavesOf,
  valueAtCoordinate,
  type NoEchoCoordinate,
} from '../../secret-redaction.js';
import { isWrittenFromDeployedTemplate } from '../../masked-property-fingerprints.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import type { NoEchoDeps } from '../noecho.js';

export interface EarlierGenerationEvidence {
  needles: string[];
  /** What this run resolved and sent for the logical id. */
  resolved: unknown;
}

/**
 * What a leaf of an earlier template generation is tested against, or `undefined` (mask every
 * position) unless its own writer positioned the bag and found nothing (`[]`) and this run resolved
 * the logical id as the record's type (#9423).
 */
export function earlierGenerationEvidence(
  deps: Pick<
    NoEchoDeps,
    'perResourceSecrets' | 'perResourceResolvedType' | 'noEchoValueTexts' | 'attemptedPropertiesOf'
  >,
  logicalId: string,
  record: ResourceState
): EarlierGenerationEvidence | undefined {
  if (noEchoLeavesOf(record)?.length !== 0) return undefined;
  if (isWrittenFromDeployedTemplate(record.properties)) return undefined;
  if (deps.perResourceResolvedType().get(logicalId) !== record.resourceType) return undefined;
  const own = deps.perResourceSecrets().get(logicalId);
  const stack = deps.noEchoValueTexts?.();
  const resolved = deps.attemptedPropertiesOf?.(logicalId);
  if (own === undefined || stack === undefined || resolved === undefined) return undefined;
  const needles = new Set<string>();
  for (const text of [...stack, ...own.keys()]) {
    if (typeof text === 'string' && text !== '' && !isMaskLeaf(text)) needles.add(text);
  }
  return { needles: [...needles], resolved };
}

/**
 * Drops a position only the run's NoEcho parameters fill whose earlier value is neither what this
 * run resolved there nor shares text with any secret the run holds.
 */
export function withoutEarlierPublicLeaves(
  bag: unknown,
  positions: readonly NoEchoCoordinate[],
  unparameterized: readonly NoEchoCoordinate[],
  evidence: EarlierGenerationEvidence
): NoEchoCoordinate[] {
  const related = (a: NoEchoCoordinate, b: NoEchoCoordinate): boolean => {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) if (String(a[i]) !== String(b[i])) return false;
    return true;
  };
  return positions.filter((coordinate) => {
    if (unparameterized.some((other) => related(other, coordinate))) return true;
    const value = valueAtCoordinate(bag, coordinate);
    if (value === undefined || holdsMaskLeaf(value)) return true;
    const resolved = valueAtCoordinate(evidence.resolved, coordinate);
    if (keyOrderFreeJson(value) === keyOrderFreeJson(resolved)) return true;
    const texts = scalarTextsOf(value);
    if (texts.length === 0) return true;
    return texts.some((text) =>
      evidence.needles.some((needle) => text.includes(needle) || needle.includes(text))
    );
  });
}

/** Every scalar and key under `value` as text, so a secret needing JSON escapes is still found. */
function scalarTextsOf(value: unknown): string[] {
  const texts: string[] = [];
  const seen = new Set<object>();
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object') {
      texts.push(String(node));
      return;
    }
    if (seen.has(node)) return;
    seen.add(node);
    if (!Array.isArray(node)) texts.push(...Object.keys(node));
    for (const child of Array.isArray(node) ? node : Object.values(node)) walk(child);
  };
  walk(value);
  return texts;
}
