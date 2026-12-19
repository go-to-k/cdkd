/**
 * go-to-k/cdkd#8654: a `--migrate-from-cloudformation` record whose
 * `properties` come from the template CloudFormation last DEPLOYED keeps them
 * (go-to-k/cdkd#6840: CloudFormation leaves an out-of-band change alone on
 * its next update, so the next `cdkd deploy` does too). Its drift baseline is
 * the import's read of AWS with the deployed value at each leaf AWS holds
 * differently (`deployment/expected-baseline.ts`, go-to-k/cdkd#8661), so
 * `cdkd drift` reports it as CloudFormation's drift detection does. This
 * module names those resources to the user.
 */
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { getLogger } from '../../../utils/logger.js';
import type { ExpectedBaseline } from '../../../deployment/expected-baseline.js';

/**
 * One info line naming the migrated resources whose baseline now carries a
 * deployed value, and one warning per resource with a differing key drift
 * cannot report. Logical ids, types and keys only, never a value.
 */
export function reportDeployedDifferences(
  logger: Pick<ReturnType<typeof getLogger>, 'info' | 'warn'>,
  stackLabel: string,
  outcomes: ReadonlyMap<string, { resourceType: string; outcome: ExpectedBaseline }>
): void {
  const sorted = [...outcomes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const seeded = sorted.filter(([, o]) => o.outcome.seeded.length > 0);
  if (seeded.length > 0) {
    const listed = seeded
      .map(([id, o]) => safeMsg`${logicalIdShown(id)} (${o.outcome.seeded.join(', ')})`)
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
      .map(
        (u) =>
          `${u.key} (${u.reason === 'secret' ? 'holds a secret' : 'tags in a shape cdkd cannot merge'})`
      )
      .join(', ');
    logger.warn(
      safeMsg`${logicalIdShown(id)} (${resourceTypeShown(o.resourceType)}) in ${stackLabel} differs in AWS from the ` +
        safeMsg`template CloudFormation last deployed at ${keys}, so 'cdkd drift' does not report it: compare ` +
        `the resource in AWS with the template, and change one of them to match.`
    );
  }
}
