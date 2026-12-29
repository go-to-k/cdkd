import {
  RevokeSecurityGroupIngressCommand,
  type RevokeSecurityGroupIngressCommandInput,
  type SecurityGroupRule,
} from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { CdkdError, ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { stateOrphanRecordRemedy, recordNamesAnother } from '../../state-orphan-remedy.js';
import { compositeIdFormatMessage } from '../../composite-id.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import type {
  ResourceDeleteResult,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../types/resource.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  isRedactedRecordedValue,
  REDACTED_DELETE_ADDRESS_SKIP_REASON,
  redactedDeleteAddressFields,
  redactedDeleteAddressSkip,
} from '../../redacted-delete-address.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';
import { deleteSkipReason } from '../../../deployment/delete-outcome.js';
import { EC2_SG_INGRESS_ID_FORMAT } from './network-support.js';
import {
  MAX_SG_RULE_PAGES,
  SG_RULE_ID_PATTERN,
  comparableIngressIdentity,
  descriptionKey,
  narrowIngressIpProtocol,
  recordedSgRuleId,
  refuseIngressWithoutProtocol,
  securityGroupRuleMatchesCfnIngress,
  stackIngressRuleHolder,
  survivingRecordOfRuleId,
} from './sg-support.js';
import { updateSgRuleDescription } from './sg-rule-description.js';
import { revertReplacementRefusal } from '../../revert-no-replace.js';
import { answeredOnFirstAttempt, deleteOldFirst } from '../../old-delete-first.js';
import { CFN_UPDATES_IN_PLACE } from '../../../types/resource.js';

/** The rule's create-only properties in the CloudFormation schema. */
export const SG_INGRESS_CREATE_ONLY_KEYS = [
  'CidrIp',
  'CidrIpv6',
  'FromPort',
  'GroupId',
  'GroupName',
  'IpProtocol',
  'SourcePrefixListId',
  'SourceSecurityGroupId',
  'SourceSecurityGroupName',
  'SourceSecurityGroupOwnerId',
  'ToPort',
] as const;
import type { EC2Provider } from '../ec2-provider.js';

/**
 * Must not contain the already-deleted phrases `deleteSkippedMessage` lists, or callers drop the
 * record.
 */
const SG_INGRESS_UNPROVEN_RULE_SKIP_REASON =
  'recorded rule id is stale; live rule not proven to be this stack';

/**
 * Revoke only a live rule matching identity AND description, as others may be another owner's;
 * when in doubt keep the record.
 */
export async function revokeMatchingLiveRule(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  groupId: string,
  properties: Record<string, unknown> | undefined,
  context: DeleteContext | undefined
): Promise<void | ResourceDeleteResult> {
  const commandsFor = (candidates: string[]): string =>
    candidates.length === 0
      ? ''
      : ` If one of the rules is this stack's, revoke it by hand: ${candidates
          .map((id) =>
            pasteableAwsCommand()`aws ec2 revoke-security-group-ingress --group-id ${groupId} --security-group-rule-ids ${id}`.render()
          )
          .join(' ; ')}`;
  const keep = (why: string, candidates: string[] = []): ResourceDeleteResult => {
    this.logger.warn(
      safeMsg`SecurityGroupIngress ${logicalId}: its recorded rule id is stale and ${why}, so nothing was revoked${recordNamesAnother(context) ? '' : ' and the record is kept'}.` +
        commandsFor(candidates)
    );
    return { outcome: 'skipped', reason: SG_INGRESS_UNPROVEN_RULE_SKIP_REASON };
  };
  if (properties === undefined) return keep('state records no properties to find its rule by');
  let rules: SecurityGroupRule[] | undefined;
  try {
    rules = await this.listGroupRules(groupId);
  } catch (error) {
    return keep(
      safeMsg`the group's rules could not be read (${describeAwsFailure(error).summary})`
    );
  }
  if (rules === undefined) return keep('the group has too many rules to read whole');
  const sameRule = rules.filter(
    (rule) =>
      rule.IsEgress !== true &&
      typeof rule.SecurityGroupRuleId === 'string' &&
      securityGroupRuleMatchesCfnIngress(rule, properties)
  );
  const sameIds = sameRule.map((rule) => rule.SecurityGroupRuleId!);
  if (sameRule.length === 0) {
    this.logger.debug(
      safeMsg`SecurityGroupIngress ${physicalId} does not exist, skipping deletion`
    );
    context?.onNothingRemoved?.();
    return;
  }
  if (isRedactedRecordedValue(properties['Description'])) {
    return keep(
      'its recorded description is redacted, so its live rule cannot be told apart',
      sameIds
    );
  }
  const recordedDescription = descriptionKey(properties['Description']);
  const ours = sameRule.filter((rule) => descriptionKey(rule.Description) === recordedDescription);
  if (ours.length > 1) {
    return keep(
      `${ours.length} live rules match its record`,
      ours.map((rule) => rule.SecurityGroupRuleId!)
    );
  }
  if (ours.length === 0) {
    this.logger.warn(
      safeMsg`SecurityGroupIngress ${logicalId}: its recorded rule is gone, and no live rule with its protocol, ports and source also carries its description, so nothing was revoked.` +
        commandsFor(sameIds)
    );
    context?.onNothingRemoved?.();
    return;
  }
  const liveId = ours[0]!.SecurityGroupRuleId!;
  const keeper = survivingRecordOfRuleId(getStackRecords()?.survivors(), logicalId, liveId);
  if (keeper !== undefined) {
    this.logger.info(
      safeMsg`SecurityGroupIngress ${logicalId}: its recorded rule id is stale, and the live rule ${liveId} matching its record is held by ${keeper} of this stack, so it was left in place`
    );
    context?.onNothingRemoved?.();
    return;
  }
  const outcome = await this.revokeIngressRule(logicalId, physicalId, resourceType, context, {
    GroupId: groupId,
    SecurityGroupRuleIds: [liveId],
  });
  if (outcome === 'not-matched') {
    this.logger.debug(
      safeMsg`SecurityGroupIngress ${logicalId}: the rule matching its record vanished before the revoke`
    );
    context?.onNothingRemoved?.();
  }
}

/**
 * Walk all pages and answer only on exactly one match, or a wrong `sgr-` id gets recorded. Never
 * throws.
 */
export async function lookupIngressRuleId(
  this: EC2Provider,
  logicalId: string,
  groupId: string,
  properties: Record<string, unknown>
): Promise<string | undefined> {
  try {
    const rules = await this.listGroupRules(groupId);
    if (rules === undefined) {
      this.logger.debug(
        `SecurityGroupIngress ${logicalId}: DescribeSecurityGroupRules on ${groupId} still ` +
          `paginating after ${MAX_SG_RULE_PAGES} pages — cannot prove the match is unique, ` +
          `so not recording an Id attribute`
      );
      return undefined;
    }

    const matches = rules.filter(
      (rule) => rule.IsEgress !== true && securityGroupRuleMatchesCfnIngress(rule, properties)
    );
    const ids = matches
      .map((rule) => rule.SecurityGroupRuleId)
      .filter((id): id is string => typeof id === 'string' && id.trim() !== '');
    if (ids.length !== 1) {
      this.logger.debug(
        `SecurityGroupIngress ${logicalId}: ${ids.length} existing rule(s) on ${groupId} match ` +
          `the requested protocol/ports/source — not recording an Id attribute`
      );
      return undefined;
    }
    return ids[0];
  } catch (error) {
    this.logger.debug(
      `SecurityGroupIngress ${logicalId}: could not look up the existing rule id on ${groupId} ` +
        `(${describeAwsFailure(error).detail}) — not recording an Id attribute`
    );
    return undefined;
  }
}

export async function updateSecurityGroupIngress(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  maskSecrets?: MaskerFn,
  replayingState = false,
  recordedAttributes?: Readonly<Record<string, unknown>>,
  driftRevert = false,
  beforeReplace?: UpdateContext['beforeReplace'],
  retainOldOnReplace = false,
  onOldDelete?: UpdateContext['onOldDelete']
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating SecurityGroupIngress ${logicalId}: ${physicalId}`);

  if (JSON.stringify(properties) === JSON.stringify(previousProperties)) {
    if (!replayingState) return { physicalId, wasReplaced: false };
    // Rollback replay with equal bags: authorize only, never revoke; the rule may be gone or still
    // live.
    let idLookedUp = false;
    const restored = await this.createSecurityGroupIngress(
      logicalId,
      resourceType,
      properties,
      (message) => this.logger.warn(message),
      maskSecrets,
      true,
      undefined,
      () => {
        idLookedUp = true;
      }
    );
    // Answer as a replacement so attributes replace the record's: a key-wise merge could keep a
    // revoked rule's `Id`.
    const ruleId =
      typeof restored.attributes?.['Id'] === 'string'
        ? restored.attributes['Id']
        : idLookedUp
          ? undefined
          : await this.lookupIngressRuleId(logicalId, properties['GroupId'] as string, {
              ...properties,
              IpProtocol: narrowIngressIpProtocol(properties, () => undefined).ipProtocol,
            });
    return {
      physicalId: restored.physicalId,
      wasReplaced: true,
      attributes: ruleId ? { Id: ruleId } : {},
      ...(restored.effectiveProperties && {
        effectiveProperties: restored.effectiveProperties,
      }),
    };
  }
  refuseIngressWithoutProtocol(properties, logicalId, resourceType, physicalId);

  const keptFor = this.survivingIngressHolder(
    logicalId,
    physicalId.split('|')[0],
    previousProperties,
    recordedAttributes
  );
  if (
    keptFor !== undefined &&
    comparableIngressIdentity(properties['GroupId'], properties) ===
      comparableIngressIdentity(previousProperties['GroupId'], previousProperties)
  ) {
    this.logger.info(
      safeMsg`SecurityGroupIngress ${logicalId}: its rule is also held by ${keptFor} of this stack, so the update left it in place (AWS keeps one description for both)`
    );
    return {
      physicalId,
      wasReplaced: false,
      ...(recordedAttributes && { attributes: { ...recordedAttributes } }),
    };
  }

  const identity = comparableIngressIdentity(properties['GroupId'], properties);
  if (
    identity !== undefined &&
    identity === comparableIngressIdentity(previousProperties['GroupId'], previousProperties) &&
    !isRedactedRecordedValue(properties['Description'])
  ) {
    const { ipProtocol, narrowed } = narrowIngressIpProtocol(properties, (message) =>
      this.logger.warn(message)
    );
    let outcome: 'updated' | 'not-found';
    try {
      outcome = await updateSgRuleDescription(
        this.ec2Client,
        properties['GroupId'] as string,
        'ingress',
        { ...this.buildIpPermission(properties), IpProtocol: ipProtocol }
      );
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update the description of SecurityGroupIngress ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
    if (outcome === 'updated') {
      return {
        physicalId,
        wasReplaced: false,
        ...(recordedAttributes && { attributes: { ...recordedAttributes } }),
        ...(narrowed !== properties && { effectiveProperties: narrowed }),
      };
    }
  }

  if (driftRevert) {
    throw revertReplacementRefusal(
      resourceType,
      logicalId,
      `the rule cannot reach its record in place (the live rule's protocol, ports or ` +
        `source differ from it, AWS no longer has the rule, or its recorded description ` +
        `is redacted)`
    );
  }

  // CloudFormation replaces a rule only when a create-only key changed, and under Retain keeps the
  // old one: EC2 keys a rule on its protocol, ports and source, so the copy must differ there.
  const keepOld =
    retainOldOnReplace &&
    SG_INGRESS_CREATE_ONLY_KEYS.some(
      (key) => JSON.stringify(previousProperties[key]) !== JSON.stringify(properties[key])
    );
  const oldIdentity = comparableIngressIdentity(previousProperties['GroupId'], previousProperties);
  if (
    keepOld &&
    keptFor === undefined &&
    (identity === undefined || oldIdentity === undefined || identity === oldIdentity)
  ) {
    throw markNonRetryable(
      new ProvisioningError(
        `Cannot update SecurityGroupIngress ${logicalId}: the rule cannot reach its new ` +
          `configuration in place, and UpdateReplacePolicy: Retain keeps the old rule, beside ` +
          `which a rule with the same protocol, ports and source cannot be authorized (or cdkd ` +
          `cannot tell that it differs). Nothing was changed. Remove UpdateReplacePolicy: Retain ` +
          `to let cdkd revoke and authorize it again.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  if (!retainOldOnReplace) await beforeReplace?.('delete-first');
  else if (!keepOld) await beforeReplace?.('delete-first', CFN_UPDATES_IN_PLACE);
  else await beforeReplace?.('create-first');
  try {
    if (keptFor !== undefined) {
      this.logger.info(
        safeMsg`SecurityGroupIngress ${logicalId}: its previous rule is also held by ${keptFor} of this stack, so the update left it in place`
      );
    }
    const revoked =
      keptFor !== undefined || keepOld
        ? undefined
        : await deleteOldFirst({ onOldDelete }, (reporting) =>
            this.deleteSecurityGroupIngress(
              logicalId,
              physicalId,
              resourceType,
              previousProperties,
              {
                ...reporting,
                ...(recordedAttributes && { recordedAttributes }),
                ...(maskSecrets && { maskSecrets }),
              }
            )
          );
    const revokeSkip = deleteSkipReason(revoked);
    if (revokeSkip !== undefined) {
      const why =
        revokeSkip === REDACTED_DELETE_ADDRESS_SKIP_REASON
          ? 'its recorded permission is redacted in state'
          : 'its delete was skipped';
      throw markNonRetryable(
        new ProvisioningError(
          `Cannot update SecurityGroupIngress ${logicalId}: the previous rule could not be ` +
            `revoked because ${why}, so the new rule was ` +
            `NOT authorized. Revoke the old rule by hand, then drop its record with ` +
            // Keep the `--resource` form: the stack is deployed, and the whole-stack form would
            // drop every live record.
            `${stateOrphanRecordRemedy(undefined, logicalId)}; then re-deploy.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    const createResult = await this.createSecurityGroupIngress(
      logicalId,
      resourceType,
      properties,
      (message) => this.logger.warn(message),
      maskSecrets,
      replayingState,
      keptFor !== undefined || keepOld
        ? undefined
        : typeof recordedAttributes?.['Id'] === 'string'
          ? recordedAttributes['Id']
          : physicalId
    );
    return {
      physicalId: createResult.physicalId,
      wasReplaced: true,
      // The id names no source, so a source-only change keeps the old rule under the same id.
      ...(keepOld &&
        (keptFor !== undefined
          ? { nothingRetained: true as const }
          : { oldRetained: true as const })),
      ...(createResult.attributes && { attributes: createResult.attributes }),
      ...(createResult.effectiveProperties && {
        effectiveProperties: createResult.effectiveProperties,
      }),
    };
  } catch (error) {
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update SecurityGroupIngress ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/**
 * A revoke needs no description, but a sent one must match, else NotFound reads as "already gone"
 * and the rule stays live.
 */
export function withoutDescription<T>(this: EC2Provider, value: T): T {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => this.withoutDescription(item)) as T;
  }
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === 'Description') continue;
    out[key] = this.withoutDescription(child);
  }
  return out as T;
}

export function survivingIngressHolder(
  this: EC2Provider,
  logicalId: string,
  groupId: string | undefined,
  properties: Record<string, unknown>,
  recordedAttributes: Readonly<Record<string, unknown>> | undefined
): string | undefined {
  return stackIngressRuleHolder(getStackRecords()?.survivors(), logicalId, groupId, properties, {
    own: recordedSgRuleId(recordedAttributes),
  });
}

/** AWS keeps one description for a shared rule: the one who leaves hands it to the holder. */
export async function describeRuleAs(
  this: EC2Provider,
  holder: string,
  logicalId: string,
  groupId: string | undefined,
  left: Record<string, unknown>
): Promise<void> {
  const record = [...(getStackRecords()?.survivors() ?? [])].find(([lid]) => lid === holder)?.[1];
  if (groupId === undefined || record?.resourceType !== 'AWS::EC2::SecurityGroupIngress') return;
  const kept = record.properties;
  if (kept === undefined || isRedactedRecordedValue(kept['Description'])) return;
  if (descriptionKey(kept['Description']) === descriptionKey(left['Description'])) return;
  try {
    await updateSgRuleDescription(this.ec2Client, groupId, 'ingress', {
      ...this.buildIpPermission(kept),
      IpProtocol: narrowIngressIpProtocol(kept).ipProtocol,
    });
  } catch (error) {
    this.logger.warn(
      safeMsg`SecurityGroupIngress ${logicalId}: could not set the description ${holder} declares on the rule both held (${describeAwsFailure(error).summary})`
    );
  }
}

export async function deleteSecurityGroupIngress(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(`Deleting SecurityGroupIngress ${logicalId}: ${physicalId}`);

  const parts = physicalId.split('|');
  if (parts.length !== 4) {
    throw new ProvisioningError(
      compositeIdFormatMessage(EC2_SG_INGRESS_ID_FORMAT, logicalId, physicalId),
      resourceType,
      logicalId,
      physicalId
    );
  }

  const [groupId, ipProtocol, fromPortStr, toPortStr] = parts;

  if (properties !== undefined) {
    const holder = this.survivingIngressHolder(
      logicalId,
      groupId,
      properties,
      context?.recordedAttributes
    );
    if (holder !== undefined) {
      this.logger.info(
        safeMsg`SecurityGroupIngress ${logicalId}: its rule on ${groupId} is also held by ${holder} of this stack, so it was left in place`
      );
      await this.describeRuleAs(holder, logicalId, groupId, properties);
      context?.onNothingRemoved?.();
      return;
    }
  }

  // A recorded `sgr-` id can be stale, so not-found by id falls back to matching the live rule.
  const recordedRuleId = context?.recordedAttributes?.['Id'];
  if (typeof recordedRuleId === 'string' && SG_RULE_ID_PATTERN.test(recordedRuleId)) {
    const byId = await this.revokeIngressRule(logicalId, physicalId, resourceType, context, {
      GroupId: groupId,
      SecurityGroupRuleIds: [recordedRuleId],
    });
    if (byId === 'revoked') return;
    return this.revokeMatchingLiveRule(
      logicalId,
      physicalId,
      resourceType,
      groupId!,
      properties,
      context
    );
  }

  if (properties) {
    const redactedSkip = redactedDeleteAddressSkip(
      this.logger,
      logicalId,
      'SecurityGroupIngress',
      redactedDeleteAddressFields({
        IpProtocol: properties['IpProtocol'],
        FromPort: properties['FromPort'],
        ToPort: properties['ToPort'],
        CidrIp: properties['CidrIp'],
        CidrIpv6: properties['CidrIpv6'],
        SourceSecurityGroupId: properties['SourceSecurityGroupId'],
        SourceSecurityGroupOwnerId: properties['SourceSecurityGroupOwnerId'],
        SourcePrefixListId: properties['SourcePrefixListId'],
      }),
      context
    );
    if (redactedSkip) return redactedSkip;
  }

  const ipPermission = properties
    ? this.withoutDescription(this.buildIpPermission(properties))
    : {
        IpProtocol: ipProtocol,
        FromPort: fromPortStr !== '-1' ? Number(fromPortStr) : undefined,
        ToPort: toPortStr !== '-1' ? Number(toPortStr) : undefined,
      };

  const outcome = await this.revokeIngressRule(logicalId, physicalId, resourceType, context, {
    GroupId: groupId,
    IpPermissions: [ipPermission],
  });
  if (outcome === 'not-matched') context?.onNothingRemoved?.();
}

/**
 * A default VPC answers a revoke that matched nothing with success, listing it under
 * `UnknownIpPermissions`.
 */
export async function revokeIngressRule(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  input: RevokeSecurityGroupIngressCommandInput
): Promise<'revoked' | 'not-matched'> {
  const byId = input.SecurityGroupRuleIds !== undefined;
  const notMatched = (answer: unknown): 'not-matched' => {
    if (!byId) {
      this.logger.warn(
        safeMsg`SecurityGroupIngress ${logicalId}: no rule on the group matched ${physicalId}, so nothing was revoked; if the rule still exists, revoke it by hand`
      );
    }
    // A resend's miss may follow the first send's revoke.
    if (!answeredOnFirstAttempt(answer)) context?.onMayHaveRemoved?.();
    return 'not-matched';
  };
  try {
    const response = await this.ec2Client.send(new RevokeSecurityGroupIngressCommand(input));
    if ((response?.UnknownIpPermissions?.length ?? 0) > 0) return notMatched(response);
    this.logger.debug(`Successfully deleted SecurityGroupIngress ${logicalId}`);
    return 'revoked';
  } catch (error) {
    if (this.isNotFoundError(error)) {
      const clientRegion = await this.ec2Client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      return notMatched(error);
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete SecurityGroupIngress ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export const sgIngressUpdateMethods = {
  revokeMatchingLiveRule,
  lookupIngressRuleId,
  updateSecurityGroupIngress,
  withoutDescription,
  survivingIngressHolder,
  describeRuleAs,
  deleteSecurityGroupIngress,
  revokeIngressRule,
};
