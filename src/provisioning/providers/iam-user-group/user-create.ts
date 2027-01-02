import { clearOwnWriteRemovals } from '../../own-write-removals.js';
import type { IAMUserGroupProvider } from '../iam-user-group-provider.js';
import {
  CreateUserCommand,
  DeleteUserCommand,
  GetUserCommand,
  AttachUserPolicyCommand,
  PutUserPolicyCommand,
  CreateLoginProfileCommand,
  UpdateLoginProfileCommand,
  AddUserToGroupCommand,
  DeleteLoginProfileCommand,
  NoSuchEntityException,
  PutUserPermissionsBoundaryCommand,
  DeleteUserPermissionsBoundaryCommand,
  type User,
} from '@aws-sdk/client-iam';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { acceptingOwnReplay } from '../ambiguous-create.js';
import { generateResourceNameWithFallback } from '../../resource-name.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { iamEntityLeftByThisCreate, isEntityAlreadyExists } from '../iam-replay-adopt.js';
import { readPrincipalLists } from '../../iam-policy-targets.js';
import { assertInlinePolicyAttachTargets } from '../iam-policy/principal-identity.js';
import { RecordedIdentityError } from '../../recorded-identity.js';
import type { ResourceCreateResult } from '../../../types/resource.js';
import { definedAttributes } from '../../attribute-map.js';
import {
  userOrGroupIdentityToken,
  PROFILE_SETTLING_ERROR,
  LOGIN_PROFILE_SETTLING_MESSAGE,
  USER_NAME_MAX_LENGTH,
} from './shared.js';
import { maxSigninSessionDurationToSend } from './login-profile-restore.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

export function userCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): {
  desiredTags: CfnTagEntry[];
  groups: { lists: ReturnType<typeof readPrincipalLists<'Groups'>>['lists'] };
} {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const groups = readPrincipalLists({ Groups: properties['Groups'] });
  if ('malformed' in groups) {
    throw new ProvisioningError(
      `Groups of IAM user ${logicalId} is not a list of IAM group names — no user was created`,
      resourceType,
      logicalId
    );
  }
  return { desiredTags, groups };
}

export async function userCreateReadChecks(
  this: IAMUserGroupProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<{
  desiredTags: CfnTagEntry[];
  groups: ReturnType<typeof userCreatePreflight>['groups'];
  userName: string;
}> {
  const { desiredTags, groups } = userCreatePreflight(logicalId, resourceType, properties);

  const userName = generateResourceNameWithFallback(
    properties['UserName'] as string | undefined,
    logicalId,
    { maxLength: USER_NAME_MAX_LENGTH }
  );

  try {
    await assertInlinePolicyAttachTargets({
      client: this.iamClient,
      principals: (groups.lists.Groups ?? []).map((g) => ['group', g] as const),
      policyLogicalId: logicalId,
      physicalId: userName,
      owner: { label: 'IAM user', resourceType, membership: true },
    });
  } catch (error) {
    if (error instanceof RecordedIdentityError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create IAM user ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          userName,
          cause
        )
    );
  }
  return { desiredTags, groups, userName };
}

export async function createUser(
  this: IAMUserGroupProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  const { value: v } = log;
  log.debug(`Creating IAM user ${logicalId}`);
  const { desiredTags, groups, userName } = await userCreateReadChecks.call(
    this,
    logicalId,
    resourceType,
    properties,
    log
  );
  // Clear any note an earlier throwing update left, so this create's capture does not read it.
  clearOwnWriteRemovals('AWS::IAM::User', userName);

  let leftBehind = false;
  let createdUserIdentity: string | undefined;
  try {
    const createParams: {
      UserName: string;
      Path?: string;
      Tags?: Array<{ Key: string; Value: string }>;
    } = {
      UserName: userName,
    };

    if (properties['Path']) {
      createParams.Path = properties['Path'] as string;
    }

    if (properties['Tags'] !== undefined && properties['Tags'] !== null) {
      createParams.Tags = desiredTags;
    }

    const createClient = await this.createClient.get();
    let user: User | undefined;
    let adopted = false;
    try {
      user = (await createClient.send(new CreateUserCommand(createParams))).User;
    } catch (createError) {
      // On replay the other wiring calls are safe to repeat; `CreateLoginProfile` is not
      // (`EntityAlreadyExists`).
      user = await iamEntityLeftByThisCreate({
        logicalId,
        resourceType,
        noun: 'user',
        displayName: userName,
        createError,
        namesThisEntity: (reported) => reported === userName,
        read: async () =>
          (await this.iamClient.send(new GetUserCommand({ UserName: userName }))).User,
        identityOf: (live) => userOrGroupIdentityToken(live?.UserId),
        log,
      });
      if (user === undefined) throw createError;
      adopted = true;
    }
    leftBehind = true;
    createdUserIdentity = userOrGroupIdentityToken(user?.UserId);
    if (!adopted) {
      reportCreatedResource(logicalId, resourceType, userName, createdUserIdentity);
    }

    try {
      const permissionsBoundary = properties['PermissionsBoundary'] as string | undefined;
      if (permissionsBoundary) {
        await this.iamClient.send(
          new PutUserPermissionsBoundaryCommand({
            UserName: userName,
            PermissionsBoundary: permissionsBoundary,
          })
        );
        log.debug(`Set permissions boundary on user ${v(userName)}`);
      }

      const loginProfile = properties['LoginProfile'] as
        | { Password: string; PasswordResetRequired?: boolean; MaxSigninSessionDuration?: unknown }
        | undefined;
      if (loginProfile) {
        const profile = {
          UserName: userName,
          Password: loginProfile.Password,
          PasswordResetRequired: loginProfile.PasswordResetRequired ?? false,
          ...maxSigninSessionDurationToSend(loginProfile, undefined).members,
        };
        try {
          await acceptingOwnReplay(
            new CreateLoginProfileCommand(profile),
            (command) => this.iamClient.send(command),
            // The profile of a user this create made can only be what this same call set.
            (error) => !adopted && isEntityAlreadyExists(error)
          );
          log.debug(`Created login profile for user ${v(userName)}`);
        } catch (profileError) {
          // Set an adopted user's login profile to the declared one: never succeed on a password
          // nobody confirmed.
          if (!adopted || !isEntityAlreadyExists(profileError)) throw profileError;
          try {
            await this.iamClient.send(new UpdateLoginProfileCommand(profile));
          } catch (updateError) {
            if ((updateError as { name?: unknown } | null)?.name !== PROFILE_SETTLING_ERROR) {
              throw updateError;
            }
            throw new Error(LOGIN_PROFILE_SETTLING_MESSAGE, { cause: updateError });
          }
          log.debug(`Updated login profile for user ${v(userName)}`);
        }
      }

      const managedPolicyArns = properties['ManagedPolicyArns'] as string[] | undefined;
      if (managedPolicyArns && Array.isArray(managedPolicyArns)) {
        for (const policyArn of managedPolicyArns) {
          throwIfDeadlineExpired();
          await this.iamClient.send(
            new AttachUserPolicyCommand({
              UserName: userName,
              PolicyArn: policyArn,
            })
          );
          log.debug(`Attached managed policy ${v(policyArn)} to user ${v(userName)}`);
        }
      }

      const userGroups = groups.lists.Groups;
      if (userGroups) {
        for (const groupName of userGroups) {
          throwIfDeadlineExpired();
          await this.iamClient.send(
            new AddUserToGroupCommand({
              UserName: userName,
              GroupName: groupName,
            })
          );
          log.debug(`Added user ${v(userName)} to group ${v(groupName)}`);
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
            new PutUserPolicyCommand({
              UserName: userName,
              PolicyName: policy.PolicyName,
              PolicyDocument: policyDoc,
            })
          );
          log.debug(`Added inline policy ${v(policy.PolicyName)} to user ${v(userName)}`);
        }
      }
    } catch (innerError) {
      if (!adopted) {
        try {
          await continueAfterDeadline(async () => {
            await this.removeUserFromAllGroups(userName, log);
            await this.detachAllUserPolicies(userName, log);
            await this.deleteAllUserInlinePolicies(userName, log);
            try {
              await this.iamClient.send(new DeleteLoginProfileCommand({ UserName: userName }));
            } catch (err) {
              if (!(err instanceof NoSuchEntityException)) throw err;
            }
            try {
              await this.iamClient.send(
                new DeleteUserPermissionsBoundaryCommand({ UserName: userName })
              );
            } catch (err) {
              if (!(err instanceof NoSuchEntityException)) throw err;
            }
            await this.iamClient.send(new DeleteUserCommand({ UserName: userName }));
            retractCreatedResource(logicalId, resourceType, userName);
            leftBehind = false;
            log.debug(
              `Cleaned up partially-created IAM user ${logicalId} (${v(userName)}) after wiring failure`
            );
          });
        } catch (cleanupError) {
          // The user name can be a resolved secret: use `pasteableAwsCommand` with the masker,
          // which withholds it rather than printing `***`.
          const aws = pasteableAwsCommand(log.mask);
          const cleanupHead = `Failed to clean up partially-created IAM user ${logicalId} (${v(userName)}): `;
          log.warn(
            `${cleanupHead}${this.cleanupFailureText(cleanupHead, cleanupError, log)} Manual deletion may be required before the next deploy: remove from groups, detach managed policies, delete inline policies, delete login profile (${aws`aws iam delete-login-profile --user-name ${userName}`.render()}), remove permissions boundary (${aws`aws iam delete-user-permissions-boundary --user-name ${userName}`.render()}), then ${aws`aws iam delete-user --user-name ${userName}`.render()}`
          );
        }
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    log.debug(`Successfully created IAM user ${logicalId}: ${v(userName)}`);

    return {
      physicalId: userName,
      attributes: {
        Arn: user?.Arn,
        ...definedAttributes({ UserId: createdUserIdentity }),
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create IAM user ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          userName,
          cause
        )
    );
    if (leftBehind) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, userName, createdUserIdentity);
    }
    throw thrown;
  }
}
