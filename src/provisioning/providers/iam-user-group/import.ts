import type { IAMUserGroupProvider } from '../iam-user-group-provider.js';
import { GetUserCommand, GetGroupCommand, NoSuchEntityException } from '@aws-sdk/client-iam';
import { definedAttributes } from '../../attribute-map.js';
import { userOrGroupIdentityToken } from './shared.js';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';

export async function importImpl(
  this: IAMUserGroupProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  switch (input.resourceType) {
    case 'AWS::IAM::User':
      return this.importUser(input);
    case 'AWS::IAM::Group':
      return this.importGroup(input);
    case 'AWS::IAM::UserToGroupAddition':
      return this.importUserToGroupAddition(input);
    default:
      return null;
  }
}

export async function importUser(
  this: IAMUserGroupProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'UserName');
  if (explicit) {
    try {
      const resp = await this.iamClient.send(new GetUserCommand({ UserName: explicit }));
      // Record Arn and UserId: a built ARN drops a non-/ Path, and delete compares the UserId.
      return {
        physicalId: explicit,
        attributes: definedAttributes({
          Arn: resp.User?.Arn,
          UserId: userOrGroupIdentityToken(resp.User?.UserId),
        }),
      };
    } catch (err) {
      if (err instanceof NoSuchEntityException) return null;
      throw err;
    }
  }

  // No aws:cdk:path tag walk: AWS rejects aws:-prefixed tag writes, so the tag never exists.
  return null;
}

export async function importGroup(
  this: IAMUserGroupProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'GroupName');
  if (explicit) {
    try {
      const resp = await this.iamClient.send(new GetGroupCommand({ GroupName: explicit }));
      return {
        physicalId: explicit,
        attributes: definedAttributes({
          Arn: resp.Group?.Arn,
          GroupId: userOrGroupIdentityToken(resp.Group?.GroupId),
        }),
      };
    } catch (err) {
      if (err instanceof NoSuchEntityException) return null;
      throw err;
    }
  }

  // IAM groups are not taggable, so without an override or template name there is no reliable
  // match.
  return null;
}

// eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
export async function importUserToGroupAddition(
  this: IAMUserGroupProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    return { physicalId: input.knownPhysicalId, attributes: {} };
  }
  return null;
}
