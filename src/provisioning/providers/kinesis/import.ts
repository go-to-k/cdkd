import type { KinesisStreamProvider } from '../kinesis-provider.js';
import { DescribeStreamSummaryCommand, ResourceNotFoundException } from '@aws-sdk/client-kinesis';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import { streamAttributes } from './attributes.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';

export async function importImpl(
  this: KinesisStreamProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'Name');
  if (explicit) {
    try {
      const response = await this.getClient().send(
        new DescribeStreamSummaryCommand({ StreamName: explicit })
      );
      return {
        physicalId: explicit,
        attributes: streamAttributes(response.StreamDescriptionSummary),
      };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag lookup: AWS rejects `aws:` tag writes, so the tag never exists on a real
  // resource.
  return null;
}
