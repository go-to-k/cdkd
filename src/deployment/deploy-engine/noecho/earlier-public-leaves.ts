import type { ResourceState } from '../../../types/state.js';
import { isMaskLeaf, holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import { noEchoLeavesOf, valueAtCoordinate, type NoEchoCoordinate } from '../../secret-redaction.js';
import { isWrittenFromDeployedTemplate } from '../../masked-property-fingerprints.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import type { NoEchoDeps } from '../noecho.js';

/**
 * The secret texts a leaf of an earlier template generation is tested against, or `undefined`
 * (mask every position) unless its own writer positioned the bag and found nothing (`[]`) and this
 * run resolved the logical id as the record's type (#9423).
 */
export function earlierGenerationNeedles(
  deps: Pick<NoEchoDeps, 'perResourceSecrets' | 'perResourceResolvedType' | 'noEchoValueTexts'>,
  logicalId: string,
  record: ResourceState
): string[] | undefined {
  if (noEchoLeavesOf(record)?.length !== 0) return undefined;
  if (isWrittenFromDeployedTemplate(record.properties)) return undefined;
  if (deps.perResourceResolvedType().get(logicalId) !== record.resourceType) return undefined;
  const own = deps.perResourceSecrets().get(logicalId);
  const stack = deps.noEchoValueTexts?.();
  if (own === undefined || stack === undefined) return undefined;
  const needles = new Set<string>();
  for (const text of [...stack, ...own.keys()]) {
    if (typeof text === 'string' && text !== '' && !isMaskLeaf(text)) needles.add(text);
  }
  return [...needles];
}

/**
 * Drops a position only the run's NoEcho parameters fill, whose earlier value neither equals what
 * this run's NoEcho positions resolved to nor shares text with any secret the run holds.
 */
export function withoutEarlierPublicLeaves(
  bag: unknown,
  positions: readonly NoEchoCoordinate[],
  unparameterized: readonly NoEchoCoordinate[],
  needles: readonly string[],
  positioned: ReadonlySet<string> | undefined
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
    if (positioned?.has(keyOrderFreeJson(value)) === true) return true;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (typeof text !== 'string') return true;
    return needles.some((needle) => text.includes(needle) || needle.includes(text));
  });
}
