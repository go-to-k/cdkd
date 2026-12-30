import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import type { NoEchoDeleteValues } from '../noecho-delete-reresolution.js';
import type { NoEchoCoordinate } from '../secret-redaction.js';
import type { FailedOperation, RollbackExecutorContext } from './types.js';

/** The NoEcho values a custom resource's failed Create sent; the journal holds only their mask. */
export async function failedCreateNoEchoValues(
  ctx: Pick<RollbackExecutorContext, 'noEchoDeleteValuesFor'>,
  op: FailedOperation,
  maskedLeaves: readonly NoEchoCoordinate[]
): Promise<NoEchoDeleteValues | undefined> {
  if (maskedLeaves.length === 0 || !isCustomResourceType(op.resourceType)) return undefined;
  // Without the fingerprints, today's value may be one this handler was never given.
  if (op.maskedPropertyFingerprints === undefined) return undefined;
  return ctx.noEchoDeleteValuesFor?.(op.logicalId, {
    physicalId: op.physicalId!,
    resourceType: op.resourceType,
    properties: op.attemptedProperties ?? {},
    attributes: {},
    dependencies: [],
    noEchoLeaves: maskedLeaves.map((leaf) => [...leaf]),
    maskedPropertyFingerprints: op.maskedPropertyFingerprints,
    maskedPropertyInputFingerprints: op.maskedPropertyInputFingerprints,
  });
}
