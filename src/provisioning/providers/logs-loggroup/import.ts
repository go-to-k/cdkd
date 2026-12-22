import type { LogsLogGroupProvider } from '../logs-loggroup-provider.js';
import {
  DescribeLogGroupsCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudwatch-logs';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';
import { definedAttributes } from '../../attribute-map.js';
import { listedCreationTime, logGroupIdentityToken } from './shared.js';

export async function importImpl(
  this: LogsLogGroupProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'LogGroupName');
  if (explicit) {
    try {
      const resp = await this.logsClient.send(
        new DescribeLogGroupsCommand({ logGroupNamePrefix: explicit })
      );
      // One page is enough: the response is ASCII-sorted, so the exact name sorts first among the
      // names it prefixes.
      const found = resp.logGroups?.find((g) => g.logGroupName === explicit);
      if (!found) return null;
      const arn = found.logGroupArn;
      return {
        physicalId: explicit,
        attributes: definedAttributes({
          LogGroupIdentity:
            typeof arn === 'string' && arn !== ''
              ? logGroupIdentityToken({
                  arn,
                  creationTime: listedCreationTime(found.creationTime),
                  deletionProtectionEnabled: found.deletionProtectionEnabled === true,
                })
              : undefined,
        }),
      };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  // No aws:cdk:path tag walk: AWS rejects aws:-prefixed tag writes, so that tag never exists on a
  // real resource.
  return null;
}
