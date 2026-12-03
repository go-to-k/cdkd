import type { KMSProvider } from '../kms-provider.js';
import type { CreateContext } from '../../../types/resource.js';
import { aliasCreatePreflight, keyCreatePreflight } from './shared.js';

/**
 * `create()`'s pre-flight for the type at hand, run before a destroy-then-create
 * replacement's delete (go-to-k/cdkd#7627): the same per-type checks
 * `createKey()` / `createAlias()` run before their first AWS call.
 */
export function createPreflight(
  this: KMSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): void {
  if (resourceType === 'AWS::KMS::Key') keyCreatePreflight(logicalId, resourceType, properties);
  if (resourceType === 'AWS::KMS::Alias') aliasCreatePreflight(logicalId, resourceType, properties);
}
