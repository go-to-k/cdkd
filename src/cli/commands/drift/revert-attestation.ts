/**
 * A revert sends current secret versions, so first persist removal of the version attestation, or
 * a later deploy leaves a rotated password unsent.
 */
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { withDefinitionsMasked } from '../../../deployment/secret-redaction/off-template-echo.js';
import { withoutVersionAttestation } from '../../../deployment/reference-provenance-record.js';
import type { StackDriftReport } from './outcome.js';

export async function writeAheadRevertAttestations(
  report: StackDriftReport,
  logicalIds: readonly string[],
  stateBackend: Pick<S3StateBackend, 'saveState'>
): Promise<void> {
  const resources = { ...report.state.resources };
  let changed = false;
  for (const logicalId of logicalIds) {
    if (!Object.hasOwn(resources, logicalId)) continue;
    const record = resources[logicalId]!;
    const stripped = withoutVersionAttestation(record);
    if (stripped === record) continue;
    resources[logicalId] = stripped;
    changed = true;
  }
  if (!changed) return;
  const state = {
    ...report.state,
    resources: withDefinitionsMasked(resources),
    lastModified: Date.now(),
  };
  const etag = await stateBackend.saveState(report.stackName, report.region, state, {
    expectedEtag: report.etag,
    ...(report.migrationPending && { migrateLegacy: true }),
  });
  report.state = state;
  report.etag = etag;
  report.migrationPending = false;
}
