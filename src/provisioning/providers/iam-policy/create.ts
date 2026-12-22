import type { IAMPolicyProvider } from '../iam-policy-provider.js';
import {
  PutRolePolicyCommand,
  DeleteRolePolicyCommand,
  PutGroupPolicyCommand,
  DeleteGroupPolicyCommand,
  PutUserPolicyCommand,
  DeleteUserPolicyCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import {
  describeAwsFailure,
  VERBOSE_POINTER,
  verbosePointerSentence,
} from '../../../utils/aws-failure-text.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import type {
  CreateContext,
  RefuseCreateAfterReadsContext,
  ResourceCreateResult,
} from '../../../types/resource.js';
import type { JournaledWrite } from '../../../deployment/stack-records-scope.js';
import { type AttachedPrincipals, readPolicyTargetLists } from './shared.js';
import { RecordedIdentityError } from '../../recorded-identity.js';
import { assertInlinePolicyAttachTargets } from './principal-identity.js';
import { deferIamPropagationSettle } from '../../iam-propagation-settle.js';
import { isAmbiguousOutcomeError } from '../../../deployment/retryable-errors.js';
import { getPriorAttempts } from '../../../deployment/prior-attempt-scope.js';
import {
  assertNoForeignInlinePolicy,
  ForeignInlinePolicyError,
  isHolderReadFailure,
  type InlinePolicyPrincipal,
} from './existing-holder.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

/**
 * `create()`'s pre-flight: every check it makes on the bag before any AWS
 * call. It makes no call, so a destroy-then-create replacement runs it before
 * deleting the old policy (`refuseCreate`, go-to-k/cdkd#7627).
 */
export function createPreflight(
  this: IAMPolicyProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): {
  policyDocument: unknown;
  roles: string[] | undefined;
  groups: string[] | undefined;
  users: string[] | undefined;
} {
  const policyDocument = properties['PolicyDocument'];
  const targets = readPolicyTargetLists(properties);
  if ('malformed' in targets) {
    // cfn-verdict: iam-policy-targets-not-list (dated in scripts/cfn-verdicts.ts, #8006)
    // CloudFormation rejects a non-list here too; refused before any call.
    throw new ProvisioningError(
      `${targets.malformed.join(' / ')} of IAM policy ${logicalId} is not a list of IAM ` +
        `names — no inline policy was attached`,
      resourceType,
      logicalId
    );
  }
  const { roles, groups, users } = targets;

  if (!policyDocument) {
    throw new ProvisioningError(
      `PolicyDocument is required for IAM policy ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  // At least one of Roles, Groups, or Users must be specified
  const hasTargets =
    (roles && roles.length > 0) || (groups && groups.length > 0) || (users && users.length > 0);
  if (!hasTargets) {
    throw new ProvisioningError(
      `At least one of Roles, Groups, or Users is required for IAM policy ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  return { policyDocument, roles, groups, users };
}

/**
 * Create an IAM inline policy
 */
export async function create(
  this: IAMPolicyProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  // Issue #2177: ONE masked sink per operation (the `ssm-parameter-provider.ts`
  // shape), and every bag-derived value masked RAW as well. Absent context
  // means identity.
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  const { value: v } = log;
  log.debug(`Creating IAM policy ${logicalId}`);

  const { policyName, policyDoc, roles, groups, users, principals } = createRequest.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  // go-to-k/cdkd#4583: the principals whose Put*Policy RETURNED, the only
  // ones a failed create may detach the policy from again.
  const attached: AttachedPrincipals = { roles: [], groups: [], users: [] };
  try {
    await createReadChecks.call(this, logicalId, resourceType, policyName, policyDoc, principals, {
      replayingState: context?.replayingState === true,
      log,
    });

    // Attach policy to all roles
    // Note: AWS::IAM::Policy in CloudFormation is actually an inline policy
    if (roles) {
      for (const roleName of roles) {
        throwIfDeadlineExpired();
        await this.iamClient.send(
          new PutRolePolicyCommand({
            RoleName: roleName,
            PolicyName: policyName,
            PolicyDocument: policyDoc,
          })
        );
        attached.roles.push(roleName);
        log.debug(`Attached inline policy ${v(policyName)} to role ${v(roleName)}`);
      }
    }

    // Attach policy to all groups
    if (groups) {
      for (const groupName of groups) {
        throwIfDeadlineExpired();
        await this.iamClient.send(
          new PutGroupPolicyCommand({
            GroupName: groupName,
            PolicyName: policyName,
            PolicyDocument: policyDoc,
          })
        );
        attached.groups.push(groupName);
        log.debug(`Attached inline policy ${v(policyName)} to group ${v(groupName)}`);
      }
    }

    // Attach policy to all users
    if (users) {
      for (const userName of users) {
        throwIfDeadlineExpired();
        await this.iamClient.send(
          new PutUserPolicyCommand({
            UserName: userName,
            PolicyName: policyName,
            PolicyDocument: policyDoc,
          })
        );
        attached.users.push(userName);
        log.debug(`Attached inline policy ${v(policyName)} to user ${v(userName)}`);
      }
    }

    log.debug(`Successfully created IAM policy ${logicalId}: ${v(policyName)}`);

    // For inline policies, physical ID is the policy name
    const physicalId = policyName;

    // A custom resource downstream waits for IAM to propagate this write.
    deferIamPropagationSettle(logicalId, resourceType, physicalId);
    return {
      physicalId,
      attributes: {
        PolicyName: policyName,
      },
    };
  } catch (error) {
    // go-to-k/cdkd#6722: a principal compare refused before any put (nothing
    // attached), worded by cdkd with logical ids only, and marked.
    if (error instanceof RecordedIdentityError) throw error;
    // go-to-k/cdkd#7432: the held-name refusal, worded by cdkd and marked.
    if (error instanceof ForeignInlinePolicyError) throw error;
    // A put with no definite answer may have landed; an engine retry of this
    // dispatch then meets its own policy. A failed held-name read sent none.
    if (!isHolderReadFailure(error) && isAmbiguousOutcomeError(error)) {
      getPriorAttempts(logicalId)?.notePossiblyLanded();
    }
    // go-to-k/cdkd#4583: detach the policy from exactly the principals this
    // create attached it to. It is NOT marked for --revert-failed: delete()
    // walks every recorded principal, including one this create never
    // reached that may hold a same-named inline policy from elsewhere.
    // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
    await continueAfterDeadline(() =>
      this.detachPartialPolicy(logicalId, policyName, attached, log, context?.maskSecrets)
    );
    throw wrapPolicyCreateError(this, logicalId, resourceType, policyName, principals, log, error);
  }
}

/** What `create()` derives from the bag before any AWS call, its pre-flight included. */
function createRequest(
  this: IAMPolicyProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context: CreateContext | undefined
) {
  const policyName =
    (properties['PolicyName'] as string | undefined) ||
    generatedNameFor('AWS::IAM::Policy', logicalId);
  const { policyDocument, roles, groups, users } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  // Serialize policy document
  const policyDoc =
    typeof policyDocument === 'string' ? policyDocument : JSON.stringify(policyDocument);

  const principals: InlinePolicyPrincipal[] = [
    ...(roles ?? []).map((name) => ['role', name] as const),
    ...(groups ?? []).map((name) => ['group', name] as const),
    ...(users ?? []).map((name) => ['user', name] as const),
  ];
  return { policyName, policyDoc, roles, groups, users, principals };
}

/**
 * `create()`'s refusals made after an AWS read and before any put; never a
 * write. A destroy-then-create replacement awaits them before its delete too
 * (`refuseCreateAfterReads`, go-to-k/cdkd#7632), with `replaced` the copy it
 * deletes next.
 */
async function createReadChecks(
  this: IAMPolicyProvider,
  logicalId: string,
  resourceType: string,
  policyName: string,
  policyDoc: string,
  principals: readonly InlinePolicyPrincipal[],
  options: { replayingState: boolean; log: MaskedLogSinks; replaced?: JournaledWrite }
): Promise<void> {
  // go-to-k/cdkd#6722: every in-stack principal with a recorded identity id
  // that this deploy did not itself create or replace is read and compared
  // BEFORE any put; another holder of the name refuses the create with
  // nothing sent (a put to it would grant cdkd's policy to a stranger).
  await assertInlinePolicyAttachTargets({
    client: this.iamClient,
    principals,
    policyLogicalId: logicalId,
    physicalId: policyName,
  });

  // go-to-k/cdkd#7432: a principal already holding this name from another
  // owner refuses the create before any put, as CloudFormation does.
  await assertNoForeignInlinePolicy({
    client: this.iamClient,
    logicalId,
    resourceType,
    policyName,
    policyDocument: policyDoc,
    principals,
    replayingState: options.replayingState,
    log: options.log,
    ...(options.replaced !== undefined && { replaced: options.replaced }),
  });
}

/** The error `create()` throws for `error`, masked: a cdkd-worded refusal as is. */
function wrapPolicyCreateError(
  provider: IAMPolicyProvider,
  logicalId: string,
  resourceType: string,
  policyName: string,
  principals: readonly InlinePolicyPrincipal[],
  log: MaskedLogSinks,
  error: unknown
): Error {
  // go-to-k/cdkd#6722 / #7432: the principal compare and held-name refusals
  // are worded by cdkd and marked, so they are thrown as they are.
  if (error instanceof RecordedIdentityError || error instanceof ForeignInlinePolicyError) {
    return error;
  }
  const cause = error instanceof Error ? error : undefined;
  // AWS's own error text quotes the principal it refused, so every listed
  // principal name is a needle for the thrown message as well.
  const errorSinks = withDerivedNameMasks(
    provider.logger,
    log,
    principals.map(([, n]) => [n, n] as const)
  );
  return provider.wrapMaskedError(
    errorSinks.mask,
    error,
    (text) =>
      new ProvisioningError(
        `Failed to create IAM policy ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        policyName,
        cause
      )
  );
}

/**
 * go-to-k/cdkd#7632: `create()`'s read-then-refuse checks, awaited by a
 * destroy-then-create replacement before it deletes the old policy. Reads
 * only; the old copy (`context.replacedPhysicalId` / `replacedResourceType` /
 * `replacedProperties`) holding the name on a principal is this stack's own,
 * across a Type change from an inline policy kind too. A principal name the
 * state recorded redacted matches nothing, so that copy reads as foreign and
 * the replacement is refused before the delete (the old copy kept): the safe
 * side.
 */
export async function refuseCreateAfterReads(
  this: IAMPolicyProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: RefuseCreateAfterReadsContext
): Promise<void> {
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  const { policyName, policyDoc, principals } = createRequest.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  const replaced: JournaledWrite | undefined =
    context?.replacedPhysicalId === undefined
      ? undefined
      : {
          // The old copy's own type: across a Type change from an
          // AWS::IAM::RolePolicy / UserPolicy / GroupPolicy (or a principal's
          // `Policies`), its properties are that type's.
          resourceType: context.replacedResourceType ?? resourceType,
          physicalId: context.replacedPhysicalId,
          properties: context.replacedProperties,
        };
  try {
    await createReadChecks.call(this, logicalId, resourceType, policyName, policyDoc, principals, {
      replayingState: context?.replayingState === true,
      log,
      ...(replaced !== undefined && { replaced }),
    });
  } catch (error) {
    throw wrapPolicyCreateError(this, logicalId, resourceType, policyName, principals, log, error);
  }
}

/**
 * Remove the inline policy a failed `create()` attached, from the principals
 * whose put returned and no other (go-to-k/cdkd#4583). A principal that no
 * longer has it (NoSuchEntity) is clean. One the delete fails on is named in
 * a warning with its pasteable command; nothing is thrown, so the create's
 * own failure stays the error.
 */
export async function detachPartialPolicy(
  this: IAMPolicyProvider,
  logicalId: string,
  policyName: string,
  attached: AttachedPrincipals,
  sinks: MaskedLogSinks,
  maskSecrets: MaskerFn | undefined
): Promise<void> {
  const aws = pasteableAwsCommand(maskSecrets);
  // Each value masked RAW before interpolation: a short secret-derived name
  // falls below the whole-line masker's substring floor. The principal names
  // are needles too, since AWS's own error text quotes them
  // ("... on resource: role <name>").
  const log = withDerivedNameMasks(
    this.logger,
    sinks,
    [...attached.roles, ...attached.groups, ...attached.users].map((n) => [n, n] as const)
  );
  const { value: v } = log;
  const steps: Array<{ what: string; send: () => Promise<unknown>; command: string }> = [
    ...attached.roles.map((name) => ({
      what: `role ${v(name)}`,
      send: () =>
        this.iamClient.send(
          new DeleteRolePolicyCommand({ RoleName: name, PolicyName: policyName })
        ),
      command:
        aws`aws iam delete-role-policy --role-name ${name} --policy-name ${policyName}`.render(),
    })),
    ...attached.groups.map((name) => ({
      what: `group ${v(name)}`,
      send: () =>
        this.iamClient.send(
          new DeleteGroupPolicyCommand({ GroupName: name, PolicyName: policyName })
        ),
      command:
        aws`aws iam delete-group-policy --group-name ${name} --policy-name ${policyName}`.render(),
    })),
    ...attached.users.map((name) => ({
      what: `user ${v(name)}`,
      send: () =>
        this.iamClient.send(
          new DeleteUserPolicyCommand({ UserName: name, PolicyName: policyName })
        ),
      command:
        aws`aws iam delete-user-policy --user-name ${name} --policy-name ${policyName}`.render(),
    })),
  ];
  const failed: string[] = [];
  let withheld = false;
  for (const step of steps) {
    try {
      await step.send();
      log.debug(
        `Detached inline policy ${v(policyName)} from ${step.what} after the create failed`
      );
    } catch (error) {
      if (error instanceof NoSuchEntityException) continue;
      // An AWS-authored failure is named by its class at warn, and AWS's
      // text (a denied detach names the caller) goes to `debug`
      // (go-to-k/cdkd#2319).
      const failure = describeAwsFailure(error);
      if (failure.redacted) {
        log.debug(
          `Failed to detach the partially-created IAM policy ${logicalId} (${v(policyName)}) from ${step.what}: ${failure.detail}`
        );
      }
      // The class alone per step; the --verbose pointer once, after the list.
      withheld ||= failure.redacted;
      // The summary ends `<Class>.` plus the pointer, or bare `<Class>.` on a
      // `--verbose` run (go-to-k/cdkd#6162): drop both.
      const tail = ` ${VERBOSE_POINTER}`;
      const reason = !failure.redacted
        ? failure.detail
        : (failure.summary.endsWith(tail)
            ? failure.summary.slice(0, -tail.length)
            : failure.summary
          ).replace(/\.$/, '');
      failed.push(`${step.what} (${log.mask(reason)}): ${step.command}`);
    }
  }
  if (failed.length > 0) {
    log.warn(
      `Failed to detach the partially-created IAM policy ${logicalId} (${v(policyName)}) after ` +
        `its create failed; cdkd has no record of it, so it stays attached and granting until ` +
        // The pointer comes before the list: after it, a period would join
        // the last pasteable command.
        `it is removed by hand${withheld && verbosePointerSentence() ? ` (${VERBOSE_POINTER.replace(/\.$/, '')})` : ''}: ${failed.join('; ')}`
    );
  }
}
