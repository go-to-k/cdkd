import type { IAMRoleProvider } from '../iam-role-provider.js';
import {
  CreateRoleCommand,
  DeleteRoleCommand,
  GetRoleCommand,
  PutRolePolicyCommand,
  AttachRolePolicyCommand,
  type Role,
} from '@aws-sdk/client-iam';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generateResourceNameWithFallback } from '../../resource-name.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import { createMaskedLogSinks, withDerivedNameMasks } from '../../masked-retry-logger.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { iamEntityLeftByThisCreate } from '../iam-replay-adopt.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { roleIdentityToken } from './shared.js';
import { deferIamPropagationSettle } from '../../iam-propagation-settle.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

/** Must make no AWS call: a destroy-then-create replacement runs this before deleting the old role. */
export function createPreflight(
  this: IAMRoleProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { tags: CfnTagEntry[]; assumeRolePolicyDocument: unknown } {
  const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const assumeRolePolicyDocument = properties['AssumeRolePolicyDocument'];
  if (!assumeRolePolicyDocument) {
    throw new ProvisioningError(
      `AssumeRolePolicyDocument is required for IAM role ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { tags, assumeRolePolicyDocument };
}

export async function create(
  this: IAMRoleProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const { tags, assumeRolePolicyDocument } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  const roleName = generateResourceNameWithFallback(
    properties['RoleName'] as string | undefined,
    logicalId,
    { maxLength: 64 }
  );
  // The physical name is rewritten from the template value, so mask it as a needle when that value
  // is a secret.
  const log = withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    [[properties['RoleName'], roleName]]
  );
  const { value: v } = log;
  log.debug(`Creating IAM role ${logicalId}`);

  // Mark only a role left behind: set once CreateRole returns (or a replay adopts it), cleared if
  // cleanup deletes it.
  let leftBehind = false;
  let createdRoleIdentity: string | undefined;
  try {
    const policyDocument =
      typeof assumeRolePolicyDocument === 'string'
        ? assumeRolePolicyDocument
        : JSON.stringify(assumeRolePolicyDocument);

    const createParams: {
      RoleName: string;
      AssumeRolePolicyDocument: string;
      Description?: string;
      MaxSessionDuration?: number;
      MaxSigninSessionDuration?: number;
      Path?: string;
      PermissionsBoundary?: string;
      Tags?: Array<{ Key: string; Value: string }>;
    } = {
      RoleName: roleName,
      AssumeRolePolicyDocument: policyDocument,
    };

    if (properties['Description']) {
      createParams.Description = properties['Description'] as string;
    }
    if (properties['MaxSessionDuration']) {
      createParams.MaxSessionDuration = properties['MaxSessionDuration'] as number;
    }
    if (properties['MaxSigninSessionDuration'] !== undefined) {
      createParams.MaxSigninSessionDuration = properties['MaxSigninSessionDuration'] as number;
    }
    if (properties['Path']) {
      createParams.Path = properties['Path'] as string;
    }
    if (properties['PermissionsBoundary']) {
      createParams.PermissionsBoundary = properties['PermissionsBoundary'] as string;
    }
    // Tags must go on CreateRole itself so an SCP requiring aws:RequestTag on iam:CreateRole sees
    // them.
    if (tags.length > 0) {
      createParams.Tags = tags;
    }

    const createClient = await this.createClient.get();
    let role: Role | undefined;
    let adopted = false;
    try {
      role = (await createClient.send(new CreateRoleCommand(createParams))).Role;
    } catch (createError) {
      role = await iamEntityLeftByThisCreate({
        logicalId,
        resourceType,
        noun: 'role',
        displayName: roleName,
        createError,
        namesThisEntity: (reported) => reported === roleName,
        read: async () =>
          (await this.iamClient.send(new GetRoleCommand({ RoleName: roleName }))).Role,
        identityOf: (live) => roleIdentityToken(live?.RoleId),
        log,
      });
      if (role === undefined) throw createError;
      adopted = true;
    }
    leftBehind = true;
    createdRoleIdentity = roleIdentityToken(role?.RoleId);
    if (!adopted) {
      reportCreatedResource(logicalId, resourceType, roleName, createdRoleIdentity);
      log.debug(`Created IAM role: ${v(roleName)}`);
    }

    try {
      const managedPolicyArns = properties['ManagedPolicyArns'] as string[] | undefined;
      if (managedPolicyArns && Array.isArray(managedPolicyArns)) {
        for (const policyArn of managedPolicyArns) {
          throwIfDeadlineExpired();
          await this.iamClient.send(
            new AttachRolePolicyCommand({
              RoleName: roleName,
              PolicyArn: policyArn,
            })
          );
          log.debug(`Attached managed policy ${v(policyArn)} to role ${v(roleName)}`);
        }
      }

      const policies = properties['Policies'] as
        | Array<{ PolicyName: string; PolicyDocument: unknown }>
        | undefined;
      if (policies && Array.isArray(policies)) {
        for (const policy of policies) {
          const policyDoc =
            typeof policy.PolicyDocument === 'string'
              ? policy.PolicyDocument
              : JSON.stringify(policy.PolicyDocument);

          throwIfDeadlineExpired();
          await this.iamClient.send(
            new PutRolePolicyCommand({
              RoleName: roleName,
              PolicyName: policy.PolicyName,
              PolicyDocument: policyDoc,
            })
          );
          log.debug(`Added inline policy ${v(policy.PolicyName)} to role ${v(roleName)}`);
        }
      }
    } catch (innerError) {
      // Never strip an adopted role: its identity was read once and these calls go by name.
      if (!adopted) {
        try {
          // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
          await continueAfterDeadline(async () => {
            await this.detachAllManagedPolicies(roleName, log);
            await this.deleteAllInlinePolicies(roleName, log);
            await this.iamClient.send(new DeleteRoleCommand({ RoleName: roleName }));
            retractCreatedResource(logicalId, resourceType, roleName);
            leftBehind = false;
            log.debug(
              `Cleaned up partially-created IAM role ${logicalId} (${v(roleName)}) after wiring failure`
            );
          });
        } catch (cleanupError) {
          // The name can be a secret: build commands with pasteableAwsCommand and the masker.
          // Quote <arn>/<name>; bare, they are shell redirections.
          const aws = pasteableAwsCommand(log.mask);
          const cleanupFailure = describeAwsFailure(cleanupError);
          const cleanupHead = `Failed to clean up partially-created IAM role ${logicalId} (${v(roleName)}): `;
          if (cleanupFailure.redacted) log.debug(`${cleanupHead}${v(cleanupFailure.detail)}`);
          log.warn(
            `${cleanupHead}${cleanupFailure.redacted ? `${v(cleanupFailure.summary)} ` : `${v(cleanupFailure.detail)}. `}Manual deletion may be required before the next deploy: detach managed policies (${aws`aws iam list-attached-role-policies --role-name ${roleName}`.render()} then ${aws`aws iam detach-role-policy --role-name ${roleName} --policy-arn '<arn>'`.render()}), delete inline policies (${aws`aws iam list-role-policies --role-name ${roleName}`.render()} then ${aws`aws iam delete-role-policy --role-name ${roleName} --policy-name '<name>'`.render()}), then ${aws`aws iam delete-role --role-name ${roleName}`.render()}`
          );
        }
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    log.debug(`Successfully created IAM role ${logicalId}: ${v(roleName)}`);

    const attributes = {
      Arn: role?.Arn,
      RoleId: role?.RoleId,
    };

    deferIamPropagationSettle(logicalId, resourceType, roleName);
    return {
      physicalId: roleName,
      attributes,
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(log.mask, error, (text) => {
      const built = new ProvisioningError(
        `Failed to create IAM role ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        roleName,
        cause
      );
      return leftBehind
        ? markCreatedBeforeFailure(built, logicalId, resourceType, roleName, createdRoleIdentity)
        : built;
    });
  }
}
