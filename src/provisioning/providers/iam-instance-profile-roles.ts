import {
  AddRoleToInstanceProfileCommand,
  GetInstanceProfileCommand,
  NoSuchEntityException,
  RemoveRoleFromInstanceProfileCommand,
  type IAMClient,
} from '@aws-sdk/client-iam';
import { runSwap } from '../../deployment/resource-deadline.js';
import type { MaskedLogSinks } from '../masked-retry-logger.js';
import { recordOwnWriteRemoval } from '../own-write-removals.js';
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

/** go-to-k/cdkd#6722: the owner of the role memberships an instance profile writes. */
const PROFILE_OWNER: PolicyOwner = {
  label: 'IAM instance profile',
  resourceType: 'AWS::IAM::InstanceProfile',
  membership: true,
};

/**
 * go-to-k/cdkd#6722: `AddRoleToInstanceProfile` / `RemoveRoleFromInstanceProfile`
 * name each role, so every in-stack role a create or update of the profile
 * adds or removes is compared first ({@link compareMembershipWrites}): an
 * added role held by another id refuses with nothing written; a removed one
 * is warned about, and the answer says to send it no removal. That skip is
 * the update rule every membership follows (go-to-k/cdkd#6655): the template
 * names cdkd's role, so a removal is sent only to the role it names.
 *
 * A DELETE compares none: the roles it removes are the ones the live profile
 * holds (read from IAM, not names from state), right before deleting that
 * profile, which IAM refuses while it holds a role. Whichever role holds the
 * name, deleting the profile ends that link, so a compare could change no
 * write; refusing would only leave the profile undeletable and add a read per
 * role to every destroy. With an `InstanceProfileId` recorded, the profile
 * itself is proven cdkd's first.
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
 * The roles an update adds and removes, both sides read before any write
 * (go-to-k/cdkd#3906). A recorded string was walked by character: the real
 * role was removed (`.includes` on a string is a substring test) and a
 * one-letter role ADDED, swapping the credentials every instance using the
 * profile receives. A rollback revert or `drift --revert` replays this with a
 * recorded bag as the desired side.
 *
 * go-to-k/cdkd#7580: an ABSENT desired `Roles` is not "no roles". Diffed as
 * `[]` it DETACHED every recorded role, and each instance using the profile
 * lost its credentials. CloudFormation refuses a template without `Roles`
 * (schema-required; the deploy and import pre-flights refuse it too,
 * `top-level-required.ts`), so a TEMPLATE-path update throws here, before any
 * call. A STATE-BORNE bag (a rollback revert to a record `cdkd import` or an
 * earlier binary wrote without `Roles`) cannot be fixed from the template, so
 * it warns and changes no role, as #7571 keeps a function URL's auth type.
 * Recorded without `Roles`, the next deploy's diff re-adds the template's
 * roles, idempotent for one already held (go-to-k/cdkd#4461).
 *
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
  // `null` too: `readRecordedPrincipals` reads it as absent, and CloudFormation refuses a
  // `null` template value outright.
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
  // A recorded list cdkd redacted (a dynamic reference or its mask) cannot be
  // repaired in state, so with a well-formed desired side the old side is
  // read from IAM, where `delete()` reads it too (go-to-k/cdkd#3906).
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
  // go-to-k/cdkd#6774: a role respelled only in case is neither removed nor added.
  return diffPrincipalNames(newPrincipals.lists.Roles, oldPrincipals.lists.Roles);
}

/**
 * go-to-k/cdkd#8837: one role per profile, so a role change leaves none
 * between removal and add: once a removal went out, the adds finish, and a
 * refused add (or Ctrl-C before it) puts the removed role back.
 */
export async function swapProfileRoles(opts: {
  client: IAMClient;
  logicalId: string;
  physicalId: string;
  roles: { added: string[]; removed: string[] };
  /** A removal sent to no role (`compareProfileRoleWrites`). */
  skipRemoval: (roleName: string) => boolean;
  /** THIS role held after a refused add (go-to-k/cdkd#4461). */
  holdsRole: (roleName: string, error: unknown) => Promise<boolean>;
  log: MaskedLogSinks;
}): Promise<void> {
  const { logicalId, physicalId, roles, skipRemoval, log } = opts;
  const { value: v } = log;
  const removedRoles: string[] = [];
  const addRole = (RoleName: string) =>
    opts.client.send(
      new AddRoleToInstanceProfileCommand({ InstanceProfileName: physicalId, RoleName })
    );
  await runSwap({
    what: `IAM instance profile ${logicalId} role change`,
    first: async (accepted) => {
      for (const roleName of roles.removed) {
        if (skipRemoval(roleName)) continue;
        try {
          await opts.client.send(
            new RemoveRoleFromInstanceProfileCommand({
              InstanceProfileName: physicalId,
              RoleName: roleName,
            })
          );
          removedRoles.push(roleName);
          accepted();
          log.debug(`Removed role ${v(roleName)} from instance profile ${v(physicalId)}`);
        } catch (error) {
          if (!(error instanceof NoSuchEntityException)) throw error;
          log.debug(`Role ${v(roleName)} already removed from instance profile ${v(physicalId)}`);
        }
        // go-to-k/cdkd#6609: the capture waits for it (`own-write-removals.ts`).
        recordOwnWriteRemoval('AWS::IAM::InstanceProfile', physicalId, 'Roles', roleName);
      }
    },
    second: async () => {
      for (const roleName of roles.added) {
        try {
          await addRole(roleName);
          log.debug(`Added role ${v(roleName)} to instance profile ${v(physicalId)}`);
        } catch (error) {
          // Idempotent (go-to-k/cdkd#4461): THIS role held is the outcome
          // asked for (a failed deploy's add may have landed); else loud.
          if (!(await opts.holdsRole(roleName, error))) throw error;
          log.debug(`Instance profile ${v(physicalId)} already holds role ${v(roleName)}`);
        }
      }
    },
    recover: async () => {
      for (const roleName of removedRoles) {
        await addRole(roleName).catch(() =>
          log.warn(
            `Instance profile ${v(physicalId)}: the role change did not complete and putting role ${v(roleName)} back failed too; re-run the deploy to attach a role again`
          )
        );
      }
    },
  });
}
