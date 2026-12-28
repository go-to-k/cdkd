import { IncompleteReadError } from '../types/resource.js';
import { CloudControlProvider } from '../provisioning/cloud-control-provider.js';
import { keysMissingFromIncompleteRead } from '../provisioning/incomplete-cc-read.js';

interface ReadRecord {
  provisionedBy?: string | undefined;
  observedProperties?: Record<string, unknown> | undefined;
  properties?: Record<string, unknown> | undefined;
  ccReadModelOmittedKeys?: readonly string[] | undefined;
}

/**
 * For a reader that takes values from `readCurrentState` without a read context, where the provider
 * hands an incomplete model over as proof the resource exists. Throws on one.
 */
export async function completeLiveRead<T>(
  provider: object,
  resourceType: string,
  read: T,
  record: ReadRecord
): Promise<T> {
  if (!(provider instanceof CloudControlProvider)) return read;
  if (typeof read !== 'object' || read === null || Array.isArray(read)) return read;
  const missing = await keysMissingFromIncompleteRead(
    resourceType,
    read as Record<string, unknown>,
    {
      baseline: record.observedProperties,
      baselineFromCloudControl: record.provisionedBy === 'cc-api',
      properties: record.properties,
      explained: record.ccReadModelOmittedKeys,
    }
  );
  if (missing.length > 0) throw new IncompleteReadError(resourceType, missing);
  return read;
}
