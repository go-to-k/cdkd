import {
  CreateSecurityGroupCommand,
  DeleteSecurityGroupCommand,
  AuthorizeSecurityGroupIngressCommand,
  RevokeSecurityGroupIngressCommand,
  AuthorizeSecurityGroupEgressCommand,
  RevokeSecurityGroupEgressCommand,
  DescribeSecurityGroupsCommand,
  type SecurityGroup,
} from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { acceptingOwnReplay } from '../ambiguous-create.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { declaresEgressRules } from '../../sg-rule-identity.js';
import { definedAttributes } from '../../attribute-map.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type {
  CreateContext,
  UpdateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';
import { generatedNameFor } from '../../resource-name.js';
import { SECURITY_GROUP_NOT_FOUND_NAMES, isNamedError } from './common.js';
import {
  SG_READBACK_NOT_FOUND_ATTEMPTS,
  SG_READBACK_RETRY_DELAY_MS,
  refuseInlineRulesWithoutProtocol,
  securityGroupReadbackDelays,
  stackIngressRuleHolder,
} from './sg-support.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { updateSgRuleDescription } from './sg-rule-description.js';
import { refuseRevertRevokingSiblingRules, sgRuleDiffKey } from './sg-revert-guard.js';
import { declaredMaxRules } from './sg-max-rules.js';
import { isGoneAnswer } from './gone-answer.js';
import type { EC2Provider } from '../ec2-provider.js';
import { clearOwnWriteRemovals, recordOwnWriteRemoval } from '../../own-write-removals.js';
import { sgRemovalRuleKey } from '../../sg-own-write-rules.js';
import {
  DEFAULT_EGRESS_FAMILIES,
  defaultEgressRule,
  noteInlineEgressWrite,
  stackEgressRuleHolder,
  unreadableDefaultHolder,
} from '../../sg-egress-holders.js';
import { cleanupLambdaEnisInScope } from './lambda-eni-cleanup.js';
import {
  continueAfterDeadline,
  enclosingDeadlineExpired,
  sleepWithinDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { markNotGone } from '../../not-gone.js';
import {
  holdsIpv6DefaultEgress,
  isAllTrafficIpv6EgressRule,
  keepsIpv4DefaultEgress,
} from './security-group-default-egress.js';

/** Must make no AWS call: replacement runs it before deleting the old group. */
export function createSecurityGroupPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { desiredTags: ReturnType<typeof refuseMalformedDesiredTags>; groupDescription: string } {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

  const groupDescription = properties['GroupDescription'] as string;
  if (!groupDescription) {
    throw new ProvisioningError(
      `GroupDescription is required for SecurityGroup ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  refuseInlineRulesWithoutProtocol(properties, undefined, sgRuleDiffKey, logicalId, resourceType);
  return { desiredTags, groupDescription };
}

export async function createSecurityGroup(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating SecurityGroup ${logicalId}`);
  const { desiredTags, groupDescription } = this.createSecurityGroupPreflight(
    logicalId,
    resourceType,
    properties
  );

  let leftBehindId: string | undefined;
  let described: SecurityGroup | undefined | null;
  const maxRules = declaredMaxRules(properties);
  try {
    // No idempotency token: a replay collides on the group name, so the create client surfaces 5xx
    // for withRetry to mark.
    const createClient = await this.getCreateClient();
    const { response, tagsApplied } = await this.sendTaggedCreate(
      logicalId,
      'security-group',
      desiredTags,
      (TagSpecifications) =>
        createClient.send(
          new CreateSecurityGroupCommand({
            GroupName:
              (properties['GroupName'] as string) ??
              generatedNameFor('AWS::EC2::SecurityGroup', logicalId),
            Description: groupDescription,
            VpcId: (properties['VpcId'] as string) ?? undefined,
            ...(maxRules !== undefined && { MaxRules: maxRules }),
            ...(TagSpecifications && { TagSpecifications }),
          })
        )
    );

    const groupId = response.GroupId!;
    reportCreatedResource(logicalId, resourceType, groupId);

    // Delete the group if wiring fails: state never records it and its name cannot be reused, so
    // redeploys would fail.
    try {
      // Drain every branch before throwing, or cleanup races in-flight calls; rethrow the first
      // failure for retry classifiers.
      const ingressRules = properties['SecurityGroupIngress'] as
        | Array<Record<string, unknown>>
        | undefined;
      const egressRules = properties['SecurityGroupEgress'] as
        | Array<Record<string, unknown>>
        | undefined;

      let firstRejection: { readonly error: unknown } | undefined;
      const recordRejection = (branch: Promise<unknown>): Promise<unknown> =>
        branch.catch((error: unknown) => {
          firstRejection ??= { error };
        });
      await Promise.all([
        recordRejection(
          this.applyTags(
            groupId,
            tagsApplied ? [] : desiredTags,
            logicalId,
            maskerOrIdentity(context?.maskSecrets)
          )
        ),
        recordRejection(this.authorizeInlineIngress(groupId, ingressRules)),
        recordRejection(this.applyInlineEgress(groupId, egressRules)),
      ]);
      if (firstRejection !== undefined) {
        throw firstRejection.error;
      }
      described = await this.describeSecurityGroupBestEffort(groupId);
      if (
        declaresEgressRules(egressRules) &&
        !egressRules.some(isAllTrafficIpv6EgressRule) &&
        holdsIpv6DefaultEgress(described) !== false
      ) {
        await this.revokeDefaultEgress(groupId, 'ipv6');
      }
    } catch (innerError) {
      try {
        await continueAfterDeadline(async () => {
          await this.ec2Client.send(new DeleteSecurityGroupCommand({ GroupId: groupId }));
          retractCreatedResource(logicalId, resourceType, groupId);
          this.logger.debug(
            `Cleaned up partially-created SecurityGroup ${logicalId} (${groupId}) after wiring failure`
          );
        });
      } catch (cleanupError) {
        leftBehindId = groupId;
        const cleanupHead = `Failed to clean up partially-created SecurityGroup ${logicalId} (${groupId}): `;
        this.logger.warn(
          `${cleanupHead}${this.warnFailureSentence(cleanupHead, cleanupError, maskerOrIdentity(context?.maskSecrets))} Manual deletion may be required before the next deploy: ${pasteableAwsCommand()`aws ec2 delete-security-group --group-id ${groupId}`.render()}`
        );
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    this.logger.debug(`Successfully created SecurityGroup ${logicalId}: ${groupId}`);

    return {
      physicalId: groupId,
      attributes: definedAttributes({
        GroupId: groupId,
        VpcId: this.securityGroupVpcIdOf(groupId, described),
      }),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create SecurityGroup ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (leftBehindId !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, leftBehindId);
    }
    throw thrown;
  }
}

/** On a group this create made, a call adds every rule or none. */
const isDuplicateRule = (error: Error): boolean => error.message.includes('already exists');

export async function authorizeInlineIngress(
  this: EC2Provider,
  groupId: string,
  ingressRules: Array<Record<string, unknown>> | undefined
): Promise<void> {
  if (!Array.isArray(ingressRules) || ingressRules.length === 0) return;
  await acceptingOwnReplay(
    new AuthorizeSecurityGroupIngressCommand({
      GroupId: groupId,
      IpPermissions: ingressRules.map((rule) => this.buildIpPermission(rule, 'ingress', true)),
    }),
    (command) => this.ec2Client.send(command),
    isDuplicateRule
  );
}

export async function applyInlineEgress(
  this: EC2Provider,
  groupId: string,
  egressRules: Array<Record<string, unknown>> | undefined
): Promise<void> {
  if (!declaresEgressRules(egressRules)) return;

  if (keepsIpv4DefaultEgress(egressRules)) {
    this.logger.debug(
      `SecurityGroup ${groupId} egress equals the AWS default allow-all rule; ` +
        `skipping the redundant revoke + re-authorize`
    );
    return;
  }

  await this.revokeDefaultEgress(groupId, 'ipv4');
  if (egressRules.some(isAllTrafficIpv6EgressRule)) {
    await this.revokeDefaultEgress(groupId, 'ipv6');
  }

  await acceptingOwnReplay(
    new AuthorizeSecurityGroupEgressCommand({
      GroupId: groupId,
      IpPermissions: egressRules.map((rule) => this.buildIpPermission(rule, 'egress')),
    }),
    (command) => this.ec2Client.send(command),
    isDuplicateRule
  );
}

export async function updateSecurityGroup(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating SecurityGroup ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  clearOwnWriteRemovals(SECURITY_GROUP_TYPE, physicalId);
  refuseInlineRulesWithoutProtocol(
    properties,
    previousProperties,
    sgRuleDiffKey,
    logicalId,
    resourceType,
    physicalId
  );
  if (context?.desiredFromAwsReadback === true && (context.siblingSgRuleIds?.size ?? 0) > 0) {
    await refuseRevertRevokingSiblingRules(
      (group) => this.listGroupRules(group),
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context.siblingSgRuleIds!
    );
  }

  try {
    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      maskerOrIdentity(context?.maskSecrets)
    );

    const lowerMaxRules = await this.startSecurityGroupMaxRulesChange(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );

    await this.applySecurityGroupRuleDiff(
      physicalId,
      (previousProperties['SecurityGroupIngress'] as Array<Record<string, unknown>>) ?? [],
      (properties['SecurityGroupIngress'] as Array<Record<string, unknown>>) ?? [],
      'ingress',
      logicalId
    );

    // A `drift --revert` previous side is the live read, not a declaration.
    if (
      context?.desiredFromAwsReadback !== true &&
      declaresEgressRules(properties['SecurityGroupEgress']) &&
      !declaresEgressRules(previousProperties['SecurityGroupEgress'])
    ) {
      for (const family of DEFAULT_EGRESS_FAMILIES) {
        const holder = stackEgressRuleHolder(
          getStackRecords()?.survivors(),
          logicalId,
          physicalId,
          defaultEgressRule(family)
        );
        if (holder !== undefined) continue;
        const unreadable = unreadableDefaultHolder(
          getStackRecords()?.survivors(),
          logicalId,
          physicalId,
          family
        );
        if (unreadable !== undefined) {
          this.logger.warn(
            safeMsg`SecurityGroup ${logicalId}: may still hold AWS's default allow-all ${family === 'ipv4' ? 'IPv4' : 'IPv6'} egress rule. cdkd left it, because ${unreadable} declares its address through a secret or a NoEcho value and may be that rule.`
          );
          continue;
        }
        throwIfDeadlineExpired();
        await this.revokeDefaultEgress(physicalId, family);
      }
    }

    await this.applySecurityGroupRuleDiff(
      physicalId,
      (previousProperties['SecurityGroupEgress'] as Array<Record<string, unknown>>) ?? [],
      (properties['SecurityGroupEgress'] as Array<Record<string, unknown>>) ?? [],
      'egress',
      logicalId
    );

    await lowerMaxRules?.();

    this.logger.debug(`Successfully updated SecurityGroup ${logicalId}`);

    return {
      physicalId,
      wasReplaced: false,
      attributes: definedAttributes({
        GroupId: physicalId,
        VpcId: await this.readSecurityGroupVpcId(physicalId),
      }),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update SecurityGroup ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteSecurityGroup(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting SecurityGroup ${logicalId}: ${physicalId}`);

  const maxAttempts = 10;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfDeadlineExpired();
    try {
      await this.ec2Client.send(new DeleteSecurityGroupCommand({ GroupId: physicalId }));
      this.logger.debug(`Successfully deleted SecurityGroup ${logicalId}`);
      return;
    } catch (error) {
      // A journaled orphan counts as gone only on EC2's own not-found code.
      if (
        isGoneAnswer(error, resourceType, physicalId) &&
        (context?.failedCreateOrphan !== true ||
          isNamedError(error, SECURITY_GROUP_NOT_FOUND_NAMES))
      ) {
        const clientRegion = await this.ec2Client.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        if (context?.failedCreateOrphan === true) {
          this.logger.info(
            safeMsg`  Security group ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
          );
        } else {
          this.logger.debug(`SecurityGroup ${physicalId} does not exist, skipping deletion`);
        }
        return;
      }
      // Use .detail, not .summary: the substring test matches AWS's own wording.
      const msg = describeAwsFailure(error).detail;
      const retryable = msg.includes('dependent object') && attempt < maxAttempts;
      let stoppedByDeadline = retryable && enclosingDeadlineExpired();
      if (retryable && !stoppedByDeadline) {
        await this.cleanupSecurityGroupLambdaEnis(physicalId);
        this.logger.debug(
          `SecurityGroup ${physicalId} has dependent objects (attempt ${attempt}/${maxAttempts}), retrying in ${attempt * 5}s...`
        );
        if (await sleepWithinDeadline(attempt * 5000)) continue;
        stoppedByDeadline = true;
      }
      const cause = error instanceof Error ? error : undefined;
      // A delete the deadline stopped retrying must never count the group as gone.
      const failure = this.wrapDeleteError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete SecurityGroup ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      if (stoppedByDeadline) markNotGone(failure);
      throw failure;
    }
  }
}

export async function cleanupSecurityGroupLambdaEnis(
  this: EC2Provider,
  groupId: string
): Promise<void> {
  await cleanupLambdaEnisInScope(this.ec2Client, this.logger, 'cleanupSecurityGroupLambdaEnis', {
    name: 'group-id',
    id: groupId,
  });
}

/**
 * Returns undefined, never ''. Describe can answer NotFound right after create, so only that is
 * retried.
 */
export async function readSecurityGroupVpcId(
  this: EC2Provider,
  groupId: string
): Promise<string | undefined> {
  return this.securityGroupVpcIdOf(groupId, await this.describeSecurityGroupBestEffort(groupId));
}

export function securityGroupVpcIdOf(
  this: EC2Provider,
  groupId: string,
  group: SecurityGroup | undefined | null
): string | undefined {
  const vpcId = group?.VpcId;
  if (vpcId === undefined && group !== undefined) {
    this.logger.debug(
      `DescribeSecurityGroups reported no VpcId for SecurityGroup ${groupId}; omitting the attribute`
    );
  }
  return vpcId;
}

/** null: describe answered without the group; undefined: describe failed. */
export async function describeSecurityGroupBestEffort(
  this: EC2Provider,
  groupId: string
): Promise<SecurityGroup | undefined | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await this.ec2Client.send(
        new DescribeSecurityGroupsCommand({ GroupIds: [groupId] })
      );
      return response?.SecurityGroups?.[0] ?? null;
    } catch (error) {
      const name = error instanceof Error && error.name ? error.name : 'Error';
      const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata
        ?.httpStatusCode;
      const errorClass = typeof status === 'number' ? `${name}, HTTP ${status}` : name;
      if (this.isNotFoundError(error) && attempt < SG_READBACK_NOT_FOUND_ATTEMPTS) {
        this.logger.debug(
          `DescribeSecurityGroups for SecurityGroup ${groupId} answered not-found (${errorClass}) on attempt ${attempt}/${SG_READBACK_NOT_FOUND_ATTEMPTS}; retrying in ${SG_READBACK_RETRY_DELAY_MS}ms (eventual consistency)`
        );
        try {
          await (securityGroupReadbackDelays.sleep ?? ((ms) => this.sleep(ms)))(
            SG_READBACK_RETRY_DELAY_MS
          );
        } catch {
          this.logger.debug(
            `DescribeSecurityGroups retry sleep for SecurityGroup ${groupId} rejected; omitting the VpcId attribute`
          );
          return undefined;
        }
        continue;
      }
      this.logger.debug(
        `DescribeSecurityGroups for SecurityGroup ${groupId} failed (${errorClass}); omitting the VpcId attribute: ${describeAwsFailure(error).detail}`
      );
      return undefined;
    }
  }
}

export async function getSecurityGroupAttribute(
  this: EC2Provider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'GroupId') return physicalId;
  if (attributeName === 'VpcId') return this.readSecurityGroupVpcId(physicalId);
  return undefined;
}

export function buildIpPermission(
  this: EC2Provider,
  properties: Record<string, unknown>,
  direction: 'ingress' | 'egress' = 'ingress',
  /**
   * Only inline rules send SourceSecurityGroupName: CloudFormation refuses it on a standalone
   * SecurityGroupIngress.
   */
  inline = false
): {
  IpProtocol: string;
  FromPort?: number;
  ToPort?: number;
  IpRanges?: Array<{ CidrIp: string; Description?: string }>;
  Ipv6Ranges?: Array<{ CidrIpv6: string; Description?: string }>;
  UserIdGroupPairs?: Array<{
    GroupId?: string;
    GroupName?: string;
    UserId?: string;
    Description?: string;
  }>;
  PrefixListIds?: Array<{ PrefixListId: string; Description?: string }>;
} {
  const ipProtocol = (properties['IpProtocol'] as string) ?? '-1';
  const fromPort = properties['FromPort'] as number | undefined;
  const toPort = properties['ToPort'] as number | undefined;

  const permission: {
    IpProtocol: string;
    FromPort?: number;
    ToPort?: number;
    IpRanges?: Array<{ CidrIp: string; Description?: string }>;
    Ipv6Ranges?: Array<{ CidrIpv6: string; Description?: string }>;
    UserIdGroupPairs?: Array<{
      GroupId?: string;
      GroupName?: string;
      UserId?: string;
      Description?: string;
    }>;
    PrefixListIds?: Array<{ PrefixListId: string; Description?: string }>;
  } = { IpProtocol: ipProtocol };

  if (fromPort !== undefined) permission.FromPort = fromPort;
  if (toPort !== undefined) permission.ToPort = toPort;

  const cidrIp = properties['CidrIp'] as string | undefined;
  const cidrIpv6 = properties['CidrIpv6'] as string | undefined;
  const description = properties['Description'] as string | undefined;
  if (cidrIp) {
    const ipRange: { CidrIp: string; Description?: string } = { CidrIp: cidrIp };
    if (description) ipRange.Description = description;
    permission.IpRanges = [ipRange];
  }
  if (cidrIpv6) {
    const ipv6Range: { CidrIpv6: string; Description?: string } = { CidrIpv6: cidrIpv6 };
    if (description) ipv6Range.Description = description;
    permission.Ipv6Ranges = [ipv6Range];
  }

  const peerGroupId =
    direction === 'egress'
      ? (properties['DestinationSecurityGroupId'] as string | undefined)
      : (properties['SourceSecurityGroupId'] as string | undefined);
  const peerGroupName =
    inline && direction === 'ingress'
      ? (properties['SourceSecurityGroupName'] as string | undefined)
      : undefined;
  if (peerGroupId || peerGroupName) {
    const groupPair: {
      GroupId?: string;
      GroupName?: string;
      UserId?: string;
      Description?: string;
    } = peerGroupId ? { GroupId: peerGroupId } : { GroupName: peerGroupName as string };
    if (direction === 'ingress') {
      const peerOwnerId = properties['SourceSecurityGroupOwnerId'] as string | undefined;
      if (peerOwnerId) groupPair.UserId = peerOwnerId;
    }
    if (description) groupPair.Description = description;
    permission.UserIdGroupPairs = [groupPair];
  }

  const prefixListId =
    direction === 'egress'
      ? (properties['DestinationPrefixListId'] as string | undefined)
      : (properties['SourcePrefixListId'] as string | undefined);
  if (prefixListId) {
    const prefixEntry: { PrefixListId: string; Description?: string } = {
      PrefixListId: prefixListId,
    };
    if (description) prefixEntry.Description = description;
    permission.PrefixListIds = [prefixEntry];
  }

  return permission;
}

const SECURITY_GROUP_TYPE = 'AWS::EC2::SecurityGroup';

/** A name-only ingress peer reads back as a group id, so take the id from the revoke response. */
function noteRevokedRule(
  groupId: string,
  rule: Record<string, unknown>,
  direction: 'ingress' | 'egress',
  revoked?: ReadonlyArray<{ ReferencedGroupId?: string | undefined }>
): void {
  let key = sgRemovalRuleKey(rule, direction);
  const referenced = revoked?.length === 1 ? revoked[0]?.ReferencedGroupId : undefined;
  if (key === undefined && direction === 'ingress' && referenced !== undefined) {
    key = sgRemovalRuleKey(
      { ...rule, SourceSecurityGroupName: undefined, SourceSecurityGroupId: referenced },
      direction
    );
  }
  if (key === undefined) return;
  recordOwnWriteRemoval(
    SECURITY_GROUP_TYPE,
    groupId,
    direction === 'egress' ? 'SecurityGroupEgress' : 'SecurityGroupIngress',
    key
  );
}

export async function applySecurityGroupRuleDiff(
  this: EC2Provider,
  groupId: string,
  previousRules: Array<Record<string, unknown>>,
  nextRules: Array<Record<string, unknown>>,
  direction: 'ingress' | 'egress',
  logicalId?: string
): Promise<void> {
  const ruleKey = (rule: Record<string, unknown>): string => sgRuleDiffKey(rule, direction);
  const ruleHolder = (self: string, rule: Record<string, unknown>): string | undefined =>
    (direction === 'ingress' ? stackIngressRuleHolder : stackEgressRuleHolder)(
      getStackRecords()?.survivors(),
      self,
      groupId,
      rule
    );

  const prevByKey = new Map<string, Record<string, unknown>>();
  for (const rule of previousRules) prevByKey.set(ruleKey(rule), rule);
  const nextByKey = new Map<string, Record<string, unknown>>();
  for (const rule of nextRules) nextByKey.set(ruleKey(rule), rule);

  const toRevoke: Array<Record<string, unknown>> = [];
  for (const [key, rule] of prevByKey) {
    if (!nextByKey.has(key)) toRevoke.push(rule);
  }
  const toAuthorize: Array<Record<string, unknown>> = [];
  const toDescribe: Array<Record<string, unknown>> = [];
  for (const [key, rule] of nextByKey) {
    const previous = prevByKey.get(key);
    if (previous === undefined) toAuthorize.push(rule);
    else if ((previous['Description'] ?? null) !== (rule['Description'] ?? null)) {
      toDescribe.push(rule);
    }
  }

  for (const rule of toRevoke) {
    throwIfDeadlineExpired();
    if (logicalId !== undefined) {
      const holder = ruleHolder(logicalId, rule);
      if (holder !== undefined) {
        this.logger.info(
          safeMsg`SecurityGroup ${logicalId}: an ${direction} rule dropped from it is also held by ${holder} of this stack, so it was left in place`
        );
        // A rolled-back move inline left the group's description on the holder's rule.
        const held = [...(getStackRecords()?.survivors() ?? [])].find(([id]) => id === holder)?.[1];
        const description = held?.properties?.['Description'];
        if (
          held?.resourceType !== SECURITY_GROUP_TYPE &&
          !isRedactedRecordedValue(description) &&
          (description ?? '') !== (rule['Description'] ?? '')
        ) {
          throwIfDeadlineExpired();
          await updateSgRuleDescription(
            this.ec2Client,
            groupId,
            direction,
            this.buildIpPermission(
              { ...rule, Description: description },
              direction,
              direction === 'ingress'
            )
          );
        }
        continue;
      }
    }
    try {
      throwIfDeadlineExpired();
      const response =
        direction === 'egress'
          ? await this.ec2Client.send(
              new RevokeSecurityGroupEgressCommand({
                GroupId: groupId,
                IpPermissions: [this.buildIpPermission(rule, 'egress')],
              })
            )
          : await this.ec2Client.send(
              new RevokeSecurityGroupIngressCommand({
                GroupId: groupId,
                IpPermissions: [this.buildIpPermission(rule, 'ingress', true)],
              })
            );
      noteRevokedRule(groupId, rule, direction, response?.RevokedSecurityGroupRules);
    } catch (error) {
      if (!this.isNotFoundError(error)) throw error;
      noteRevokedRule(groupId, rule, direction);
    }
  }

  // Update descriptions after revokes, so a failed description call cannot keep a rule being
  // removed.
  for (const rule of toDescribe) {
    if (isRedactedRecordedValue(rule['Description'])) continue;
    if (logicalId !== undefined) {
      const holder = ruleHolder(logicalId, rule);
      if (holder !== undefined) {
        this.logger.info(
          safeMsg`SecurityGroup ${logicalId}: an ${direction} rule whose description changed is also held by ${holder} of this stack, so its description was left as it is`
        );
        continue;
      }
    }
    throwIfDeadlineExpired();
    const outcome = await updateSgRuleDescription(
      this.ec2Client,
      groupId,
      direction,
      this.buildIpPermission(rule, direction, direction === 'ingress')
    );
    if (outcome === 'not-found') toAuthorize.push(rule);
  }

  for (const rule of toAuthorize) {
    if (direction === 'egress') noteInlineEgressWrite(getStackRecords(), groupId, rule);
    throwIfDeadlineExpired();
    try {
      if (direction === 'egress') {
        await this.ec2Client.send(
          new AuthorizeSecurityGroupEgressCommand({
            GroupId: groupId,
            IpPermissions: [this.buildIpPermission(rule, 'egress')],
          })
        );
      } else {
        throwIfDeadlineExpired();
        await this.ec2Client.send(
          new AuthorizeSecurityGroupIngressCommand({
            GroupId: groupId,
            IpPermissions: [this.buildIpPermission(rule, 'ingress', true)],
          })
        );
      }
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('already exists'))) {
        throw error;
      }
      // The rule may be a separate resource's this deploy is removing: take over its description.
      if (
        logicalId === undefined ||
        isRedactedRecordedValue(rule['Description']) ||
        ruleHolder(logicalId, rule) !== undefined
      ) {
        continue;
      }
      throwIfDeadlineExpired();
      await updateSgRuleDescription(
        this.ec2Client,
        groupId,
        direction,
        this.buildIpPermission(rule, direction, direction === 'ingress')
      );
    }
  }
}

export const securityGroupMethods = {
  createSecurityGroupPreflight,
  createSecurityGroup,
  authorizeInlineIngress,
  applyInlineEgress,
  updateSecurityGroup,
  deleteSecurityGroup,
  cleanupSecurityGroupLambdaEnis,
  readSecurityGroupVpcId,
  securityGroupVpcIdOf,
  describeSecurityGroupBestEffort,
  getSecurityGroupAttribute,
  buildIpPermission,
  applySecurityGroupRuleDiff,
};
