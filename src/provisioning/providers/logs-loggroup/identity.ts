import type { LogsLogGroupProvider } from '../logs-loggroup-provider.js';
import {
  DescribeLogGroupsCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudwatch-logs';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import {
  type ResourceNotFound,
  type ResourceIdentityVerdict,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import { ambientRegion } from '../../../utils/stack-aws-scope.js';
import { definedAttributes } from '../../attribute-map.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  LOG_GROUP_TYPE,
  isLogGroupName,
  listedCreationTime,
  logGroupIdentityToken,
  type LogGroupIdentityRead,
} from './shared.js';

export async function isSameResource(
  this: LogsLogGroupProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (resourceType !== LOG_GROUP_TYPE) return 'unknown';
  if (!isLogGroupName(journaledPhysicalId) || !isLogGroupName(record.physicalId)) {
    return 'unknown';
  }
  if (journaledPhysicalId === record.physicalId) return 'same';
  if (journaledPhysicalId.toLowerCase() === record.physicalId.toLowerCase()) return 'unknown';
  const clientRegion = await this.logsClient.config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordGroup = await this.readIdentityIfExists(record.physicalId);
  if (recordGroup === undefined) return 'unknown';
  const journaledGroup = await this.readIdentityIfExists(journaledPhysicalId);
  if (journaledGroup === undefined) return 'different';
  return journaledGroup.arn === recordGroup.arn ? 'same' : 'different';
}

/**
 * The ARN is built from the name, so a re-created group repeats it; only creationTime tells the
 * two apart.
 */
export async function resourceIdentity(
  this: LogsLogGroupProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== LOG_GROUP_TYPE || !isLogGroupName(physicalId)) return undefined;
  const clientRegion = await this.logsClient.config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  const group = await this.readIdentityIfExists(physicalId);
  if (group === undefined) return RESOURCE_NOT_FOUND;
  return logGroupIdentityToken(group);
}

export async function createdAttributes(
  this: LogsLogGroupProvider,
  name: string
): Promise<Record<string, unknown>> {
  let group: LogGroupIdentityRead | undefined;
  try {
    group = await this.readIdentityIfExists(name);
  } catch (error) {
    this.logger.debug(
      safeMsg`Could not read log group identity after writing it: ${describeAwsFailure(error).summary}`
    );
  }
  const listedArn = group === undefined ? undefined : `${group.arn}:*`;
  const arn =
    listedArn !== undefined && listedArn.endsWith(`:log-group:${name}:*`)
      ? listedArn
      : await this.buildArn(name);
  return {
    Arn: arn,
    ...definedAttributes({
      LogGroupIdentity:
        group !== undefined && listedArn === arn ? logGroupIdentityToken(group) : undefined,
    }),
  };
}

export async function readIdentityIfExists(
  this: LogsLogGroupProvider,
  name: string
): Promise<LogGroupIdentityRead | undefined> {
  let found;
  try {
    const response = await this.logsClient.send(
      new DescribeLogGroupsCommand({ logGroupNamePrefix: name })
    );
    found = response.logGroups?.find((g) => g.logGroupName === name);
    if (found === undefined && response.nextToken) {
      throw new Error(
        'CloudWatch Logs did not list the log group on a first page that has more pages'
      );
    }
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return undefined;
    throw error;
  }
  if (found === undefined) return undefined;
  const arn = found.logGroupArn;
  if (typeof arn !== 'string' || arn === '') {
    throw new Error('CloudWatch Logs returned no logGroupArn');
  }
  return {
    arn,
    creationTime: listedCreationTime(found.creationTime),
    deletionProtectionEnabled: found.deletionProtectionEnabled === true,
  };
}

export async function buildArn(this: LogsLogGroupProvider, logGroupName: string): Promise<string> {
  try {
    const identity = await this.stsClient.send(new GetCallerIdentityCommand({}));
    const accountId = identity.Account;
    const region = (await this.logsClient.config.region()) || ambientRegion() || 'us-east-1';
    const { partition } = derivePartitionAndUrlSuffix(region);
    return `arn:${partition}:logs:${region}:${accountId}:log-group:${logGroupName}:*`;
  } catch {
    const { partition } = derivePartitionAndUrlSuffix(ambientRegion() ?? '');
    return `arn:${partition}:logs:unknown:unknown:log-group:${logGroupName}:*`;
  }
}
