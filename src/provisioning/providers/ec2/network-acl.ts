import { coerceCfnBoolean, configBooleanRefusal } from '../../config-shape.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  CreateNetworkAclCommand,
  DeleteNetworkAclCommand,
  CreateNetworkAclEntryCommand,
  DeleteNetworkAclEntryCommand,
  ReplaceNetworkAclEntryCommand,
  ReplaceNetworkAclAssociationCommand,
  DescribeNetworkAclsCommand,
} from '@aws-sdk/client-ec2';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import {
  foreignHolderRefusal,
  ownAttemptLeft,
  stackRecordHoldingKey,
} from '../../foreign-create-holder.js';
import { getPriorAttempts } from '../../../deployment/prior-attempt-scope.js';
import {
  hasReplayMayCollide,
  isAmbiguousOutcomeError,
} from '../../../deployment/retryable-errors.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  compositeIdFormatMessage,
  compositeIdSkipResult,
  packCompositeId,
} from '../../composite-id.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { acquireIdempotencyToken } from '../idempotency-token.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type {
  CreateContext,
  RefuseCreateAfterReadsContext,
  UpdateContext,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { EC2_NETWORK_ACL_ENTRY_ID_FORMAT, networkAclEntryRuleParams } from './network-support.js';
import { isGoneAnswer } from './gone-answer.js';
import { acceptingOwnReplay } from '../ambiguous-create.js';
import type { EC2Provider } from '../ec2-provider.js';
import type { ResourceState } from '../../../types/state.js';
import {
  holderShown,
  otherSurvivingRecordsOfType,
  recordSurvivorMovedId,
} from '../../surviving-holders.js';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';

const ASSOCIATION_TYPE = 'AWS::EC2::SubnetNetworkAclAssociation';

/** Must make no AWS call: a destroy-then-create replacement runs it before deleting the old ACL. */
export function createNetworkAclPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { desiredTags: ReturnType<typeof refuseMalformedDesiredTags>; vpcId: string } {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const vpcId = properties['VpcId'] as string;
  if (!vpcId) {
    throw new ProvisioningError(
      `VpcId is required for NetworkAcl ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { desiredTags, vpcId };
}

export async function createNetworkAcl(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating NetworkAcl ${logicalId}`);
  const { desiredTags, vpcId } = this.createNetworkAclPreflight(
    logicalId,
    resourceType,
    properties
  );

  // Release the token only on success, so a retry reuses it and gets the same ACL.
  const networkAclToken = acquireIdempotencyToken({
    scope: 'CreateNetworkAcl',
    logicalId,
  });

  try {
    const { response, tagsApplied } = await this.sendTaggedCreate(
      logicalId,
      'network-acl',
      desiredTags,
      (TagSpecifications) =>
        this.ec2Client.send(
          new CreateNetworkAclCommand({
            VpcId: vpcId,
            ClientToken: networkAclToken.value,
            ...(TagSpecifications && { TagSpecifications }),
          })
        )
    );

    const networkAclId = response.NetworkAcl!.NetworkAclId!;

    if (!tagsApplied)
      await this.applyTags(
        networkAclId,
        desiredTags,
        logicalId,
        maskerOrIdentity(context?.maskSecrets)
      );

    this.logger.debug(`Successfully created NetworkAcl ${logicalId}: ${networkAclId}`);

    networkAclToken.release();
    return {
      physicalId: networkAclId,
      attributes: {
        Id: networkAclId,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create NetworkAcl ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function deleteNetworkAcl(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting NetworkAcl ${logicalId}: ${physicalId}`);

  try {
    await this.ec2Client.send(new DeleteNetworkAclCommand({ NetworkAclId: physicalId }));
    this.logger.debug(`Successfully deleted NetworkAcl ${logicalId}`);
  } catch (error) {
    if (isGoneAnswer(error, resourceType, physicalId)) {
      const clientRegion = await this.ec2Client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`NetworkAcl ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete NetworkAcl ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/** Must make no AWS call: a destroy-then-create replacement runs it before deleting the old entry. */
export function createNetworkAclEntryPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { networkAclId: string; ruleNumber: number; egress: boolean; physicalId: string } {
  const networkAclId = properties['NetworkAclId'] as string;
  const ruleNumber = properties['RuleNumber'] as number;
  const protocol = properties['Protocol'] as number;
  const ruleAction = properties['RuleAction'] as string;
  const egressRefusal = configBooleanRefusal(properties, 'Egress', resourceType);
  if (egressRefusal !== undefined) {
    throw markNonRetryable(
      new ProvisioningError(
        `${egressRefusal}. The entry ${logicalId} was not created.`,
        resourceType,
        logicalId
      )
    );
  }
  const egress = coerceCfnBoolean(properties['Egress']) ?? false;

  if (!networkAclId || ruleNumber === undefined || protocol === undefined || !ruleAction) {
    throw new ProvisioningError(
      `NetworkAclId, RuleNumber, Protocol, and RuleAction are required for NetworkAclEntry ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  // Compute before the AWS call, so a refusal cannot leave a created entry without a state record.
  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: 'networkAclId', value: networkAclId },
      { name: 'ruleNumber', value: ruleNumber },
      { name: 'egress', value: egress },
    ],
    {
      // Pass the masker unconditionally: the refusal quotes the offending segment value.
      maskSecrets: context?.maskSecrets,
      ...(context?.replayingState === true && {
        onRefusal: (message: string) => this.logger.warn(message),
      }),
    }
  );
  return { networkAclId, ruleNumber, egress, physicalId };
}

export async function createNetworkAclEntry(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating NetworkAclEntry ${logicalId}`);

  const { networkAclId, ruleNumber, egress, physicalId } = this.createNetworkAclEntryPreflight(
    logicalId,
    resourceType,
    properties,
    context
  );

  try {
    await this.ec2Client.send(
      new CreateNetworkAclEntryCommand({
        NetworkAclId: networkAclId,
        RuleNumber: ruleNumber,
        Egress: egress,
        ...networkAclEntryRuleParams(properties),
      })
    );

    this.logger.debug(`Successfully created NetworkAclEntry ${logicalId}: ${physicalId}`);

    return {
      physicalId,
      attributes: {},
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create NetworkAclEntry ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function deleteNetworkAclEntry(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(`Deleting NetworkAclEntry ${logicalId}: ${physicalId}`);

  const parts = physicalId.split('|');
  // Old records hold `True`; skip a non-boolean egress segment, since guessing could delete the
  // ingress rule of that number.
  const egress = coerceCfnBoolean(parts[2]);
  if (parts.length < 3 || egress === undefined) {
    this.logger.warn(
      compositeIdFormatMessage(EC2_NETWORK_ACL_ENTRY_ID_FORMAT, logicalId, physicalId, {
        skipping: true,
        context,
      })
    );
    return compositeIdSkipResult();
  }
  const networkAclId = parts[0]!;
  const ruleNumber = parseInt(parts[1]!, 10);

  try {
    await this.ec2Client.send(
      new DeleteNetworkAclEntryCommand({
        NetworkAclId: networkAclId,
        RuleNumber: ruleNumber,
        Egress: egress,
      })
    );
    this.logger.debug(`Successfully deleted NetworkAclEntry ${logicalId}`);
  } catch (error) {
    if (isGoneAnswer(error, resourceType, physicalId)) {
      const clientRegion = await this.ec2Client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`NetworkAclEntry ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete NetworkAclEntry ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function updateNetworkAclEntry(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  if (JSON.stringify(properties) === JSON.stringify(previousProperties)) {
    return { physicalId, wasReplaced: false };
  }

  const networkAclId = properties['NetworkAclId'];
  const ruleNumber = properties['RuleNumber'];
  const egressRefusal = configBooleanRefusal(properties, 'Egress', resourceType);
  if (egressRefusal !== undefined) {
    throw markNonRetryable(
      new ProvisioningError(
        `${egressRefusal}. The entry ${logicalId} was not updated.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const egress = coerceCfnBoolean(properties['Egress']) ?? false;
  const parts = physicalId.split('|');
  if (parts.length !== 3) {
    throw new ProvisioningError(
      compositeIdFormatMessage(EC2_NETWORK_ACL_ENTRY_ID_FORMAT, logicalId, physicalId),
      resourceType,
      logicalId,
      physicalId
    );
  }
  if (
    typeof networkAclId !== 'string' ||
    ruleNumber === undefined ||
    parts[0] !== networkAclId ||
    parts[1] !== String(ruleNumber) ||
    coerceCfnBoolean(parts[2]) !== egress
  ) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      `NetworkAclId, RuleNumber and Egress identify the entry and are createOnly; a change to any of them requires a new entry. Re-deploy with ${deployReplaceCommand()}, or destroy + redeploy`
    );
  }

  if (properties['Protocol'] == null || !properties['RuleAction']) {
    throw new ProvisioningError(
      `Protocol and RuleAction are required for NetworkAclEntry ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  // A drift --revert bag holds both Icmp and IcmpTypeCode but overlays only the recorded one: send
  // the key that changed.
  const preferLegacyIcmp =
    properties['Icmp'] !== undefined &&
    properties['IcmpTypeCode'] !== undefined &&
    JSON.stringify(properties['Icmp']) === JSON.stringify(previousProperties['Icmp']) &&
    JSON.stringify(properties['IcmpTypeCode']) !==
      JSON.stringify(previousProperties['IcmpTypeCode']);

  // A drift --revert bag can hold both CIDR keys, which AWS rejects: send the changed one. A
  // template naming both stays refused.
  const ruleParams = networkAclEntryRuleParams(properties, preferLegacyIcmp);
  if (
    context?.desiredFromAwsReadback === true &&
    ruleParams.CidrBlock !== undefined &&
    ruleParams.Ipv6CidrBlock !== undefined
  ) {
    const v4Changed = properties['CidrBlock'] !== previousProperties['CidrBlock'];
    const v6Changed = properties['Ipv6CidrBlock'] !== previousProperties['Ipv6CidrBlock'];
    if (v4Changed && !v6Changed) ruleParams.Ipv6CidrBlock = undefined;
    else if (v6Changed && !v4Changed) ruleParams.CidrBlock = undefined;
  }

  try {
    await this.ec2Client.send(
      new ReplaceNetworkAclEntryCommand({
        NetworkAclId: networkAclId,
        RuleNumber: parseInt(parts[1]!, 10),
        Egress: coerceCfnBoolean(parts[2]) === true,
        ...ruleParams,
      })
    );
    this.logger.debug(safeMsg`Successfully replaced NetworkAclEntry ${logicalId} in place`);
    return { physicalId, wasReplaced: false };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update NetworkAclEntry ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/**
 * Must make no AWS call: a destroy-then-create replacement runs it before deleting the old
 * association.
 */
export function createSubnetNetworkAclAssociationPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { networkAclId: string; subnetId: string } {
  const networkAclId = properties['NetworkAclId'] as string;
  const subnetId = properties['SubnetId'] as string;

  if (!networkAclId || !subnetId) {
    throw new ProvisioningError(
      `NetworkAclId and SubnetId are required for SubnetNetworkAclAssociation ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { networkAclId, subnetId };
}

export async function createSubnetNetworkAclAssociation(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating SubnetNetworkAclAssociation ${logicalId}`);

  const { networkAclId, subnetId } = this.createSubnetNetworkAclAssociationPreflight(
    logicalId,
    resourceType,
    properties
  );

  const associate = async (): Promise<string> => {
    const currentAssociationId = await refuseForeignSubnetAssociation.call(
      this,
      logicalId,
      resourceType,
      networkAclId,
      subnetId,
      context
    );

    if (!currentAssociationId) {
      throw new ProvisioningError(
        `No current NACL association found for subnet ${subnetId}`,
        resourceType,
        logicalId
      );
    }

    const createClient = await this.getCreateClient();
    try {
      const response = await createClient.send(
        new ReplaceNetworkAclAssociationCommand({
          AssociationId: currentAssociationId,
          NetworkAclId: networkAclId,
        })
      );
      return response.NewAssociationId!;
    } catch (error) {
      // An ambiguous failure may have moved the subnet to an association of another id, and the
      // next attempt must take it back.
      if (isAmbiguousOutcomeError(error) || hasReplayMayCollide(error)) {
        getPriorAttempts(logicalId)?.notePossiblyLanded();
      }
      throw error;
    }
  };
  try {
    const newAssociationId = await associate().catch((error: unknown) => {
      // The SDK's own repeat after a lost answer names the association the first send replaced:
      // read the subnet's association again.
      if (!hasReplayMayCollide(error) || !isGoneAnswer(error, resourceType, subnetId)) throw error;
      return associate();
    });
    this.logger.debug(
      `Successfully created SubnetNetworkAclAssociation ${logicalId}: ${newAssociationId}`
    );

    return {
      physicalId: newAssociationId,
      attributes: {
        AssociationId: newAssociationId,
      },
    };
  } catch (error) {
    throw wrapAssociationCreateError(this, context, error, logicalId, resourceType);
  }
}

export async function refuseSubnetNetworkAclAssociationAfterReads(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: RefuseCreateAfterReadsContext
): Promise<void> {
  const { networkAclId, subnetId } = this.createSubnetNetworkAclAssociationPreflight(
    logicalId,
    resourceType,
    properties
  );
  try {
    await refuseForeignSubnetAssociation.call(
      this,
      logicalId,
      resourceType,
      networkAclId,
      subnetId,
      context,
      // Pass the replaced id only for the same type: after a Type change it could name any object.
      context?.replacedResourceType === resourceType ? context?.replacedPhysicalId : undefined
    );
  } catch (error) {
    throw wrapAssociationCreateError(this, context, error, logicalId, resourceType);
  }
}

/** The association that says which network ACL the subnet is on now. */
async function subnetAssociation(
  provider: EC2Provider,
  subnetId: string
): Promise<
  { associationId: string | undefined; aclId: string | undefined; isDefault: boolean } | undefined
> {
  const response = await provider.ec2Client.send(
    new DescribeNetworkAclsCommand({
      Filters: [{ Name: 'association.subnet-id', Values: [subnetId] }],
    })
  );
  for (const acl of response.NetworkAcls ?? []) {
    const held = acl.Associations?.find((a) => a.SubnetId === subnetId);
    if (held) {
      return {
        associationId: held.NetworkAclAssociationId,
        aclId: acl.NetworkAclId,
        isDefault: acl.IsDefault === true,
      };
    }
  }
  return undefined;
}

async function refuseForeignSubnetAssociation(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  networkAclId: string,
  subnetId: string,
  context: CreateContext | undefined,
  replaced?: string
): Promise<string | undefined> {
  const current = await subnetAssociation(this, subnetId);
  const currentAssociationId = current?.associationId;

  if (current && currentAssociationId && !current.isDefault) {
    const heldAssociation = currentAssociationId;
    if (heldAssociation === replaced) return currentAssociationId;
    const sibling = stackRecordHoldingKey(
      context?.replayingState === true,
      // Match by association id alone: a record naming this subnet may hold an association that
      // has since moved.
      (write) => write.resourceType === resourceType && write.physicalId === heldAssociation
    );
    const own =
      sibling === undefined &&
      current.aclId === networkAclId &&
      (await ownAttemptLeft(logicalId, heldAssociation));
    if (sibling === undefined && !own) {
      throw foreignHolderRefusal(
        maskerOrIdentity(context?.maskSecrets)(
          `Failed to create SubnetNetworkAclAssociation ${logicalId}: Subnet ${subnetId} is ` +
            `already associated with network ACL ${current.aclId ?? '(unknown)'} ` +
            `(${heldAssociation}), not its VPC's default. Nothing was sent: this stack does not ` +
            `own that association, and replacing it would move the subnet off that network ACL. ` +
            `Associate the subnet back with its VPC's default network ACL first if that ` +
            `association is no longer used.`
        ),
        resourceType,
        logicalId
      );
    }
  }
  return currentAssociationId;
}

function wrapAssociationCreateError(
  provider: EC2Provider,
  context: CreateContext | undefined,
  error: unknown,
  logicalId: string,
  resourceType: string
): Error {
  if (error instanceof ProvisioningError) return error;
  const cause = error instanceof Error ? error : undefined;
  return provider.wrapCaughtError(
    maskerOrIdentity(context?.maskSecrets),
    error,
    (text) =>
      new ProvisioningError(
        `Failed to create SubnetNetworkAclAssociation ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        undefined,
        cause
      )
  );
}

/**
 * Describe is eventually consistent: only AWS refusing the replace as not found proves the
 * association gone.
 */
export async function deleteSubnetNetworkAclAssociation(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(safeMsg`Deleting SubnetNetworkAclAssociation ${logicalId}: ${physicalId}`);

  const gone = async (): Promise<void> => {
    const clientRegion = await this.ec2Client.config.region();
    assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
    this.logger.debug(
      safeMsg`SubnetNetworkAclAssociation ${physicalId} does not exist, skipping deletion`
    );
  };

  const subnetId = properties?.['SubnetId'];
  const recordedAclId = properties?.['NetworkAclId'];
  try {
    // A renamed construct leaves two records of one subnet association: restore the survivor's
    // ACL, never the default one.
    const holder =
      typeof subnetId === 'string' && subnetId !== ''
        ? otherSurvivingRecordsOfType(resourceType, logicalId).find(
            ([, record]) => record.properties?.['SubnetId'] === subnetId
          )
        : undefined;
    if (holder !== undefined) {
      await settleHeldSubnetAssociation.call(
        this,
        logicalId,
        physicalId,
        subnetId as string,
        recordedAclId,
        holder
      );
      return;
    }

    const current = await this.ec2Client.send(
      new DescribeNetworkAclsCommand({
        Filters: [{ Name: 'association.association-id', Values: [physicalId] }],
      })
    );
    let acl = (current.NetworkAcls ?? []).find((nacl) =>
      (nacl.Associations ?? []).some((assoc) => assoc.NetworkAclAssociationId === physicalId)
    );
    if (acl?.IsDefault) {
      this.logger.debug(
        safeMsg`SubnetNetworkAclAssociation ${logicalId} is already on the default network ACL`
      );
      return;
    }
    if (!acl && typeof recordedAclId === 'string' && recordedAclId !== '') {
      try {
        const recorded = await this.ec2Client.send(
          new DescribeNetworkAclsCommand({ NetworkAclIds: [recordedAclId] })
        );
        acl = recorded.NetworkAcls?.[0];
      } catch (error) {
        // An ACL cannot be deleted while a subnet is associated with it.
        if (!isGoneAnswer(error, 'AWS::EC2::NetworkAcl', recordedAclId)) throw error;
      }
    }
    if (!acl?.VpcId) {
      await gone();
      return;
    }

    const defaults = await this.ec2Client.send(
      new DescribeNetworkAclsCommand({
        Filters: [
          { Name: 'vpc-id', Values: [acl.VpcId] },
          { Name: 'default', Values: ['true'] },
        ],
      })
    );
    const defaultAclId = defaults.NetworkAcls?.[0]?.NetworkAclId;
    if (!defaultAclId) {
      throw new ProvisioningError(
        `Failed to delete SubnetNetworkAclAssociation ${logicalId}: VPC ${acl.VpcId} has no default network ACL to return the subnet to`,
        resourceType,
        logicalId,
        physicalId
      );
    }

    await this.ec2Client.send(
      new ReplaceNetworkAclAssociationCommand({
        AssociationId: physicalId,
        NetworkAclId: defaultAclId,
      })
    );
    this.logger.debug(
      safeMsg`Successfully deleted SubnetNetworkAclAssociation ${logicalId} (subnet back on ${defaultAclId})`
    );
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    if (isGoneAnswer(error, resourceType, physicalId)) {
      await gone();
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete SubnetNetworkAclAssociation ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export const networkAclMethods = {
  createNetworkAclPreflight,
  createNetworkAclEntryPreflight,
  createSubnetNetworkAclAssociationPreflight,
  createNetworkAcl,
  deleteNetworkAcl,
  createNetworkAclEntry,
  deleteNetworkAclEntry,
  updateNetworkAclEntry,
  createSubnetNetworkAclAssociation,
  refuseSubnetNetworkAclAssociationAfterReads,
  deleteSubnetNetworkAclAssociation,
};

/**
 * A replace to another ACL mints a new association id (same ACL keeps it), so repoint the holder's
 * record.
 */
async function settleHeldSubnetAssociation(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  subnetId: string,
  recordedAclId: unknown,
  holder: readonly [string, ResourceState]
): Promise<void> {
  const [holderId, record] = holder;
  const holderAcl = record.properties?.['NetworkAclId'];
  if (typeof holderAcl !== 'string' || !holderAcl.startsWith('acl-')) {
    this.logger.warn(
      safeMsg`SubnetNetworkAclAssociation ${logicalId}: ${holderShown(holderId)} also associates subnet ${subnetId}, but its recorded NetworkAclId is not usable, so the subnet was left on its network ACL: associate it with the ACL this stack declares by hand.`
    );
    return;
  }
  if (
    record.physicalId === physicalId ||
    (holderAcl === recordedAclId && getStackRecords()?.writtenFreshThisRun?.(holderId) === true)
  ) {
    this.logger.info(
      safeMsg`SubnetNetworkAclAssociation ${logicalId}: ${holderShown(holderId)} also associates subnet ${subnetId} with ${holderAcl}, so it was left there`
    );
    return;
  }
  let madeByLostAnswer: string | undefined;
  const response = await acceptingOwnReplay(
    new ReplaceNetworkAclAssociationCommand({ AssociationId: physicalId, NetworkAclId: holderAcl }),
    (command) => this.ec2Client.send(command),
    async (error) => {
      if (!isGoneAnswer(error, ASSOCIATION_TYPE, physicalId)) return false;
      const now = await subnetAssociation(this, subnetId).catch(() => undefined);
      if (now?.aclId === holderAcl) madeByLostAnswer = now.associationId;
      return madeByLostAnswer !== undefined;
    }
  );
  const minted = response?.NewAssociationId ?? madeByLostAnswer;
  const moved =
    typeof minted === 'string' &&
    minted !== '' &&
    recordSurvivorMovedId(holderId, minted, { AssociationId: minted });
  this.logger.info(
    safeMsg`SubnetNetworkAclAssociation ${logicalId}: ${holderShown(holderId)} also associates subnet ${subnetId}, so the subnet was moved to ${holderAcl}, which ${holderId} declares` +
      (moved ? safeMsg`, and ${holderId} now records the association` : '')
  );
}
