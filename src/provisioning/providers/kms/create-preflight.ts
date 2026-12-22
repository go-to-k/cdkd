import type { KMSProvider } from '../kms-provider.js';
import type { CreateContext } from '../../../types/resource.js';
import { aliasCreatePreflight, keyCreatePreflight } from './shared.js';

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
