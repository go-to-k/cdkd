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
import { isAmbiguousOutcomeError } from '../../../deployment/retryable-errors.js';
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
import type { EC2Provider } from '../ec2-provider.js';
import type { ResourceState } from '../../../types/state.js';
import { otherSurvivingRecordsOfType, recordSurvivorMovedId } from '../../surviving-holders.js';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';

// ─── AWS::EC2::NetworkAcl ────────────────────────────────────────

/**
 * `createNetworkAcl`'s pre-flight: every check it makes on the bag before any
 * AWS call. It makes no call, so a destroy-then-create replacement runs it
 * before deleting the old ACL (`refuseCreate`, go-to-k/cdkd#7627).
 */
export function createNetworkAclPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { desiredTags: ReturnType<typeof refuseMalformedDesiredTags>; vpcId: string } {
  // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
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

  // Issue #2039: a replayed create would leave an unstated network ACL
  // behind. Same release rule as the NAT gateway above.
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

    // Apply tags the create did not carry (go-to-k/cdkd#4971)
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
    if (this.isNotFoundError(error)) {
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

// ─── AWS::EC2::NetworkAclEntry ─────────────────────────────────────

/**
 * `createNetworkAclEntry`'s pre-flight: every check it makes on the bag before
 * any AWS call, and the reads the create then uses. It makes no call, so a
 * destroy-then-create replacement runs it before deleting the old entry
 * (`refuseCreate`, go-to-k/cdkd#7627).
 */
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
  // go-to-k/cdkd#8016: read as CloudFormation reads it (`'True'` is `true`);
  // a value that is no boolean is refused, never defaulted to an ingress rule.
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

  // No segment here is pipe-capable — an AWS-generated `acl-...`, a number
  // and a boolean — so this is uniform defense-in-depth (issue #1672).
  // Computed before the AWS call so a refusal cannot leave an entry AWS has
  // already created without a state record.
  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: 'networkAclId', value: networkAclId },
      { name: 'ruleNumber', value: ruleNumber },
      { name: 'egress', value: egress },
    ],
    {
      // Issue #2176: the refusal QUOTES the offending segment value, on the
      // thrown arm (durable) and the warn arm (terminal) alike, so the masker
      // goes through unconditionally -- it is absent on the paths that have no
      // context, where it degrades to identity.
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
  // go-to-k/cdkd#8016: an older cdkd packed the template's spelling (`True`),
  // read as CloudFormation reads it; a segment that is no boolean names no
  // entry, and is skipped rather than guessed (it would delete the INGRESS
  // rule of that number).
  const egress = coerceCfnBoolean(parts[2]);
  if (parts.length < 3 || egress === undefined) {
    this.logger.warn(
      compositeIdFormatMessage(EC2_NETWORK_ACL_ENTRY_ID_FORMAT, logicalId, physicalId, {
        skipping: true,
        context,
      })
    );
    // Issue #1752: report the SKIP rather than returning void — a bare
    // `return` was counted as a successful delete by the destroy summary.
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
    if (this.isNotFoundError(error)) {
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

/**
 * Issue #5070: `NetworkAclId`, `RuleNumber` and `Egress` are createOnly and
 * name the entry; every other property (`RuleAction`, `Protocol`,
 * `CidrBlock`, `Ipv6CidrBlock`, `PortRange`, `Icmp`) is "Update requires: No
 * interruption" in CloudFormation, which EC2 serves with the single atomic
 * `ReplaceNetworkAclEntry`. A delete + create (the `--replace` remedy the
 * old refusal pointed at) leaves the rule number absent between the two
 * calls, so traffic falls through to the next rule for the window.
 */
export async function updateNetworkAclEntry(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  // No-op short-circuit: a `cdkd drift --revert` round-trip can call
  // update() with new == old when only sibling resources drifted.
  if (JSON.stringify(properties) === JSON.stringify(previousProperties)) {
    return { physicalId, wasReplaced: false };
  }

  // The identity check decides the arm, not the createOnly premise: the
  // engine replaces on a changed key, so a bag naming a different entry
  // than the physical id should not reach here, and is refused as before
  // rather than rewriting some other rule number in place.
  const networkAclId = properties['NetworkAclId'];
  const ruleNumber = properties['RuleNumber'];
  // go-to-k/cdkd#8016: `'True'` names the same entry as `true`; a value that
  // is no boolean (`null`, `'yes'`) is refused as the create refuses it.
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

  // `networkAclEntryRuleParams` prefers `Icmp` over the legacy
  // `IcmpTypeCode`. A `drift --revert` bag carries both (the readback emits
  // both names) but overlays only the key the state record holds, so for a
  // pre-#613 record the recorded ICMP is in `IcmpTypeCode` while `Icmp`
  // still holds the drifted AWS value: send the key that changed.
  const preferLegacyIcmp =
    properties['Icmp'] !== undefined &&
    properties['IcmpTypeCode'] !== undefined &&
    JSON.stringify(properties['Icmp']) === JSON.stringify(previousProperties['Icmp']) &&
    JSON.stringify(properties['IcmpTypeCode']) !==
      JSON.stringify(previousProperties['IcmpTypeCode']);

  // The same overlay can leave both CIDR keys set when the entry's address
  // family changed out-of-band (state recorded `CidrBlock`, AWS now holds
  // `Ipv6CidrBlock`), and AWS rejects a rule naming both: send the key that
  // changed and drop the AWS-side one. Only for the readback bag — a
  // template naming both is the user's to fix, so AWS's refusal stands.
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

// ─── AWS::EC2::SubnetNetworkAclAssociation ─────────────────────────

/**
 * `createSubnetNetworkAclAssociation`'s pre-flight: every check it makes on
 * the bag before any AWS call. It makes no call, so a destroy-then-create
 * replacement runs it before deleting the old association (`refuseCreate`,
 * go-to-k/cdkd#7627).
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

  // go-to-k/cdkd#7433: set once the replace is sent; a failure with no
  // definite answer may have moved the subnet, so the engine retry takes the
  // association back instead of refusing it as another owner's.
  let replaceSent = false;
  try {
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

    // Replace the association
    replaceSent = true;
    const response = await this.ec2Client.send(
      new ReplaceNetworkAclAssociationCommand({
        AssociationId: currentAssociationId,
        NetworkAclId: networkAclId,
      })
    );

    const newAssociationId = response.NewAssociationId!;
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
    if (replaceSent && isAmbiguousOutcomeError(error)) {
      getPriorAttempts(logicalId)?.notePossiblyLanded();
    }
    throw wrapAssociationCreateError(this, context, error, logicalId, resourceType);
  }
}

/**
 * `createSubnetNetworkAclAssociation`'s refusal of a subnet another owner
 * associated, before a destroy-then-create replacement's delete
 * (`refuseCreateAfterReads`, go-to-k/cdkd#7656): the same read and check,
 * with the same message, and no write. The association the replacement is
 * about to delete (`replacedPhysicalId`) is this stack's own.
 */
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
      // Only a copy of this type: an id a
      // Type change hands over could name any object.
      context?.replacedResourceType === resourceType ? context?.replacedPhysicalId : undefined
    );
  } catch (error) {
    throw wrapAssociationCreateError(this, context, error, logicalId, resourceType);
  }
}

/**
 * The subnet's current association id (`undefined` for none), read before
 * the replace. A subnet on a network ACL other than its VPC's default was
 * associated by someone (go-to-k/cdkd#7433); replacing that association
 * takes the subnet off their ACL, and this stack's destroy would then leave
 * it on the default one. CloudFormation refuses ("... already exists"); so
 * does this, unless the stack itself holds the association, or it is
 * `replaced`, the copy a destroy-then-create replacement deletes next.
 */
async function refuseForeignSubnetAssociation(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  networkAclId: string,
  subnetId: string,
  context: CreateContext | undefined,
  replaced?: string
): Promise<string | undefined> {
  // Find the current NACL association for the subnet
  const describeResponse = await this.ec2Client.send(
    new DescribeNetworkAclsCommand({
      Filters: [{ Name: 'association.subnet-id', Values: [subnetId] }],
    })
  );

  let currentAssociationId: string | undefined;
  let currentAcl: { id: string | undefined; isDefault: boolean } | undefined;
  for (const nacl of describeResponse.NetworkAcls ?? []) {
    for (const assoc of nacl.Associations ?? []) {
      if (assoc.SubnetId === subnetId) {
        currentAssociationId = assoc.NetworkAclAssociationId;
        currentAcl = { id: nacl.NetworkAclId, isDefault: nacl.IsDefault === true };
        break;
      }
    }
    if (currentAssociationId) break;
  }

  if (currentAssociationId && currentAcl && !currentAcl.isDefault) {
    const heldAssociation = currentAssociationId;
    if (heldAssociation === replaced) return currentAssociationId;
    const sibling = stackRecordHoldingKey(
      context?.replayingState === true,
      // By the association id alone: a record naming the subnet whose
      // association someone moved since is not this association's holder.
      (write) => write.resourceType === resourceType && write.physicalId === heldAssociation
    );
    const own =
      sibling === undefined &&
      currentAcl.id === networkAclId &&
      (await ownAttemptLeft(logicalId, heldAssociation));
    if (sibling === undefined && !own) {
      throw foreignHolderRefusal(
        maskerOrIdentity(context?.maskSecrets)(
          `Failed to create SubnetNetworkAclAssociation ${logicalId}: Subnet ${subnetId} is ` +
            `already associated with network ACL ${currentAcl.id ?? '(unknown)'} ` +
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

/** The error `createSubnetNetworkAclAssociation` throws for `error`, masked. */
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
 * Delete an association the way CloudFormation does: the subnet goes back to
 * its VPC's default network ACL (go-to-k/cdkd#7293). A no-op here left the
 * subnet on the custom ACL until the subnet itself was deleted, so the ACL's
 * own delete failed with `DependencyViolation` whenever it ran first.
 *
 * Only AWS refusing the replace as not found proves the association gone: a
 * describe is eventually consistent, so an association created moments ago
 * (a rollback, a destroy right after the deploy) can be missing from it. When
 * the describe does not show it, the VPC comes from the recorded
 * `NetworkAclId`; with neither, nothing is left to return the subnet from.
 * An association already on the default ACL is left as it is.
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
    // go-to-k/cdkd#7372: `ReplaceNetworkAclAssociation` moves the subnet
    // whatever association it is on, so a construct renamed (its new logical
    // id created before this one is deleted) leaves two records of the
    // subnet's one association. The subnet goes to what a surviving record
    // declares, never to the default ACL.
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
      const recorded = await this.ec2Client.send(
        new DescribeNetworkAclsCommand({ NetworkAclIds: [recordedAclId] })
      );
      acl = recorded.NetworkAcls?.[0];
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
    if (this.isNotFoundError(error)) {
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

/** The {@link EC2Provider} methods this module defines. */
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
 * go-to-k/cdkd#7372: the delete of an association whose subnet a surviving
 * record also associates. The subnet goes to the ACL the holder declares,
 * never to the default ACL. No call when the holder records this very
 * association, or declares this record's ACL and was created by this deploy
 * (its replace made the live association). Otherwise a replace of this
 * record's association, which AWS refuses as not found when a later replace
 * retired it (the deploy's cleanup of a renamed-away id; the caller's
 * not-found arm), and moves the subnet when it is still live (a rollback
 * deleting the CREATE that replaced the holder's). A describe is not asked:
 * it can miss an association made moments before.
 *
 * go-to-k/cdkd#7395: a replace to another ACL mints a new association id
 * (one to the same ACL answers the same id, measured), and the holder's
 * recorded id was retired by the create this delete reverts, so the holder
 * is pointed at the minted one. It is this record's own association that
 * moved, so the live association is the stack's.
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
      safeMsg`SubnetNetworkAclAssociation ${logicalId}: ${holderId} of this stack also associates subnet ${subnetId}, but its recorded NetworkAclId is not usable, so the subnet was left on its network ACL: associate it with the ACL this stack declares by hand.`
    );
    return;
  }
  if (
    record.physicalId === physicalId ||
    (holderAcl === recordedAclId && getStackRecords()?.writtenFreshThisRun?.(holderId) === true)
  ) {
    this.logger.info(
      safeMsg`SubnetNetworkAclAssociation ${logicalId}: ${holderId} of this stack also associates subnet ${subnetId} with ${holderAcl}, so it was left there`
    );
    return;
  }
  const response = await this.ec2Client.send(
    new ReplaceNetworkAclAssociationCommand({ AssociationId: physicalId, NetworkAclId: holderAcl })
  );
  const minted = response.NewAssociationId;
  const moved =
    typeof minted === 'string' &&
    minted !== '' &&
    recordSurvivorMovedId(holderId, minted, { AssociationId: minted });
  this.logger.info(
    safeMsg`SubnetNetworkAclAssociation ${logicalId}: ${holderId} of this stack also associates subnet ${subnetId}, so the subnet was moved to ${holderAcl}, which ${holderId} declares` +
      (moved ? safeMsg`, and ${holderId} now records the association` : '')
  );
}
