import { IncompleteReadError } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import type { ReadResource } from '../provisioning/last-good-baseline.js';
import { CloudControlProvider } from '../provisioning/cloud-control-provider.js';
import {
  keysMissingFromIncompleteRead,
  type IncompleteReadEvidence,
} from '../provisioning/incomplete-cc-read.js';

type ReadRecord = Partial<
  Pick<ResourceState, 'provisionedBy' | 'observedProperties' | 'properties'>
>;

/**
 * For a reader that takes values from `readCurrentState` without a read context, where the provider
 * hands an incomplete model over as proof the resource exists. Throws on one.
 */
export async function refuseIncompleteRead<T>(
  provider: object,
  resource: ReadResource,
  read: T,
  evidence: IncompleteReadEvidence
): Promise<T> {
  if (!(provider instanceof CloudControlProvider)) return read;
  if (typeof read !== 'object' || read === null || Array.isArray(read)) return read;
  const model = read as Record<string, unknown>;
  const missing = await keysMissingFromIncompleteRead(resource, model, evidence);
  if (missing.length > 0) throw new IncompleteReadError(resource.resourceType, missing);
  return read;
}

export function completeLiveRead<T>(
  provider: object,
  resource: ReadResource,
  read: T,
  record: ReadRecord
): Promise<T> {
  return refuseIncompleteRead(provider, resource, read, {
    baseline: record.observedProperties,
    baselineFromCloudControl: record.provisionedBy === 'cc-api',
    properties: record.properties,
  });
}

export function ccBaselineOf(record: ReadRecord): Readonly<Record<string, unknown>> | undefined {
  if (record.provisionedBy !== 'cc-api') return undefined;
  return record.observedProperties;
}
