import { recordRetainedForReadoption } from '../../../deployment/retained-readoption.js';
import { type S3StateBackend } from '../../../state/s3-state-backend.js';
import {
  removeStackRecord,
  type StackExportsRemover,
} from '../../../state/stack-record-removal.js';
import { type StackState } from '../../../types/state.js';
import { type TemplateFormat } from '../../yaml-cfn.js';
import { releaseRegistryMarkerQuietly } from '../registry-release.js';
import {
  type ImportPlanEntry,
  type Phase2CreateEntry,
  type RecreateBeforePhase2Entry,
} from './plan-types.js';
import { type BucketNotificationRelease } from './bucket-notification-release.js';
import { type NestedStackRow } from './stack-tree.js';
import { phase2UpdateNeeded } from './template-overlay.js';

/**
 * Order: delete record, write empty retained.json (stops older cdkd re-adopting CFn-owned
 * resources), release marker; last two non-fatal.
 */
export async function removeExportedStackRecord(
  stateBackend: Pick<
    S3StateBackend,
    | 'deleteState'
    | 'releaseRegistryMarker'
    | 'loadRetainedRecord'
    | 'saveRetainedResources'
    | 'ensureRetainedTombstone'
  >,
  exportIndex: StackExportsRemover,
  stackName: string,
  region: string,
  logger: { warn(message: string): void; debug(message: string): void }
): Promise<void> {
  const { indexSettled } = await removeStackRecord(stateBackend, exportIndex, {
    stackName,
    region,
    mayPublish: true,
  });
  await recordRetainedForReadoption(stateBackend, stackName, region, [], logger);
  await releaseRegistryMarkerQuietly(stateBackend, stackName, region, logger);
  await indexSettled;
}

export interface PerStackPlan {
  cdkdName: string;
  cfnName: string;
  region: string;
  template: Record<string, unknown>;
  templateFormat: TemplateFormat;
  state: StackState;
  phase1Imports: ImportPlanEntry[];
  phase2Creates: Phase2CreateEntry[];
  recreateBeforePhase2: RecreateBeforePhase2Entry[];
  releases: BucketNotificationRelease[];
  nestedStackRows: NestedStackRow[];
}

export function stackNeedsPhase2(plan: PerStackPlan): boolean {
  return phase2UpdateNeeded({
    template: plan.template,
    phase1Imports: plan.phase1Imports,
    records: plan.state.resources,
    phase2Count: plan.phase2Creates.length + plan.recreateBeforePhase2.length,
    adoptedRows: plan.nestedStackRows.map((r) => r.logicalId),
  });
}
