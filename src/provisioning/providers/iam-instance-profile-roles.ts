import { GetInstanceProfileCommand, type IAMClient } from '@aws-sdk/client-iam';
import type { UpdateContext } from '../../types/resource.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  diffPrincipalNames,
  onlySecretDerived,
  readPrincipalLists,
  recordedPrincipalsRepair,
  SECRET_DERIVED_READ_LIVE,
} from '../iam-policy-targets.js';
import { compareMembershipWrites, type PolicyOwner } from './iam-policy/principal-identity.js';

const PROFILE_OWNER: PolicyOwner = {
  label: 'IAM instance profile',
  resourceType: 'AWS::IAM::InstanceProfile',
  membership: true,
};

/**
 * Delete compares no roles on purpose: IAM needs them removed, and refusing would leave the
 * profile undeletable.
 */
export async function compareProfileRoleWrites(params: {
  client: IAMClient;
  logicalId: string;
  physicalId: string;
  added: readonly string[];
  removed: readonly string[];
  warn: (message: string) => void;
}): Promise<(roleName: string) => boolean> {
  const skip = await compareMembershipWrites({
    client: params.client,
    owner: PROFILE_OWNER,
    logicalId: params.logicalId,
    physicalId: params.physicalId,
    adds: params.added.map((role) => [['role', role] as const]),
    removes: params.removed.map((role) => [['role', role] as const]),
    operation: 'update',
    warn: params.warn,
  });
  return (roleName) => skip([['role', roleName]]);
}

/**
 * An absent Roles is not an empty list: diffing it as `[]` detaches every role and strips
 * instances of credentials.
 * cfn-verdict: iam-instance-profile-roles (dated in scripts/cfn-verdicts.ts, #8006)
 */
export async function planProfileRoleChanges(params: {
  client: IAMClient;
  properties: Record<string, unknown>;
  previousProperties: Record<string, unknown>;
  context: UpdateContext | undefined;
  logicalId: string;
  resourceType: string;
  physicalId: string;
  warn: (message: string) => void;
}): Promise<{ added: string[]; removed: string[] }> {
  const { properties, previousProperties, context, logicalId, resourceType, physicalId } = params;
  if (properties['Roles'] === undefined || properties['Roles'] === null) {
    if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
      // cfn-verdict: iam-instance-profile-roles (dated in scripts/cfn-verdicts.ts, #8006)
      throw new ProvisioningError(
        `IAM instance profile ${logicalId} declares no Roles, which ` +
          `AWS::IAM::InstanceProfile requires; CloudFormation refuses the same template. ` +
          `No role was added or removed; declare Roles in the template`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    params.warn(
      `IAM instance profile ${logicalId} is being reverted to a desired state (a cdkd record ` +
        `or a drift --revert readback) that carries no Roles. The roles attached to the profile are kept for this update rather than ` +
        `removed, which would take the credentials away from every instance using it.`
    );
    return { added: [], removed: [] };
  }
  const newPrincipals = readPrincipalLists({ Roles: properties['Roles'] });
  let oldPrincipals = readPrincipalLists({ Roles: previousProperties['Roles'] });
  if (!('malformed' in newPrincipals) && onlySecretDerived(oldPrincipals)) {
    try {
      const response = await params.client.send(
        new GetInstanceProfileCommand({ InstanceProfileName: physicalId })
      );
      const live = (response.InstanceProfile?.Roles ?? [])
        .map((r) => r.RoleName)
        .filter((n): n is string => !!n);
      oldPrincipals = { lists: { Roles: live } };
    } catch (error) {
      throw new ProvisioningError(
        `the recorded Roles of IAM instance profile ${logicalId} is secret-derived and the ` +
          `profile's roles could not be read from IAM — no role was added or removed`,
        resourceType,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      );
    }
  }
  if ('malformed' in newPrincipals || 'malformed' in oldPrincipals) {
    const which = [
      ...('malformed' in newPrincipals ? ['desired Roles'] : []),
      ...('malformed' in oldPrincipals ? ['recorded Roles'] : []),
    ];
    throw new ProvisioningError(
      `${which.join(' / ')} of IAM instance profile ${logicalId} is not a list of IAM role ` +
        `names — no role was added or removed` +
        ('malformed' in oldPrincipals
          ? `: ${recordedPrincipalsRepair(
              oldPrincipals.malformed,
              oldPrincipals.secretDerived,
              'role names',
              SECRET_DERIVED_READ_LIVE
            )}`
          : ''),
      resourceType,
      logicalId,
      physicalId
    );
  }
  return diffPrincipalNames(newPrincipals.lists.Roles, oldPrincipals.lists.Roles);
}
