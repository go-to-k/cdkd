import {
  CreateDBSubnetGroupCommand,
  DeleteDBSubnetGroupCommand,
  DescribeDBSubnetGroupsCommand,
  ModifyDBSubnetGroupCommand,
} from '@aws-sdk/client-rds';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { generatedNameFor } from '../../resource-name.js';
import { storedName } from '../../stored-name.js';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import type { RDSProvider } from '../rds-provider.js';

export function subnetGroupCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { tags: ReturnType<typeof refuseMalformedDesiredTags> } {
  return { tags: refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId) };
}

export async function createDBSubnetGroup(
  this: RDSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating DBSubnetGroup ${logicalId}`);
  const { tags } = subnetGroupCreatePreflight(logicalId, resourceType, properties);

  const dbSubnetGroupName = storedName(
    'AWS::RDS::DBSubnetGroup',
    (properties['DBSubnetGroupName'] as string | undefined) ||
      generatedNameFor('AWS::RDS::DBSubnetGroup', logicalId)
  );

  try {
    const created = await this.getCreateClient().send(
      new CreateDBSubnetGroupCommand({
        DBSubnetGroupName: dbSubnetGroupName,
        DBSubnetGroupDescription:
          (properties['DBSubnetGroupDescription'] as string) || `Subnet group for ${logicalId}`,
        SubnetIds: properties['SubnetIds'] as string[],
        ...(tags.length > 0 && { Tags: tags }),
      })
    );

    this.logger.debug(`Successfully created DBSubnetGroup ${logicalId}: ${dbSubnetGroupName}`);

    // Fn::GetAtt reads cached attributes, not getAttribute(), so record DBSubnetGroupArn here.
    const dbSubnetGroupArn = created.DBSubnetGroup?.DBSubnetGroupArn;

    return {
      physicalId: dbSubnetGroupName,
      attributes: {
        DBSubnetGroupName: dbSubnetGroupName,
        // Spread conditionally: an undefined-valued key survives structuredClone into state.
        ...(dbSubnetGroupArn !== undefined && { DBSubnetGroupArn: dbSubnetGroupArn }),
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create DBSubnetGroup ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          dbSubnetGroupName,
          cause
        )
    );
  }
}

export async function updateDBSubnetGroup(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  mask: ((text: string) => string) | undefined
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating DBSubnetGroup ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  try {
    // Skip an empty SubnetIds (readCurrentState can emit []): AWS rejects it.
    const subnetIds = properties['SubnetIds'] as string[] | undefined;
    const sendSubnetIds = subnetIds !== undefined && subnetIds.length > 0;
    // AWS accepts ModifyDBSubnetGroup without SubnetIds although the SDK type requires it.
    const modifyInput = {
      DBSubnetGroupName: physicalId,
      DBSubnetGroupDescription: properties['DBSubnetGroupDescription'] as string | undefined,
      ...(sendSubnetIds && { SubnetIds: subnetIds }),
    } as ConstructorParameters<typeof ModifyDBSubnetGroupCommand>[0];
    await this.getClient().send(new ModifyDBSubnetGroupCommand(modifyInput));

    const desc = await this.getClient().send(
      new DescribeDBSubnetGroupsCommand({ DBSubnetGroupName: physicalId })
    );
    const arn = desc.DBSubnetGroups?.[0]?.DBSubnetGroupArn;
    if (arn) {
      await this.applyTagDiff(
        arn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags']
      );
    }

    this.logger.debug(`Successfully updated DBSubnetGroup ${logicalId}`);

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        DBSubnetGroupName: physicalId,
        // Re-report the ARN: update attributes replace the recorded ones rather than merging.
        ...(arn !== undefined && { DBSubnetGroupArn: arn }),
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update DBSubnetGroup ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteDBSubnetGroup(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting DBSubnetGroup ${logicalId}: ${physicalId}`);

  try {
    await this.getClient().send(
      new DeleteDBSubnetGroupCommand({
        DBSubnetGroupName: physicalId,
      })
    );
    this.logger.debug(`Successfully deleted DBSubnetGroup ${logicalId}`);
  } catch (error) {
    if (this.isNotFoundError(error, 'DBSubnetGroupNotFoundFault')) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`DBSubnetGroup ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete DBSubnetGroup ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function readCurrentStateDBSubnetGroup(
  this: RDSProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let resp: {
    DBSubnetGroups?: Array<{
      DBSubnetGroupName?: string;
      DBSubnetGroupArn?: string;
      DBSubnetGroupDescription?: string;
      Subnets?: Array<{ SubnetIdentifier?: string }>;
    }>;
  };
  try {
    resp = (await this.getClient().send(
      new DescribeDBSubnetGroupsCommand({ DBSubnetGroupName: physicalId })
    )) as unknown as typeof resp;
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name === 'DBSubnetGroupNotFoundFault')
      return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err, 'DBSubnetGroupNotFoundFault')) return undefined;
    throw err;
  }
  const sg = resp.DBSubnetGroups?.[0];
  if (!sg) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (sg.DBSubnetGroupName !== undefined) result['DBSubnetGroupName'] = sg.DBSubnetGroupName;
  if (sg.DBSubnetGroupDescription !== undefined) {
    result['DBSubnetGroupDescription'] = sg.DBSubnetGroupDescription;
  }
  result['SubnetIds'] = (sg.Subnets ?? [])
    .map((s) => s.SubnetIdentifier)
    .filter((id): id is string => !!id);
  if (sg.DBSubnetGroupArn) await this.attachTags(result, sg.DBSubnetGroupArn);
  return result;
}

export async function importDBSubnetGroup(
  this: RDSProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'DBSubnetGroupName');
  if (explicit) {
    try {
      const desc = await this.getClient().send(
        new DescribeDBSubnetGroupsCommand({ DBSubnetGroupName: explicit })
      );
      const arn = desc.DBSubnetGroups?.[0]?.DBSubnetGroupArn;
      return {
        physicalId: explicit,
        attributes: { ...(arn !== undefined && { DBSubnetGroupArn: arn }) },
      };
    } catch (err) {
      if ((err as { name?: string }).name === 'DBSubnetGroupNotFoundFault') return null;
      throw err;
    }
  }
  return null;
}
