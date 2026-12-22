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

export async function create(
  this: IAMPolicyProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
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

  const attached: AttachedPrincipals = { roles: [], groups: [], users: [] };
  try {
    await createReadChecks.call(this, logicalId, resourceType, policyName, policyDoc, principals, {
      replayingState: context?.replayingState === true,
      log,
    });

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

    const physicalId = policyName;

    deferIamPropagationSettle(logicalId, resourceType, physicalId);
    return {
      physicalId,
      attributes: {
        PolicyName: policyName,
      },
    };
  } catch (error) {
    if (error instanceof RecordedIdentityError) throw error;
    if (error instanceof ForeignInlinePolicyError) throw error;
    // A put with no definite answer may have landed; note it so a retry recognizes its own policy.
    if (!isHolderReadFailure(error) && isAmbiguousOutcomeError(error)) {
      getPriorAttempts(logicalId)?.notePossiblyLanded();
    }
    // Not marked for --revert-failed: delete() walks every recorded principal, including ones
    // holding a same-named foreign policy.
    // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
    await continueAfterDeadline(() =>
      this.detachPartialPolicy(logicalId, policyName, attached, log, context?.maskSecrets)
    );
    throw wrapPolicyCreateError(this, logicalId, resourceType, policyName, principals, log, error);
  }
}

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

  const policyDoc =
    typeof policyDocument === 'string' ? policyDocument : JSON.stringify(policyDocument);

  const principals: InlinePolicyPrincipal[] = [
    ...(roles ?? []).map((name) => ['role', name] as const),
    ...(groups ?? []).map((name) => ['group', name] as const),
    ...(users ?? []).map((name) => ['user', name] as const),
  ];
  return { policyName, policyDoc, roles, groups, users, principals };
}

async function createReadChecks(
  this: IAMPolicyProvider,
  logicalId: string,
  resourceType: string,
  policyName: string,
  policyDoc: string,
  principals: readonly InlinePolicyPrincipal[],
  options: { replayingState: boolean; log: MaskedLogSinks; replaced?: JournaledWrite }
): Promise<void> {
  await assertInlinePolicyAttachTargets({
    client: this.iamClient,
    principals,
    policyLogicalId: logicalId,
    physicalId: policyName,
  });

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

function wrapPolicyCreateError(
  provider: IAMPolicyProvider,
  logicalId: string,
  resourceType: string,
  policyName: string,
  principals: readonly InlinePolicyPrincipal[],
  log: MaskedLogSinks,
  error: unknown
): Error {
  if (error instanceof RecordedIdentityError || error instanceof ForeignInlinePolicyError) {
    return error;
  }
  const cause = error instanceof Error ? error : undefined;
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

export async function detachPartialPolicy(
  this: IAMPolicyProvider,
  logicalId: string,
  policyName: string,
  attached: AttachedPrincipals,
  sinks: MaskedLogSinks,
  maskSecrets: MaskerFn | undefined
): Promise<void> {
  const aws = pasteableAwsCommand(maskSecrets);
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
      const failure = describeAwsFailure(error);
      if (failure.redacted) {
        log.debug(
          `Failed to detach the partially-created IAM policy ${logicalId} (${v(policyName)}) from ${step.what}: ${failure.detail}`
        );
      }
      withheld ||= failure.redacted;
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
        // The pointer goes before the list: a period after the list would join the last pasteable
        // command.
        `it is removed by hand${withheld && verbosePointerSentence() ? ` (${VERBOSE_POINTER.replace(/\.$/, '')})` : ''}: ${failed.join('; ')}`
    );
  }
}
