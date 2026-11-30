import {
  GetGroupPolicyCommand,
  GetRolePolicyCommand,
  GetUserPolicyCommand,
  NoSuchEntityException,
  type IAMClient,
} from '@aws-sdk/client-iam';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  getPriorAttempts,
  markRefusedBeforeApplying,
} from '../../../deployment/prior-attempt-scope.js';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';
import { isAccessDeniedError } from '../../name-lookup.js';
import { policyContentKey } from '../../policy-document-content.js';
import { logicalIdShown } from '../../composite-id.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';

/** One principal an `AWS::IAM::Policy` create puts its inline policy on. */
export type InlinePolicyPrincipal = readonly ['role' | 'group' | 'user', string];

const LIST_KEY = { role: 'Roles', group: 'Groups', user: 'Users' } as const;
const NAME_KEY = { role: 'RoleName', group: 'GroupName', user: 'UserName' } as const;
const PRINCIPAL_TYPE = {
  role: 'AWS::IAM::Role',
  group: 'AWS::IAM::Group',
  user: 'AWS::IAM::User',
} as const;
const STANDALONE_TYPE = {
  role: 'AWS::IAM::RolePolicy',
  group: 'AWS::IAM::GroupPolicy',
  user: 'AWS::IAM::UserPolicy',
} as const;

/**
 * Refuse an `AWS::IAM::Policy` CREATE whose `PolicyName` a target principal
 * already holds as an inline policy cdkd did not put there
 * (go-to-k/cdkd#7432), as CloudFormation does ("The policy X already exists
 * on the role Y."). `Put{Role,Group,User}Policy` is an upsert: without this
 * the create overwrites another owner's grant and records it as the stack's,
 * so `cdkd destroy` or a rollback then deletes it. Runs before any put.
 *
 * A holder the create may write over:
 * - another record of THIS stack writing that name on that principal (an
 *   `AWS::IAM::Policy` listing it, the principal's own `Policies`, a
 *   standalone `RolePolicy` / `GroupPolicy` / `UserPolicy`): a construct
 *   moved or renamed is created under its new logical id before the old one
 *   is deleted, whose delete keeps the name (go-to-k/cdkd#4156);
 * - this logical id's own leftover, by content equal to what it sends: a put
 *   of THIS dispatch that got no definite answer (`notePossiblyLanded`), or a
 *   bag the stack's rollback journal keeps for an earlier failed or
 *   interrupted attempt naming the same principal and name;
 * - a rollback replay (`replayingState`) restoring what this stack recorded:
 *   warned and put back.
 *
 * A read refused with 403 warns and creates, as before this check (the
 * deploying role may lack `iam:Get*Policy`); any other read failure refuses.
 * UPDATE is not checked: CloudFormation overwrites there too (measured on
 * the issue).
 */
export async function assertNoForeignInlinePolicy(args: {
  client: IAMClient;
  logicalId: string;
  resourceType: string;
  policyName: string;
  policyDocument: string;
  principals: readonly InlinePolicyPrincipal[];
  replayingState: boolean;
  log: MaskedLogSinks;
}): Promise<void> {
  const { logicalId, policyName, log } = args;
  const v = log.value;
  for (const principal of args.principals) {
    const [kind, name] = principal;
    let held: string | undefined;
    try {
      held = await getInlinePolicyDocument(args.client, kind, name, policyName);
    } catch (error) {
      if (error instanceof NoSuchEntityException) continue;
      const failure = describeAwsFailure(error);
      log.debug(
        `IAM policy ${logicalId}: reading inline policy ${v(policyName)} on ${kind} ${v(name)} failed: ${failure.detail}`
      );
      if (isAccessDeniedError(error)) {
        log.warn(
          `IAM policy ${logicalId}: could not read whether ${kind} ${v(name)} already holds an inline ` +
            `policy named ${v(policyName)} (${failure.summary}), so cdkd cannot tell whether this create ` +
            `replaces a policy it does not own; creating it anyway. Grant iam:Get${capitalized(kind)}Policy ` +
            `to the deploying principal to enable this check.`
        );
        continue;
      }
      throw markNonRetryable(
        new ProvisioningError(
          log.mask(
            `Failed to create IAM policy ${logicalId}: could not read whether ${kind} ${name} already ` +
              `holds an inline policy named ${policyName} (${failure.summary}); nothing was sent.`
          ),
          args.resourceType,
          logicalId,
          policyName
        )
      );
    }
    if (held === undefined) continue;

    if (args.replayingState) {
      log.warn(
        `IAM policy ${logicalId}: the rollback replay restores the recorded inline policy ` +
          `${v(policyName)} on ${kind} ${v(name)}, replacing the one attached there since.`
      );
      continue;
    }
    const sibling = stackRecordHoldingName(logicalId, principal, policyName);
    if (sibling !== undefined) {
      log.debug(
        `IAM policy ${logicalId}: this stack's ${sibling} already writes inline policy ` +
          `${v(policyName)} on ${kind} ${v(name)}; putting it`
      );
      continue;
    }
    if (await isOwnLeftover(logicalId, principal, policyName, args.policyDocument, held, log)) {
      log.debug(
        `IAM policy ${logicalId}: an earlier attempt of this create put inline policy ` +
          `${v(policyName)} on ${kind} ${v(name)}; re-sending it`
      );
      continue;
    }
    const lookup = getPriorAttempts(logicalId);
    const ownAttemptMayHaveLanded = lookup?.possiblyLanded() === true;
    const refusal = markNonRetryable(
      new ProvisioningError(
        log.mask(
          `Failed to create IAM policy ${logicalId}: The policy ${policyName} already exists on the ` +
            `${kind} ${name}. Nothing was sent: putting it would replace that policy, which this stack ` +
            `does not own, and a later destroy would delete it. Choose another PolicyName, or remove ` +
            `the existing inline policy first if it is no longer used.` +
            (ownAttemptMayHaveLanded
              ? ' An earlier attempt of this create got no definite answer from AWS, but the ' +
                'policy the principal holds differs from the one it sent.'
              : '')
        ),
        args.resourceType,
        logicalId,
        policyName
      )
    );
    // Nothing was applied, so the journal must not keep this attempt's bag as
    // evidence; unless an earlier put of this dispatch may have landed.
    throw ownAttemptMayHaveLanded ? refusal : markRefusedBeforeApplying(refusal);
  }
}

function capitalized(kind: 'role' | 'group' | 'user'): string {
  return kind[0]!.toUpperCase() + kind.slice(1);
}

/**
 * The principal's raw (URL-encoded) document for `policyName`. An answer
 * with no body (a test double; the SDK always returns one) holds none.
 */
async function getInlinePolicyDocument(
  client: IAMClient,
  kind: 'role' | 'group' | 'user',
  name: string,
  policyName: string
): Promise<string | undefined> {
  switch (kind) {
    case 'role':
      return (
        await client.send(new GetRolePolicyCommand({ RoleName: name, PolicyName: policyName }))
      )?.PolicyDocument;
    case 'group':
      return (
        await client.send(new GetGroupPolicyCommand({ GroupName: name, PolicyName: policyName }))
      )?.PolicyDocument;
    case 'user':
      return (
        await client.send(new GetUserPolicyCommand({ UserName: name, PolicyName: policyName }))
      )?.PolicyDocument;
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * Another record of this stack writing `policyName` on the principal, shown
 * for a message; `undefined` for none. Principal names compare ignoring case
 * (IAM holds them unique that way), policy names exactly. No bound view (a
 * caller outside a deploy) is no holder.
 */
function stackRecordHoldingName(
  logicalId: string,
  [kind, name]: InlinePolicyPrincipal,
  policyName: string
): string | undefined {
  const view = getStackRecords();
  if (view === undefined) return undefined;
  const target = name.toLowerCase();
  const names = (value: unknown): boolean =>
    strings(value).some((entry) => entry.toLowerCase() === target);
  for (const [lid, record] of view.live()) {
    if (lid === logicalId) continue;
    const properties = record.properties ?? {};
    let holds = false;
    if (record.resourceType === 'AWS::IAM::Policy') {
      holds = record.physicalId === policyName && names(properties[LIST_KEY[kind]]);
    } else if (record.resourceType === PRINCIPAL_TYPE[kind]) {
      const policies = Array.isArray(properties['Policies']) ? properties['Policies'] : [];
      holds =
        record.physicalId.toLowerCase() === target &&
        policies.some(
          (policy) =>
            policy !== null &&
            typeof policy === 'object' &&
            (policy as Record<string, unknown>)['PolicyName'] === policyName
        );
    } else if (record.resourceType === STANDALONE_TYPE[kind]) {
      const principal = properties[NAME_KEY[kind]];
      holds =
        properties['PolicyName'] === policyName &&
        typeof principal === 'string' &&
        principal.toLowerCase() === target;
    }
    if (holds) return logicalIdShown(lid);
  }
  return undefined;
}

/**
 * Is the held document this logical id's own write: equal in content to what
 * it sends, after a put of this dispatch that may have landed, or naming the
 * same principal and name in a bag the rollback journal keeps for it?
 */
async function isOwnLeftover(
  logicalId: string,
  [kind, name]: InlinePolicyPrincipal,
  policyName: string,
  policyDocument: string,
  held: string,
  log: MaskedLogSinks
): Promise<boolean> {
  const lookup = getPriorAttempts(logicalId);
  if (lookup === undefined) return false;
  let decoded: unknown;
  try {
    decoded = JSON.parse(decodeURIComponent(held));
  } catch {
    return false;
  }
  const heldKey = policyContentKey(decoded);
  if (policyContentKey(policyDocument) !== heldKey) return false;
  if (lookup.possiblyLanded()) return true;
  let attempts: ReadonlyArray<Record<string, unknown>>;
  try {
    attempts = await lookup.attempts();
  } catch (error) {
    log.debug(
      `IAM policy ${logicalId}: rollback journal read failed: ${describeAwsFailure(error).detail}`
    );
    return false;
  }
  const target = name.toLowerCase();
  return attempts.some(
    (bag) =>
      bag['PolicyName'] === policyName &&
      strings(bag[LIST_KEY[kind]]).some((entry) => entry.toLowerCase() === target) &&
      policyContentKey(bag['PolicyDocument']) === heldKey
  );
}
