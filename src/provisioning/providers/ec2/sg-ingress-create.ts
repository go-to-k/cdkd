import {
  AuthorizeSecurityGroupIngressCommand,
  type AuthorizeSecurityGroupIngressCommandInput,
  type AuthorizeSecurityGroupIngressCommandOutput,
  DescribeSecurityGroupRulesCommand,
  type DescribeSecurityGroupRulesResult,
  type SecurityGroupRule,
} from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { packCompositeId } from '../../composite-id.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import type { ResourceCreateResult } from '../../../types/resource.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  getPriorAttempts,
  markRefusedBeforeApplying,
} from '../../../deployment/prior-attempt-scope.js';
import { awaitInFlightSibling, getStackRecords } from '../../../deployment/stack-records-scope.js';
import {
  AUTHORIZE_SOCKET_RESENDS,
  AUTHORIZE_SOCKET_RESEND_DELAY_MS,
  MAX_SG_RULE_PAGES,
  SG_RULE_PAGE_SIZE,
  authorizeDefinitelyNotApplied,
  comparableIngressIdentity,
  descriptionKey,
  ingressRuleIdentity,
  isConnectTimeout,
  isResendableSocketFailure,
  narrowIngressIpProtocol,
  recordedSgRuleId,
  refuseIngressWithoutProtocol,
  singleSecurityGroupRuleId,
  stackIngressRuleHolder,
} from './sg-support.js';
import { updateSgRuleDescription } from './sg-rule-description.js';
import type { EC2Provider } from '../ec2-provider.js';
import {
  throwIfDeadlineExpired,
  deadlineRetrySleep,
} from '../../../deployment/resource-deadline.js';

/** Must make no AWS call: replacement runs it before deleting the old rule. */
export function createSecurityGroupIngressPreflight(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  onUnusableProtocol?: (message: string) => void,
  maskSecrets?: MaskerFn
): {
  groupId: string;
  ipProtocol: string;
  effectiveProperties: Record<string, unknown> | undefined;
  physicalId: string;
} {
  const groupId = properties['GroupId'] as string;
  if (!groupId) {
    throw new ProvisioningError(
      `GroupId is required for SecurityGroupIngress ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  refuseIngressWithoutProtocol(properties, logicalId, resourceType);

  // Guard here, not in buildIpPermission: state-borne delete and revoke paths share it and must
  // not refuse.
  const { ipProtocol, narrowed } = narrowIngressIpProtocol(properties, onUnusableProtocol);
  const effectiveProperties = narrowed === properties ? undefined : narrowed;
  const fromPort = properties['FromPort'] as number | undefined;
  const toPort = properties['ToPort'] as number | undefined;

  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: 'groupId', value: groupId },
      { name: 'ipProtocol', value: ipProtocol },
      { name: 'fromPort', value: fromPort ?? '-1' },
      { name: 'toPort', value: toPort ?? '-1' },
    ],
    { maskSecrets, ...(onUnusableProtocol && { onRefusal: onUnusableProtocol }) }
  );
  return { groupId, ipProtocol, effectiveProperties, physicalId };
}

export async function createSecurityGroupIngress(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  onUnusableProtocol?: (message: string) => void,
  maskSecrets?: MaskerFn,
  replayingState = false,
  revokedRule?: string,
  onIdLookedUp?: () => void,
  afterSibling = false
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating SecurityGroupIngress ${logicalId}`);

  const { groupId, ipProtocol, effectiveProperties, physicalId } =
    this.createSecurityGroupIngressPreflight(
      logicalId,
      resourceType,
      properties,
      onUnusableProtocol,
      maskSecrets
    );

  let earlierSendAmbiguous = false;
  try {
    const response = await this.sendAuthorizeIngress(
      logicalId,
      () => {
        earlierSendAmbiguous = true;
      },
      {
        GroupId: groupId,
        // buildIpPermission re-reads the raw bag, so override with the guarded protocol (YAML can
        // give a number).
        IpPermissions: [{ ...this.buildIpPermission(properties), IpProtocol: ipProtocol }],
      }
    );

    // No throwing await between Authorize and return, or the live rule is orphaned with no
    // journaled physicalId.
    const ruleId = singleSecurityGroupRuleId(response.SecurityGroupRules);

    this.logger.debug(`Successfully created SecurityGroupIngress ${logicalId}: ${physicalId}`);

    return {
      physicalId,
      // `Id` is the CFn primaryIdentifier (not the physicalId); `cdkd export` needs it.
      attributes: ruleId ? { Id: ruleId } : {},
      ...(effectiveProperties && { effectiveProperties }),
    };
  } catch (error) {
    if (error instanceof Error && error.message.includes('already exists')) {
      const desired = { ...properties, IpProtocol: ipProtocol };
      const existingRuleId = await this.lookupIngressRuleId(logicalId, groupId, desired);
      onIdLookedUp?.();
      const moved = replayingState
        ? undefined
        : await this.ruleOfMovingRecord(logicalId, groupId, desired, existingRuleId, afterSibling);
      if (moved === 'released' && !afterSibling) {
        return this.createSecurityGroupIngress(
          logicalId,
          resourceType,
          properties,
          onUnusableProtocol,
          maskSecrets,
          replayingState,
          revokedRule,
          onIdLookedUp,
          true
        );
      }
      if (moved === undefined || (moved === 'released' && existingRuleId === undefined)) {
        await this.resolveDuplicateIngress({
          logicalId,
          resourceType,
          groupId,
          desired,
          existingRuleId,
          replayingState,
          ownAttemptMayHaveLanded:
            earlierSendAmbiguous || getPriorAttempts(logicalId)?.possiblyLanded() === true,
          ...(maskSecrets && { maskSecrets }),
          ...(revokedRule !== undefined && { revokedRule }),
        });
      }
      return {
        physicalId,
        attributes: existingRuleId ? { Id: existingRuleId } : {},
        ...(effectiveProperties && { effectiveProperties }),
      };
    }
    const cause = error instanceof Error ? error : undefined;
    const failure = this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create SecurityGroupIngress ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    // Journal a provably unapplied Authorize without its bag, so a hand-added rule is not adopted
    // on re-run.
    const lookup = getPriorAttempts(logicalId);
    if (
      authorizeDefinitelyNotApplied(error) &&
      !earlierSendAmbiguous &&
      lookup?.possiblyLanded() !== true
    ) {
      markRefusedBeforeApplying(failure);
    } else {
      lookup?.notePossiblyLanded();
    }
    throw failure;
  }
}

/**
 * SDK retries are off and the engine skips socket errors, so re-send here; each failed send may
 * have landed.
 */
export async function sendAuthorizeIngress(
  this: EC2Provider,
  logicalId: string,
  onAmbiguousResend: () => void,
  input: AuthorizeSecurityGroupIngressCommandInput
): Promise<AuthorizeSecurityGroupIngressCommandOutput> {
  for (let resend = 0; ; resend++) {
    throwIfDeadlineExpired();
    try {
      return await this.ec2AuthorizeClient.send(new AuthorizeSecurityGroupIngressCommand(input));
    } catch (error) {
      const connectTimeout = isConnectTimeout(error);
      if (
        resend >= AUTHORIZE_SOCKET_RESENDS ||
        !(connectTimeout || isResendableSocketFailure(error))
      ) {
        throw error;
      }
      if (!connectTimeout) {
        onAmbiguousResend();
        getPriorAttempts(logicalId)?.notePossiblyLanded();
      }
      this.logger.debug(
        safeMsg`SecurityGroupIngress ${logicalId}: Authorize failed on the socket (${describeAwsFailure(error).summary}); re-sending`
      );
      await deadlineRetrySleep(AUTHORIZE_SOCKET_RESEND_DELAY_MS * (resend + 1), error, (ms) =>
        this.sleep(ms)
      );
    }
  }
}

/**
 * A record this deploy moves off the rule: `released` once it has settled, and its own delete may
 * have revoked the rule; `taken` when it waits for this write, whose record then keeps the rule
 * from that delete.
 */
export async function ruleOfMovingRecord(
  this: EC2Provider,
  logicalId: string,
  groupId: string,
  desired: Record<string, unknown>,
  existingRuleId: string | undefined,
  lookedUpAfterSettled: boolean
): Promise<'released' | 'taken' | undefined> {
  const view = getStackRecords();
  if (view?.previous === undefined) return undefined;
  const idCheck = existingRuleId === undefined ? undefined : { live: existingRuleId };
  const holders = [...view.previous()].filter(
    // Once it has settled, a rule still there may be another owner's: only the recorded id tells.
    (entry) =>
      (!lookedUpAfterSettled ||
        (existingRuleId !== undefined &&
          recordedSgRuleId(entry[1].attributes) === existingRuleId)) &&
      stackIngressRuleHolder([entry], logicalId, groupId, desired, idCheck) !== undefined
  );
  const holder = holders[0]?.[0];
  if (holder === undefined) return undefined;
  const settledHolder = stackIngressRuleHolder(view.live(), logicalId, groupId, desired, idCheck);
  if (settledHolder !== undefined) return undefined;
  const held = new Set(holders.map(([lid]) => lid));
  const moving = [...(view.inFlight?.() ?? [])].filter(({ logicalId: lid }) => held.has(lid));
  // Any of them may revoke the rule when it moves off it; one that has moved may have done so
  // after AWS read the rule.
  let released =
    existingRuleId === undefined || (!lookedUpAfterSettled && moving.length < held.size);
  for (const sibling of moving) {
    const settled = await awaitInFlightSibling(view, logicalId, sibling);
    if (settled === false) return undefined;
    if (settled === true) released = true;
  }
  if (released) return 'released';
  const wanted = descriptionKey(desired['Description']);
  if (holders.some(([, record]) => descriptionKey(record.properties?.['Description']) !== wanted)) {
    await updateSgRuleDescription(this.ec2Client, groupId, 'ingress', {
      ...this.buildIpPermission(desired),
      IpProtocol: String(desired['IpProtocol']),
    });
  }
  this.logger.info(
    safeMsg`SecurityGroupIngress ${logicalId}: took over the identical rule ${existingRuleId} on ${groupId} from ${holder} of this stack, which this deploy moves to another rule`
  );
  return 'taken';
}

/**
 * Adopt a duplicate rule only on this stack's own record evidence, else destroy could revoke
 * another owner's rule.
 */
export async function resolveDuplicateIngress(
  this: EC2Provider,
  input: {
    logicalId: string;
    resourceType: string;
    groupId: string;
    desired: Record<string, unknown>;
    existingRuleId: string | undefined;
    replayingState: boolean;
    ownAttemptMayHaveLanded: boolean;
    maskSecrets?: MaskerFn;
    revokedRule?: string;
  }
): Promise<void> {
  const { logicalId, resourceType, groupId, desired, existingRuleId } = input;
  if (input.replayingState) {
    this.logger.warn(
      safeMsg`SecurityGroupIngress ${logicalId}: the rollback replay adopted the existing identical rule ${existingRuleId ?? '(id not found)'} on ${groupId} as this stack's`
    );
    return;
  }
  const wanted = ingressRuleIdentity(groupId, desired);
  const holder = stackIngressRuleHolder(getStackRecords()?.live(), logicalId, groupId, desired, {
    live: existingRuleId,
  });
  if (holder !== undefined) {
    this.logger.info(
      safeMsg`SecurityGroupIngress ${logicalId}: the identical rule ${existingRuleId ?? '(id not found)'} on ${groupId} is already held by ${holder} of this stack; both records share it`
    );
    return;
  }
  const sibling = await this.settledInFlightIngressHolder(
    logicalId,
    resourceType,
    groupId,
    desired,
    existingRuleId
  );
  if (sibling !== undefined) {
    this.logger.info(
      safeMsg`SecurityGroupIngress ${logicalId}: the identical rule ${existingRuleId ?? '(id not found)'} on ${groupId} was just created in this deploy and is held by ${sibling} of this stack; both records share it`
    );
    return;
  }
  const lookup = getPriorAttempts(logicalId);
  let unreadable: string | undefined;
  if (lookup !== undefined) {
    try {
      const attempts = await lookup.attempts();
      if (attempts.some((bag) => ingressRuleIdentity(bag['GroupId'], bag) === wanted)) {
        this.logger.info(
          safeMsg`SecurityGroupIngress ${logicalId}: adopting the existing identical rule ${existingRuleId ?? '(id not found)'} on ${groupId}, which this stack's rollback journal shows an earlier deploy of it attempted`
        );
        return;
      }
    } catch (error) {
      // Persist only `summary`: `detail` can name the caller's role ARN and bucket key.
      const failure = describeAwsFailure(error);
      unreadable = failure.summary;
      this.logger.debug(
        safeMsg`SecurityGroupIngress ${logicalId}: rollback journal read failed: ${failure.detail}`
      );
    }
  }
  const rule = existingRuleId ? `rule ${existingRuleId}` : 'an identical rule';
  const message =
    `Cannot create SecurityGroupIngress ${logicalId}: ${rule} already exists on security ` +
    `group ${groupId}, and nothing in this stack's records shows cdkd created it` +
    (unreadable === undefined
      ? ''
      : ` (the stack's rollback journal could not be read: ${unreadable})`) +
    `. cdkd does not adopt it, because 'cdkd destroy' would then revoke a rule its owner ` +
    `still relies on. Remove this rule from the stack if the existing one already covers ` +
    `it, or, if the existing rule is a leftover nobody owns (for example from an ` +
    `interrupted cdkd deploy), revoke it and re-deploy` +
    (existingRuleId
      ? `: ${pasteableAwsCommand(
          input.maskSecrets
        )`aws ec2 revoke-security-group-ingress --group-id ${groupId} --security-group-rule-ids ${existingRuleId}`.render()}`
      : '.') +
    (input.ownAttemptMayHaveLanded
      ? ` An earlier attempt of this create got no definite answer from AWS and may ` +
        `have authorized this rule itself, so the attempt is kept in the stack's ` +
        `rollback journal: the next 'cdkd deploy' adopts the rule if it is still identical.`
      : '') +
    (input.revokedRule === undefined
      ? ''
      : ` This was an update: the previous rule (${input.revokedRule}) has already been ` +
        `revoked, and the existing rule was left untouched` +
        (lookup === undefined
          ? '.'
          : `; 'cdkd rollback <stack> --revert-failed' re-authorizes the previous rule` +
            (input.ownAttemptMayHaveLanded
              ? `, after first revoking the existing identical rule, which the kept attempt ` +
                `names as this stack's, if it carries this stack's description; otherwise it is ` +
                `left and named.`
              : '.')));
  const refusal = markNonRetryable(
    new ProvisioningError(
      input.maskSecrets ? input.maskSecrets(message) : message,
      resourceType,
      logicalId
    )
  );
  // Mark so no bag is journaled (it reads as evidence), unless this dispatch's own send may have
  // made the rule.
  if (!input.ownAttemptMayHaveLanded) markRefusedBeforeApplying(refusal);
  throw refusal;
}

/** Do not await a twin that is itself waiting. */
export async function settledInFlightIngressHolder(
  this: EC2Provider,
  logicalId: string,
  resourceType: string,
  groupId: string,
  desired: Record<string, unknown>,
  existingRuleId: string | undefined
): Promise<string | undefined> {
  const view = getStackRecords();
  const wanted = comparableIngressIdentity(groupId, desired);
  if (view?.inFlight === undefined || wanted === undefined) return undefined;
  for (const sibling of [...view.inFlight()]) {
    if (sibling.logicalId === logicalId || sibling.resourceType !== resourceType) continue;
    const props = sibling.properties();
    if (props === undefined || comparableIngressIdentity(props['GroupId'], props) !== wanted) {
      continue;
    }
    if ((await awaitInFlightSibling(view, logicalId, sibling)) !== true) continue;
    const holder = stackIngressRuleHolder(view.live(), logicalId, groupId, desired, {
      live: existingRuleId,
    });
    if (holder !== undefined) return holder;
  }
  return undefined;
}

export async function listGroupRules(
  this: EC2Provider,
  groupId: string
): Promise<SecurityGroupRule[] | undefined> {
  return listSecurityGroupRules(this.ec2Client, groupId);
}

export async function listSecurityGroupRules(
  client: { send: EC2Provider['ec2Client']['send'] },
  groupId: string
): Promise<SecurityGroupRule[] | undefined> {
  const rules: SecurityGroupRule[] = [];
  let nextToken: string | undefined;
  let pages = 0;
  do {
    if (pages >= MAX_SG_RULE_PAGES) return undefined;
    const resp: DescribeSecurityGroupRulesResult = await client.send(
      new DescribeSecurityGroupRulesCommand({
        Filters: [{ Name: 'group-id', Values: [groupId] }],
        MaxResults: SG_RULE_PAGE_SIZE,
        ...(nextToken && { NextToken: nextToken }),
      })
    );
    rules.push(...(resp.SecurityGroupRules ?? []));
    nextToken = resp.NextToken;
    pages += 1;
  } while (nextToken);
  return rules;
}

export const sgIngressCreateMethods = {
  createSecurityGroupIngressPreflight,
  createSecurityGroupIngress,
  sendAuthorizeIngress,
  resolveDuplicateIngress,
  ruleOfMovingRecord,
  settledInFlightIngressHolder,
  listGroupRules,
};
