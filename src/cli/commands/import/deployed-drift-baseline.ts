import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { getLogger } from '../../../utils/logger.js';
import type { ExpectedBaseline } from '../../../deployment/expected-baseline.js';

const UNSEEDED_REASONS: Record<ExpectedBaseline['unseeded'][number]['reason'], string> = {
  secret: 'holds a secret',
  'secret-beside': 'holds a secret; the settings beside it are reported',
  'tags-shape': 'tags in a shape cdkd cannot merge',
  unresolved: 'holds a reference cdkd could not resolve',
};

/** Log logical ids, types and keys only, never a value. */
export function reportDeployedDifferences(
  logger: Pick<ReturnType<typeof getLogger>, 'info' | 'warn'>,
  stackLabel: string,
  outcomes: ReadonlyMap<string, { resourceType: string; outcome: ExpectedBaseline }>
): void {
  const sorted = [...outcomes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const fully = (o: ExpectedBaseline): string[] =>
    o.seeded.filter(
      (key) => !o.unseeded.some((u) => u.key === key && u.reason === 'secret-beside')
    );
  const seeded = sorted.filter(([, o]) => fully(o.outcome).length > 0);
  if (seeded.length > 0) {
    const listed = seeded
      .map(([id, o]) => safeMsg`${logicalIdShown(id)} (${fully(o.outcome).join(', ')})`)
      .join(', ');
    logger.info(
      safeMsg`${seeded.length} migrated resource(s) in ${stackLabel} differ in AWS from the template CloudFormation last deployed: ${listed}. ` +
        `As in CloudFormation, 'cdkd deploy' leaves those values alone; 'cdkd drift' reports them, ` +
        `'--revert' restores the deployed values and '--accept' keeps AWS's.`
    );
  }
  for (const [id, o] of sorted) {
    if (o.outcome.unseeded.length === 0) continue;
    const keys = o.outcome.unseeded
      .map((u) => `${u.key} (${UNSEEDED_REASONS[u.reason]})`)
      .join(', ');
    logger.warn(
      safeMsg`${logicalIdShown(id)} (${resourceTypeShown(o.resourceType)}) in ${stackLabel} differs in AWS from the ` +
        safeMsg`template CloudFormation last deployed at ${keys}, so 'cdkd drift' does not report it: compare ` +
        `the resource in AWS with the template, and change one of them to match.`
    );
  }
}
