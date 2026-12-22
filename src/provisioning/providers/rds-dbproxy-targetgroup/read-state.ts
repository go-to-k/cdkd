import type { RDSDBProxyTargetGroupProvider } from '../rds-dbproxy-targetgroup-provider.js';
import {
  DescribeDBProxyTargetGroupsCommand,
  ListTagsForResourceCommand,
  DBProxyNotFoundFault,
  DBProxyTargetGroupNotFoundFault,
  DBProxyTargetNotFoundFault,
} from '@aws-sdk/client-rds';
import { requireConfigString } from '../../config-shape.js';
import {
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
  type ResourceImportInput,
  type ResourceImportResult,
} from '../../../types/resource.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { type TargetListKind, readTargetLists, readProxyName } from './shared.js';

// eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
export async function importImpl(
  this: RDSDBProxyTargetGroupProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    return {
      physicalId: input.knownPhysicalId,
      attributes: {
        TargetGroupArn: input.knownPhysicalId,
        TargetGroupName: 'default',
      },
    };
  }
  return null;
}

export async function readCurrentState(
  this: RDSDBProxyTargetGroupProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  properties: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const dbProxyName = readProxyName(properties['DBProxyName']);
  const targetGroupName = requireConfigString(
    properties['TargetGroupName'],
    'default',
    'AWS::RDS::DBProxyTargetGroup TargetGroupName',
    { onUnusable: (message) => this.logger.warn(message) }
  );
  if (!dbProxyName) {
    return undefined;
  }

  const client = this.getClient();
  const groupGone = (error: unknown): boolean =>
    error instanceof DBProxyNotFoundFault ||
    (targetGroupName === 'default' && error instanceof DBProxyTargetGroupNotFoundFault);

  let connectionPoolConfig: Record<string, unknown> | undefined;
  try {
    const tgResp = await client.send(
      new DescribeDBProxyTargetGroupsCommand({
        DBProxyName: dbProxyName,
        TargetGroupName: targetGroupName,
      })
    );
    const tg = tgResp.TargetGroups?.[0];
    connectionPoolConfig = tg?.ConnectionPoolConfig as Record<string, unknown> | undefined;
  } catch (error) {
    if (groupGone(error)) return RESOURCE_NOT_FOUND;
    if (error instanceof DBProxyTargetGroupNotFoundFault) return undefined;
    throw error;
  }

  let live: Record<TargetListKind, string[]>;
  try {
    live = await this.readLiveTargets(dbProxyName, targetGroupName);
  } catch (error) {
    if (groupGone(error)) return RESOURCE_NOT_FOUND;
    if (
      error instanceof DBProxyTargetGroupNotFoundFault ||
      error instanceof DBProxyTargetNotFoundFault
    ) {
      return undefined;
    }
    throw error;
  }

  // RDS lowercases identifiers: report a case-insensitive match in the recorded spelling to avoid
  // phantom drift.
  const recorded = readTargetLists({
    DBClusterIdentifiers: properties['DBClusterIdentifiers'],
    DBInstanceIdentifiers: properties['DBInstanceIdentifiers'],
  }).lists;
  const inRecordedSpelling = (ids: string[], spellings: string[]): string[] => {
    const byKey = new Map(spellings.map((s) => [s.toLowerCase(), s]));
    return ids.map((id) => byKey.get(id.toLowerCase()) ?? id);
  };
  const result: Record<string, unknown> = {
    DBProxyName: dbProxyName,
    TargetGroupName: targetGroupName,
    DBClusterIdentifiers: inRecordedSpelling(
      live.DBClusterIdentifiers,
      recorded.DBClusterIdentifiers
    ),
    DBInstanceIdentifiers: inRecordedSpelling(
      live.DBInstanceIdentifiers,
      recorded.DBInstanceIdentifiers
    ),
  };
  if (connectionPoolConfig !== undefined) {
    result['ConnectionPoolConfigurationInfo'] = connectionPoolConfig;
  }
  try {
    const tagResp = await client.send(new ListTagsForResourceCommand({ ResourceName: physicalId }));
    result['Tags'] = normalizeAwsTagsToCfn(tagResp.TagList ?? []);
  } catch (error) {
    if (
      !(error instanceof DBProxyTargetGroupNotFoundFault) &&
      !(error instanceof DBProxyNotFoundFault)
    ) {
      throw error;
    }
    this.logger.debug(
      safeMsg`ListTagsForResource failed for ${physicalId}: ${describeAwsFailure(error).detail}`
    );
  }
  return result;
}
