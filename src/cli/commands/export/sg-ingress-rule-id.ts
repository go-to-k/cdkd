import {
  DescribeSecurityGroupRulesCommand,
  type DescribeSecurityGroupRulesResult,
  type EC2Client,
  type SecurityGroupRule,
} from '@aws-sdk/client-ec2';
import { getLogger } from '../../../utils/logger.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { canonicalizeIpProtocolValue } from '../../../utils/ip-protocol.js';
import { withRetry } from '../../../deployment/retry.js';
import { isThrottlingError } from '../../../deployment/retryable-errors.js';
import {
  type CompositePhysicalIdContext,
  type CompositePhysicalIdIdentifier,
  type IdentifierBackfillDeps,
} from './composite-physical-id.js';
import { quotedOrNotShown, showRecordValue } from './render.js';

/** Keep anchored: it must reject `sg-` group ids and composites such as `sgr-abc|tcp|443|443`. */
const SG_RULE_ID_PATTERN = /^sgr-[0-9a-f]+$/;

export function recordedRuleIdIdentifier(): CompositePhysicalIdIdentifier {
  const isUsableIdentifier = (value: string): boolean => SG_RULE_ID_PATTERN.test(value.trim());

  return {
    field: 'Id',
    backfill: backfillSecurityGroupIngressRuleId,
    resolve: ({ logicalId, physicalId, attributes }) => {
      const recorded = attributes['Id'];
      if (typeof recorded === 'string' && isUsableIdentifier(recorded)) {
        return recorded.trim();
      }
      if (isUsableIdentifier(physicalId)) {
        return physicalId.trim();
      }
      const recordedNote =
        typeof recorded === 'string' && recorded.trim()
          ? `attributes.Id is recorded as ${showRecordValue(recorded)}, which is not an 'sgr-…' ` +
            `security-group rule id`
          : `attributes.Id is missing or empty`;
      throw new Error(
        `cdkd's physical id for AWS::EC2::SecurityGroupIngress is the composite ` +
          `'<groupId>|<ipProtocol>|<fromPort>|<toPort>', but CloudFormation IMPORT identifies ` +
          `the rule by the 'sgr-...' security-group rule id AWS assigns, which cdkd state does ` +
          `not record usably for ${quotedOrNotShown(logicalId)} (${recordedNote}). Two causes, with different ` +
          `remedies. (1) The rule declares MORE THAN ONE source — e.g. both CidrIp and CidrIpv6 ` +
          `on the same resource — so AWS minted one rule per source and cdkd deliberately ` +
          `recorded neither id, because neither is 'the' identifier for this resource. ` +
          `Re-deploying does not help; split it into one AWS::EC2::SecurityGroupIngress ` +
          `resource per source, which is also the shape CloudFormation will manage after the ` +
          `export. (2) Otherwise the rule was deployed by a cdkd older than ` +
          `https://github.com/go-to-k/cdkd/issues/1761, which did not record the id at all. AWS ` +
          `returns it only from AuthorizeSecurityGroupIngress itself, so a no-op re-deploy will ` +
          `NOT heal the record either: change any property of the rule (cdkd revokes and ` +
          `re-authorizes, minting a fresh id, with a momentary traffic interruption) or destroy ` +
          `and re-deploy it, then re-run ${cdkdRemedy('cdkd export')}. In both cases you can instead remove ` +
          `${quotedOrNotShown(logicalId)} from the stack before exporting — the rule stays in AWS and can be ` +
          `re-declared in CloudFormation afterwards.`
      );
    },
  };
}

/**
 * Keep in sync with ec2-provider.ts. `MaxResults` must be pinned for the page ceiling to bound the
 * rule count.
 */
const MAX_SG_RULE_PAGES = 20;
const SG_RULE_PAGE_SIZE = 1000;

interface SecurityGroupIngressTuple {
  readonly groupId: string;
  readonly ipProtocol: string;
  readonly fromPort: number;
  readonly toPort: number;
}

/** Refuse blank port segments before `Number()` (`Number('')` is 0) and ids with extra segments. */
function parseSecurityGroupIngressComposite(
  physicalId: string
): SecurityGroupIngressTuple | undefined {
  const parts = physicalId.trim().split('|');
  if (parts.length !== 4) return undefined;
  const [groupId, ipProtocol, fromPort, toPort] = parts as [string, string, string, string];
  if (!groupId.trim() || !ipProtocol.trim()) return undefined;
  const fromRaw = fromPort.trim();
  const toRaw = toPort.trim();
  if (!fromRaw || !toRaw) return undefined;
  const from = Number(fromRaw);
  const to = Number(toRaw);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return undefined;
  return { groupId: groupId.trim(), ipProtocol: ipProtocol.trim(), fromPort: from, toPort: to };
}

/** EC2 rewrites some protocol numbers to names (6 to `tcp`), so canonicalize both sides. */
function ruleMatchesIngressTuple(
  rule: SecurityGroupRule,
  tuple: SecurityGroupIngressTuple
): boolean {
  // An absent `IsEgress` counts as ingress, matching `EC2Provider.lookupIngressRuleId`.
  if (rule.IsEgress === true) return false;
  if (
    canonicalizeIpProtocolValue(rule.IpProtocol) !== canonicalizeIpProtocolValue(tuple.ipProtocol)
  )
    return false;
  if ((rule.FromPort ?? -1) !== tuple.fromPort) return false;
  if ((rule.ToPort ?? -1) !== tuple.toPort) return false;
  return true;
}

/** No row identity here: the result is memoized per group and shared by several rows. */
export type SecurityGroupRuleLookup =
  | { readonly ok: true; readonly rules: SecurityGroupRule[] }
  | {
      readonly ok: false;
      readonly kind: 'truncated';
    }
  | {
      readonly ok: false;
      readonly kind: 'auth' | 'throttled' | 'failed';
      readonly detail: string;
    };

export const securityGroupRuleLookupRetryDelays: { sleep?: (ms: number) => Promise<void> } = {};

const MAX_SG_RULE_THROTTLE_RETRIES = 4;

function isAuthorizationShapedError(err: unknown): boolean {
  const errName = err instanceof Error ? err.name : '';
  const message = describeAwsFailure(err).detail;
  return /AccessDenied|UnauthorizedOperation|AuthFailure|not authorized to perform/i.test(
    `${errName} ${message}`
  );
}

async function describeAllSecurityGroupRules(
  groupId: string,
  ec2Client: EC2Client
): Promise<SecurityGroupRuleLookup> {
  const rules: SecurityGroupRule[] = [];
  let nextToken: string | undefined;
  let pages = 0;
  do {
    if (pages >= MAX_SG_RULE_PAGES) {
      return { ok: false, kind: 'truncated' };
    }
    let resp: DescribeSecurityGroupRulesResult;
    try {
      resp = await withRetry(
        () =>
          ec2Client.send(
            new DescribeSecurityGroupRulesCommand({
              Filters: [{ Name: 'group-id', Values: [groupId] }],
              MaxResults: SG_RULE_PAGE_SIZE,
              ...(nextToken && { NextToken: nextToken }),
            })
          ),
        `DescribeSecurityGroupRules(${showRecordValue(groupId)})`,
        {
          maxRetries: MAX_SG_RULE_THROTTLE_RETRIES,
          isRetryable: (_message, error) => isThrottlingError(error),
          logger: getLogger().child('Export'),
          ...(securityGroupRuleLookupRetryDelays.sleep
            ? { sleep: securityGroupRuleLookupRetryDelays.sleep }
            : {}),
        }
      );
    } catch (err) {
      const detail = describeAwsFailure(err).detail;
      const kind = isAuthorizationShapedError(err)
        ? 'auth'
        : isThrottlingError(err)
          ? 'throttled'
          : 'failed';
      return { ok: false, kind, detail };
    }
    rules.push(...(resp.SecurityGroupRules ?? []));
    nextToken = resp.NextToken;
    pages += 1;
  } while (nextToken);
  return { ok: true, rules };
}

function cachedSecurityGroupRules(
  groupId: string,
  { ec2Client, securityGroupRuleCache }: IdentifierBackfillDeps
): Promise<SecurityGroupRuleLookup> {
  const cached = securityGroupRuleCache.get(groupId);
  if (cached) return cached;
  const pending = describeAllSecurityGroupRules(groupId, ec2Client);
  securityGroupRuleCache.set(groupId, pending);
  return pending;
}

const sgIngressAmbiguityRemedy = (): string =>
  `Two causes, with different remedies. (1) ONE resource declaring MORE THAN ONE source (e.g. ` +
  `both CidrIp and CidrIpv6 on the same resource), for which AWS mints one rule per source: ` +
  `split it into one AWS::EC2::SecurityGroupIngress resource per source, which is also the ` +
  `shape CloudFormation will manage after the export. (2) TWO DISTINCT ` +
  `AWS::EC2::SecurityGroupIngress resources that differ only by SOURCE — port 443 from a CIDR ` +
  `and port 443 from a peer security group, say. cdkd's composite physical id carries no ` +
  `source, so those two rows carry byte-identical ids and splitting is not their remedy: set ` +
  `the row's attributes.Id to the 'sgr-...' id that belongs to it (cdkd then resolves from ` +
  `state and issues no lookup at all), or remove the row from the stack before exporting. Then ` +
  `re-run ${cdkdRemedy('cdkd export')}.`;

function sgIngressExportEscapeHatch(logicalId: string): string {
  return (
    `You can instead remove ${quotedOrNotShown(logicalId)} from the stack before exporting — the rule stays in ` +
    `AWS and can be re-declared in CloudFormation afterwards.`
  );
}

/**
 * Refuse ambiguity; do not narrow by recorded source, or export could adopt a rule that `cdkd
 * destroy` would not revoke.
 */
async function backfillSecurityGroupIngressRuleId(
  { logicalId, physicalId }: CompositePhysicalIdContext,
  deps: IdentifierBackfillDeps
): Promise<string> {
  const tuple = parseSecurityGroupIngressComposite(physicalId);
  if (!tuple) {
    throw new Error(
      `cdkd state records no 'sgr-...' security-group rule id for ${quotedOrNotShown(logicalId)}, and its ` +
        `physical id ${showRecordValue(physicalId)} is not cdkd's ` +
        `'<groupId>|<ipProtocol>|<fromPort>|<toPort>' composite either, so cdkd cannot look the ` +
        `rule up in AWS to recover the id CloudFormation IMPORT needs. Repair the record's ` +
        `physicalId (or its attributes.Id, which may be the 'sgr-...' id verbatim) and re-run ` +
        `${cdkdRemedy('cdkd export')}. ${sgIngressExportEscapeHatch(logicalId)}`
    );
  }

  const portRange =
    tuple.fromPort === tuple.toPort ? `${tuple.fromPort}` : `${tuple.fromPort}-${tuple.toPort}`;
  const tupleNote = `protocol ${showRecordValue(tuple.ipProtocol)}, ports ${portRange} on security group ${showRecordValue(tuple.groupId)}`;

  const lookup = await cachedSecurityGroupRules(tuple.groupId, deps);
  if (!lookup.ok) {
    if (lookup.kind === 'truncated') {
      throw new Error(
        `cdkd state records no 'sgr-...' security-group rule id for ${quotedOrNotShown(logicalId)}, and the ` +
          `DescribeSecurityGroupRules lookup on ${showRecordValue(tuple.groupId)} was still paginating after ` +
          `${MAX_SG_RULE_PAGES} pages — cdkd cannot prove a match is unique without seeing the ` +
          `whole group, and adopting an unproven id would name the wrong rule. ` +
          `${sgIngressExportEscapeHatch(logicalId)}`
      );
    }
    const remedy =
      lookup.kind === 'auth'
        ? `Grant ec2:DescribeSecurityGroupRules and re-run ${cdkdRemedy('cdkd export')}.`
        : lookup.kind === 'throttled'
          ? `AWS throttled the lookup and cdkd retried it ${MAX_SG_RULE_THROTTLE_RETRIES} times ` +
            `before giving up — no permission is missing. Re-run ${cdkdRemedy('cdkd export')} once the account's ` +
            `EC2 describe rate has recovered.`
          : `Re-run ${cdkdRemedy('cdkd export')} once that cause is resolved.`;
    throw new Error(
      `cdkd state records no 'sgr-...' security-group rule id for ${quotedOrNotShown(logicalId)} (the rule was ` +
        `deployed by a cdkd older than https://github.com/go-to-k/cdkd/issues/1761), and the ` +
        `DescribeSecurityGroupRules lookup that would have recovered it failed: ` +
        `${lookup.detail}. ${remedy} ${sgIngressExportEscapeHatch(logicalId)}`
    );
  }

  // Count matches before dropping unusable ids, or a 2-match can pass as exactly one.
  const matched = lookup.rules.filter((rule) => ruleMatchesIngressTuple(rule, tuple));
  const ids = matched
    .map((rule) => rule.SecurityGroupRuleId)
    .filter((id): id is string => typeof id === 'string' && SG_RULE_ID_PATTERN.test(id.trim()))
    .map((id) => id.trim());

  if (ids.length < matched.length) {
    const unusable = matched
      .filter(
        (rule) =>
          !(
            typeof rule.SecurityGroupRuleId === 'string' &&
            SG_RULE_ID_PATTERN.test(rule.SecurityGroupRuleId.trim())
          )
      )
      .map((rule) =>
        typeof rule.SecurityGroupRuleId === 'string'
          ? `${quotedOrNotShown(rule.SecurityGroupRuleId)}`
          : '<absent>'
      );
    const readableNote =
      ids.length > 0
        ? ` The readable candidates cdkd did see: ${ids.map((id) => `${quotedOrNotShown(id)}`).join(', ')}.`
        : '';
    const ambiguityNote =
      matched.length > 1
        ? ` Note that ${matched.length} rules matching one row is an ambiguity in its own ` +
          `right, which cdkd could not resolve even if every id were readable: ` +
          `${sgIngressAmbiguityRemedy()}${readableNote}`
        : '';
    throw new Error(
      `cdkd state records no 'sgr-...' security-group rule id for ${quotedOrNotShown(logicalId)}, and a live ` +
        `DescribeSecurityGroupRules lookup found ${matched.length} ingress rule(s) matching ` +
        `${tupleNote}, but ${unusable.length} of them carry no usable 'sgr-...' rule id (AWS ` +
        `reported ${unusable.join(', ')}). cdkd adopts an id only on an EXACTLY ONE match, and ` +
        `that is a count of MATCHING RULES — so discarding the unreadable ones first would let ` +
        `a genuine two-match pass as "exactly one" and record an identifier naming the wrong ` +
        `rule. cdkd refuses instead. This is a DescribeSecurityGroupRules response shape cdkd ` +
        `does not expect; please open a cdkd issue if it persists.${ambiguityNote} ` +
        `${sgIngressExportEscapeHatch(logicalId)}`
    );
  }

  if (ids.length === 1) return ids[0]!;

  if (ids.length === 0) {
    throw new Error(
      `cdkd state records no 'sgr-...' security-group rule id for ${quotedOrNotShown(logicalId)} (the rule was ` +
        `deployed by a cdkd older than https://github.com/go-to-k/cdkd/issues/1761), and a live ` +
        `DescribeSecurityGroupRules lookup found NO ingress rule matching ${tupleNote} — so ` +
        `cdkd has no id to hand CloudFormation IMPORT. Either the rule was revoked outside cdkd, ` +
        `or the group lives in a region other than the one this export is running against. Run ` +
        `${cdkdRemedy('cdkd deploy')} to reconcile the stack, then re-run ${cdkdRemedy('cdkd export')}. ` +
        `${sgIngressExportEscapeHatch(logicalId)}`
    );
  }

  throw new Error(
    `cdkd state records no 'sgr-...' security-group rule id for ${quotedOrNotShown(logicalId)}, and a live ` +
      `DescribeSecurityGroupRules lookup found ${ids.length} ingress rules matching ${tupleNote} ` +
      `(${ids.join(', ')}). cdkd's physical id identifies a rule only by group, protocol and ` +
      `port range, so it cannot say which of them ${quotedOrNotShown(logicalId)} is, and CloudFormation IMPORT ` +
      `needs exactly one — adopting either would record the wrong rule. ` +
      `${sgIngressAmbiguityRemedy()} ${sgIngressExportEscapeHatch(logicalId)}`
  );
}
