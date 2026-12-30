import { canonicalizeRegion } from '../utils/aws-partition.js';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../types/resource.js';
import { clientRegionOf, type RegionedClient } from './resource-absence.js';

export interface CopyIdentitySendOptions {
  abortSignal?: AbortSignal;
}

/** Read only through a client in `expectedRegion`: another region's not-found proves nothing. */
export async function readCopyIdentityInRegion(
  client: RegionedClient,
  context: { expectedRegion: string; signal?: AbortSignal },
  read: (options: CopyIdentitySendOptions) => Promise<string | ResourceNotFound | undefined>,
  isNotFound: (error: unknown) => boolean
): Promise<string | ResourceNotFound | undefined> {
  const expected = canonicalizeRegion(context.expectedRegion.trim());
  if (!expected || (await clientRegionOf(client)) !== expected) return undefined;
  try {
    return await read(context.signal === undefined ? {} : { abortSignal: context.signal });
  } catch (error) {
    if (isNotFound(error)) return RESOURCE_NOT_FOUND;
    throw error;
  }
}
