import {
  GetGroupPolicyCommand,
  GetRolePolicyCommand,
  GetUserPolicyCommand,
  NoSuchEntityException,
  type IAMClient,
} from '@aws-sdk/client-iam';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { describeAwsFailure, safeStringify } from '../../../utils/aws-failure-text.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  getPriorAttempts,
  markRefusedBeforeApplying,
} from '../../../deployment/prior-attempt-scope.js';
import { isAccessDeniedError } from '../../name-lookup.js';
import { policyContentKey } from '../../policy-document-content.js';
import { stackRecordHoldingKey } from '../../foreign-create-holder.js';
import type { JournaledWrite } from '../../../deployment/stack-records-scope.js';
import { PRINCIPAL_READ_CONCURRENCY } from './principal-identity.js';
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
 * - this logical id's own leftover: the document a put of THIS dispatch sent
 *   and got no definite answer for (`notePossiblyLanded`), or the one a bag
 *   the stack's rollback journal keeps for an earlier failed or interrupted
 *   attempt sent, on the same principal under the same name;
 * - this logical id's own record: the old policy of its own create-first
 *   replacement (or, on a rollback replay, the forward deploy's copy);
 * - on a rollback replay (`replayingState`), also the replayed journal's
 *   writes. Any other holder refuses there too;
 * - the copy a destroy-then-create replacement is about to delete
 *   (`replaced`, go-to-k/cdkd#7632): the check runs before that delete
 *   through `refuseCreateAfterReads`, while the old copy still holds its name.
 *
 * A read refused with 403 warns and creates, as before this check (the
 * deploying role may lack `iam:Get*Policy`); any other read failure is thrown
 * for the engine's retry, marked as applying nothing.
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
  /** The copy a replacement deletes after this check (go-to-k/cdkd#7632). */
  replaced?: JournaledWrite | undefined;
}): Promise<void> {
  const { logicalId, policyName, log } = args;
  const v = log.value;
  const reads = await readHolders(args.client, args.principals, policyName);
  for (const [index, principal] of args.principals.entries()) {
    const [kind, name] = principal;
    const read = reads[index]!;
    if (read.status === 'rejected') {
      const error: unknown = read.reason;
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
      // Anything else (a throttle, a 5xx) is left to the engine's retry, as a
      // put failure is; nothing was sent, so the attempt is no evidence.
      // Unless an earlier put of this dispatch may have landed: its bag is the
      // next deploy's only evidence of that write.
      const readFailure = markHolderReadFailure(error);
      throw getPriorAttempts(logicalId)?.possiblyLanded() === true
        ? readFailure
        : markRefusedBeforeApplying(readFailure);
    }
    const held = read.value;
    if (held === ABSENT) continue;

    const sibling = stackRecordHoldingName(principal, policyName, args.replayingState);
    if (sibling !== undefined) {
      log.debug(
        `IAM policy ${logicalId}: this stack's ${sibling} already writes inline policy ` +
          `${v(policyName)} on ${kind} ${v(name)}; putting it`
      );
      continue;
    }
    if (args.replaced !== undefined && writeHoldsName(args.replaced, principal, policyName)) {
      log.debug(
        `IAM policy ${logicalId}: the copy this replacement deletes next holds inline policy ` +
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
    const refusal = new ForeignInlinePolicyError(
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
    );
    markNonRetryable(refusal);
    // Nothing was applied, so the journal must not keep this attempt's bag as
    // evidence; unless an earlier put of this dispatch may have landed.
    throw ownAttemptMayHaveLanded ? refusal : markRefusedBeforeApplying(refusal);
  }
}

/** The refusal {@link assertNoForeignInlinePolicy} throws; the create rethrows it as is. */
export class ForeignInlinePolicyError extends ProvisioningError {}

const holderReadFailures = new WeakSet<object>();

function markHolderReadFailure(error: unknown): Error {
  const wrapped = error instanceof Error ? error : new Error(safeStringify(error));
  holderReadFailures.add(wrapped);
  return wrapped;
}

/**
 * Whether `error` is a held-name READ that failed: no put was sent, so it is
 * never a write that may have landed.
 */
export function isHolderReadFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && holderReadFailures.has(error);
}

/** A principal that holds no inline policy of the name. */
const ABSENT = Symbol('absent');

/**
 * Every principal's held document, at most {@link PRINCIPAL_READ_CONCURRENCY}
 * reads at a time, each settled before any verdict is acted on.
 */
async function readHolders(
  client: IAMClient,
  principals: readonly InlinePolicyPrincipal[],
  policyName: string
): Promise<Array<PromiseSettledResult<string | typeof ABSENT>>> {
  const results: Array<PromiseSettledResult<string | typeof ABSENT>> = new Array(principals.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < principals.length) {
      const index = next++;
      const [kind, name] = principals[index]!;
      try {
        results[index] = {
          status: 'fulfilled',
          value: await getInlinePolicyDocument(client, kind, name, policyName),
        };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PRINCIPAL_READ_CONCURRENCY, principals.length) }, worker)
  );
  return results;
}

function capitalized(kind: 'role' | 'group' | 'user'): string {
  return kind[0]!.toUpperCase() + kind.slice(1);
}

/**
 * The principal's raw (URL-encoded) document for `policyName`; NoSuchEntity
 * when it holds none. `PolicyDocument` is a REQUIRED member of every
 * `Get*Policy` answer, so one without it comes only from a test double, which
 * answers every call alike: it reads as no holder, the pre-#7432 behaviour.
 */
async function getInlinePolicyDocument(
  client: IAMClient,
  kind: 'role' | 'group' | 'user',
  name: string,
  policyName: string
): Promise<string | typeof ABSENT> {
  let answer: { PolicyDocument?: string | undefined } | undefined;
  switch (kind) {
    case 'role':
      answer = await client.send(
        new GetRolePolicyCommand({ RoleName: name, PolicyName: policyName })
      );
      break;
    case 'group':
      answer = await client.send(
        new GetGroupPolicyCommand({ GroupName: name, PolicyName: policyName })
      );
      break;
    case 'user':
      answer = await client.send(
        new GetUserPolicyCommand({ UserName: name, PolicyName: policyName })
      );
      break;
  }
  return answer?.PolicyDocument ?? ABSENT;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * A record of this stack writing `policyName` on the principal, shown for a
 * message; `undefined` for none (`foreign-create-holder.ts`, go-to-k/cdkd#7433:
 * this logical id's own record counts, as the old policy of a create-first
 * replacement). Principal names compare ignoring case (IAM holds them unique
 * that way), policy names exactly.
 */
function stackRecordHoldingName(
  principal: InlinePolicyPrincipal,
  policyName: string,
  replayingState: boolean
): string | undefined {
  return stackRecordHoldingKey(replayingState, (write) =>
    writeHoldsName(write, principal, policyName)
  );
}

/** Whether one record or journaled write puts `policyName` on the principal. */
function writeHoldsName(
  write: JournaledWrite,
  [kind, name]: InlinePolicyPrincipal,
  policyName: string
): boolean {
  const target = name.toLowerCase();
  const names = (value: unknown): boolean =>
    strings(value).some((entry) => entry.toLowerCase() === target);
  const properties = write.properties ?? {};
  const physicalId = typeof write.physicalId === 'string' ? write.physicalId : '';
  if (write.resourceType === 'AWS::IAM::Policy') {
    // A pre-#1658 record's id is `<name>:<principal>`.
    const recorded =
      typeof properties['PolicyName'] === 'string'
        ? properties['PolicyName']
        : physicalId.split(':')[0];
    return recorded === policyName && names(properties[LIST_KEY[kind]]);
  }
  if (write.resourceType === PRINCIPAL_TYPE[kind]) {
    const policies = Array.isArray(properties['Policies']) ? properties['Policies'] : [];
    return (
      physicalId.toLowerCase() === target &&
      policies.some(
        (policy) =>
          policy !== null &&
          typeof policy === 'object' &&
          (policy as Record<string, unknown>)['PolicyName'] === policyName
      )
    );
  }
  if (write.resourceType === STANDALONE_TYPE[kind]) {
    const principal = properties[NAME_KEY[kind]];
    return (
      properties['PolicyName'] === policyName &&
      typeof principal === 'string' &&
      principal.toLowerCase() === target
    );
  }
  return false;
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
  // This dispatch's own put, which sent this very document.
  if (lookup.possiblyLanded() && policyContentKey(policyDocument) === heldKey) return true;
  let attempts: ReadonlyArray<Record<string, unknown>>;
  try {
    attempts = await lookup.attempts();
  } catch (error) {
    log.debug(
      `IAM policy ${logicalId}: rollback journal read failed: ${describeAwsFailure(error).detail}`
    );
    return false;
  }
  // An earlier deploy's failed attempt: what it SENT, which the template may
  // have changed since.
  const target = name.toLowerCase();
  return attempts.some(
    (bag) =>
      bag['PolicyName'] === policyName &&
      strings(bag[LIST_KEY[kind]]).some((entry) => entry.toLowerCase() === target) &&
      policyContentKey(bag['PolicyDocument']) === heldKey
  );
}
