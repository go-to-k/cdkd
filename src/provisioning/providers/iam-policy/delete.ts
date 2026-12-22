import { pasteableCommand } from '../../../utils/pasteable-command.js';
import type { IAMPolicyProvider } from '../iam-policy-provider.js';
import {
  DeleteRolePolicyCommand,
  DeleteGroupPolicyCommand,
  DeleteUserPolicyCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markDeleteStarted } from '../../delete-started.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { createMaskedLogSinks } from '../../masked-retry-logger.js';
import {
  isResolvableSecretPrincipalList,
  holdsUnprovenSecretPrincipalToken,
  resolveSecretDerivedPrincipals,
} from '../../secret-principal-resolution.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { injectiveKey } from '../../../state/record-keys.js';
import type { InlinePolicyPrincipalKind, ResourceDeleteResult } from '../../../types/resource.js';
import {
  isRedactedRecordedValue,
  redactedDeleteAddressSkip,
} from '../../redacted-delete-address.js';
import { stateOrphanRecordRemedy } from '../../state-orphan-remedy.js';
import { RecordedIdentityError } from '../../recorded-identity.js';
import {
  InlinePolicyPrincipalMismatchError,
  verifyInlinePolicyPrincipals,
  type PrincipalVerdict,
} from './principal-identity.js';
import {
  POLICY_NAME_SKIP_REASON,
  POLICY_NO_TARGET_SKIP_REASON,
  POLICY_MALFORMED_TARGET_SKIP_REASON,
  POLICY_SECRET_PRINCIPAL_LACKS_GRANT_SKIP_REASON,
  DEPLOY_SKIP_CAVEAT,
  readPolicyTargetLists,
} from './shared.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export async function deleteImpl(
  this: IAMPolicyProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(`Deleting IAM policy ${logicalId}: ${physicalId}`);

  const policyNameFromPhysicalId = physicalId.includes(':') ? physicalId.split(':')[0] : physicalId;

  // physicalId first (what was deployed), PolicyName as fallback; the typeof check keeps
  // non-strings out of AWS calls.
  const recordedPolicyName = properties?.['PolicyName'];
  const policyNameRedacted = isRedactedRecordedValue(recordedPolicyName);
  const policyNameFromProperties =
    typeof recordedPolicyName === 'string' && !policyNameRedacted ? recordedPolicyName : undefined;
  const policyName = policyNameFromPhysicalId || policyNameFromProperties;

  const targets = readPolicyTargetLists(properties);
  const malformedKinds = 'malformed' in targets ? targets.malformed : [];
  const secretDerivedKinds = 'malformed' in targets ? targets.secretDerived : [];
  let { roles, groups, users } =
    'malformed' in targets ? { roles: undefined, groups: undefined, users: undefined } : targets;
  let mask: (text: string) => string = (text) => text;
  let maskError: <T>(error: T) => T = (error) => error;
  let fromSecret: (kind: string, name: string) => boolean = () => false;
  let resolvedFromSecret = false;
  let legacyRoleFromPhysicalId =
    !roles && !groups && !users && physicalId.includes(':') ? physicalId.split(':')[1] : undefined;

  if (!policyName && policyNameRedacted) {
    const skip = redactedDeleteAddressSkip(
      this.logger,
      logicalId,
      'IAM policy',
      ['PolicyName'],
      context
    );
    if (skip) return skip;
  }

  if (!policyName) {
    this.logger.warn(
      `Invalid physical ID format: ${physicalId}, and no PolicyName in the state record's ` +
        `properties — skipping deletion. No AWS call is issued, so the inline policy is LEFT ` +
        `ATTACHED to its roles / groups / users, UNLESS the role / group / user it is attached ` +
        `to is itself part of this stack (deleting that principal removes its inline policies, ` +
        `and then only the cdkd record is stale — clear it with ` +
        `${stateOrphanRecordRemedy(context, logicalId)}). ` +
        `Otherwise repair the physicalId in state.json and re-run, or delete the inline policy ` +
        `by hand. ${DEPLOY_SKIP_CAVEAT}`
    );
    return { outcome: 'skipped', reason: POLICY_NAME_SKIP_REASON };
  }

  const optIn = context?.resolveSecretDerivedPrincipals;
  const recordedLists: Record<string, unknown> = {
    Roles: properties?.['Roles'],
    Groups: properties?.['Groups'],
    Users: properties?.['Users'],
  };
  const resolutionAttempted =
    malformedKinds.length > 0 &&
    optIn !== undefined &&
    malformedKinds.every((k) => isResolvableSecretPrincipalList(recordedLists[k]));
  if (resolutionAttempted && 'malformed' in targets) {
    const values = Object.fromEntries(malformedKinds.map((k) => [k, recordedLists[k]]));
    const memo = optIn.retryMemo;
    const reused = memo?.resolved;
    const resolved =
      reused ??
      (await resolveSecretDerivedPrincipals(
        values,
        context?.expectedRegion,
        {
          regions: optIn.importedProducerRegions,
          complete: optIn.producerRegionsIncomplete !== true,
        },
        optIn.recordedRegions
      ));
    if (resolved && memo) memo.resolved = resolved;
    if (resolved) {
      roles = (resolved.lists['Roles'] as string[] | undefined) ?? targets.wellFormed.roles;
      groups = (resolved.lists['Groups'] as string[] | undefined) ?? targets.wellFormed.groups;
      users = (resolved.lists['Users'] as string[] | undefined) ?? targets.wellFormed.users;
      mask = resolved.mask;
      maskError = resolved.maskError;
      fromSecret = (kind, name) => resolved.resolvedNames[kind]?.has(name) === true;
      resolvedFromSecret = true;
      legacyRoleFromPhysicalId = undefined;
      const kinds = malformedKinds.join(' / ');
      if (reused === undefined) {
        this.logger.warn(
          safeMsg`IAM policy ${logicalId}: the recorded ${kinds} holds a secret reference, resolved to the principals the secret names NOW. If its value changed since the policy was attached, a principal only the OLD value named keeps the inline policy (delete it from that principal by hand), and a principal only the CURRENT value names loses a same-named inline policy it held from elsewhere.`
        );
      }
    }
  }

  if (malformedKinds.length > 0 && !resolvedFromSecret) {
    const plainKinds = malformedKinds.filter((k) => !secretDerivedKinds.includes(k));
    const repair =
      secretDerivedKinds.length === 0
        ? `Repair ${plainKinds.join(' / ')} in state.json to a list of role / group / user ` +
          `names and re-run, or delete the inline policy by hand.`
        : `The recorded ${secretDerivedKinds.join(' / ')} is secret-derived (cdkd keeps the ` +
          `dynamic reference or its mask in state), so do not write the name into ` +
          `state.json` +
          (resolutionAttempted
            ? optIn?.producerRegionsIncomplete === true &&
              secretDerivedKinds.some((k) =>
                holdsUnprovenSecretPrincipalToken(recordedLists[k], optIn.recordedRegions)
              )
              ? `; this nested stack was destroyed without its parent, so a reference with ` +
                `no recorded region is not resolved (it may name the parent's region): ` +
                `destroy it through its top-level stack, or`
              : `; cdkd could not resolve the reference (its region, access to it, or its ` +
                `value), so fix that and re-run, or`
            : `:`) +
          ` cdkd will keep skipping this record` +
          (plainKinds.length > 0
            ? `, whatever is repaired in the recorded ${plainKinds.join(' / ')}`
            : '') +
          `. Remove the inline policy from its principals by hand (a principal this stack ` +
          `also deletes takes its inline policies with it), then drop this record with ` +
          `${stateOrphanRecordRemedy(context, logicalId)}.`;
    this.logger.warn(
      `The state record for IAM policy ${logicalId} holds ${malformedKinds.join(' / ')} that ` +
        `is not a list of IAM names — skipping deletion rather than guessing which principals ` +
        `it names. No AWS call is issued, so the inline policy is LEFT ATTACHED wherever it ` +
        `is. ${repair} ${DEPLOY_SKIP_CAVEAT}`
    );
    return { outcome: 'skipped', reason: POLICY_MALFORMED_TARGET_SKIP_REASON };
  }

  // No principals means zero AWS calls: skip, never report DELETED. An empty list is fine; test
  // truthiness so null counts as absent.
  if (!roles && !groups && !users && !legacyRoleFromPhysicalId) {
    this.logger.warn(
      `No Roles, Groups or Users in the state record for IAM policy ${logicalId} ` +
        `(physicalId "${physicalId}"), skipping deletion — an inline policy exists only as an ` +
        `attachment, so with no principal named there is no delete to issue and the policy is ` +
        `LEFT ATTACHED wherever it is, UNLESS the role / group / user it is attached to is ` +
        `itself part of this stack (deleting that principal removes its inline policies, and ` +
        `then only the cdkd record is stale — clear it with ` +
        `${stateOrphanRecordRemedy(context, logicalId)}). ` +
        `Otherwise restore Roles / Groups / Users in state.json and re-run, or delete the ` +
        `inline policy by hand. ${DEPLOY_SKIP_CAVEAT}`
    );
    return { outcome: 'skipped', reason: POLICY_NO_TARGET_SKIP_REASON };
  }

  // A principal from a secret's current value lacking the policy may mean rotation: keep the
  // record unless this delete detached it.
  let secretPrincipalLacksGrant = false;
  const detached = context?.resolveSecretDerivedPrincipals?.retryMemo?.detached;
  let removedAny = false;
  const onDetached = (kind: string, name: string): void => {
    removedAny = true;
    if (fromSecret(kind, name)) detached?.add(injectiveKey(kind, name));
  };
  // Skip principals another resource of this deploy already wrote this name onto.
  const claimAnswers = new Map<string, boolean>();
  const isClaimed = (kind: InlinePolicyPrincipalKind, name: string): boolean => {
    const key = injectiveKey(kind, name);
    let answer = claimAnswers.get(key);
    if (answer === undefined) {
      answer = context?.inlinePolicyClaimed?.(kind, name, policyName) === true;
      claimAnswers.set(key, answer);
    }
    return answer;
  };
  const claimed = (kind: InlinePolicyPrincipalKind, name: string): boolean => {
    if (!isClaimed(kind, name)) {
      return false;
    }
    this.logger.debug(
      safeMsg`Kept inline policy ${policyName} on ${kind} ${mask(name)}: another resource of this deploy or rollback wrote it`
    );
    return true;
  };
  const onNotFound = async (
    target: string,
    principal?: { kind: string; name: string }
  ): Promise<void> => {
    const clientRegion = await this.iamClient.config.region();
    assertRegionMatch(
      clientRegion,
      context?.expectedRegion,
      resourceType,
      logicalId,
      `${physicalId} (${target})`
    );
    if (
      principal !== undefined &&
      fromSecret(principal.kind, principal.name) &&
      detached?.has(injectiveKey(principal.kind, principal.name)) !== true
    ) {
      secretPrincipalLacksGrant = true;
    }
  };

  const verdicts = new Map<string, PrincipalVerdict>();
  const mismatches: Array<Extract<PrincipalVerdict, { kind: 'mismatch' }>> = [];
  const settledByVerdict = async (
    kind: InlinePolicyPrincipalKind,
    name: string,
    target: string,
    principal?: { kind: string; name: string }
  ): Promise<boolean> => {
    const verdict = verdicts.get(injectiveKey(kind, name));
    if (verdict?.kind === 'mismatch') {
      if (!mismatches.includes(verdict)) mismatches.push(verdict);
      return true;
    }
    if (verdict?.kind === 'gone') {
      await onNotFound(target, principal);
      return true;
    }
    return false;
  };

  try {
    const toVerify: ReadonlyArray<readonly [InlinePolicyPrincipalKind, string]> = [
      ...(legacyRoleFromPhysicalId ? [['role', legacyRoleFromPhysicalId] as const] : []),
      ...(roles ?? []).map((name) => ['role', name] as const),
      ...(groups ?? []).map((name) => ['group', name] as const),
      ...(users ?? []).map((name) => ['user', name] as const),
    ].filter(([kind, name]) => !isClaimed(kind, name));
    for (const [key, verdict] of await verifyInlinePolicyPrincipals({
      client: this.iamClient,
      principals: toVerify,
      policyLogicalId: logicalId,
      physicalId,
      operation: 'delete',
    })) {
      verdicts.set(key, verdict);
    }

    if (
      legacyRoleFromPhysicalId &&
      !claimed('role', legacyRoleFromPhysicalId) &&
      !(await settledByVerdict(
        'role',
        legacyRoleFromPhysicalId,
        `role ${mask(legacyRoleFromPhysicalId)}`
      ))
    ) {
      const firstRole = legacyRoleFromPhysicalId;
      try {
        await this.iamClient.send(
          new DeleteRolePolicyCommand({
            RoleName: firstRole,
            PolicyName: policyName,
          })
        );
        this.logger.debug(`Deleted inline policy ${policyName} from role ${mask(firstRole)}`);
      } catch (error) {
        if (error instanceof NoSuchEntityException) {
          await onNotFound(`role ${mask(firstRole)}`);
        } else {
          throw error;
        }
      }
    }

    if (roles) {
      for (const roleName of roles) {
        throwIfDeadlineExpired();
        if (claimed('role', roleName)) continue;
        const roleTarget = { kind: 'Roles', name: roleName };
        if (await settledByVerdict('role', roleName, `role ${mask(roleName)}`, roleTarget)) {
          continue;
        }
        try {
          throwIfDeadlineExpired();
          await this.iamClient.send(
            new DeleteRolePolicyCommand({
              RoleName: roleName,
              PolicyName: policyName,
            })
          );
          onDetached('Roles', roleName);
          this.logger.debug(`Deleted inline policy ${policyName} from role ${mask(roleName)}`);
        } catch (error) {
          if (error instanceof NoSuchEntityException) {
            await onNotFound(`role ${mask(roleName)}`, { kind: 'Roles', name: roleName });
          } else {
            throw error;
          }
        }
      }
    }

    if (groups) {
      for (const groupName of groups) {
        throwIfDeadlineExpired();
        if (claimed('group', groupName)) continue;
        const groupTarget = { kind: 'Groups', name: groupName };
        if (await settledByVerdict('group', groupName, `group ${mask(groupName)}`, groupTarget)) {
          continue;
        }
        try {
          throwIfDeadlineExpired();
          await this.iamClient.send(
            new DeleteGroupPolicyCommand({
              GroupName: groupName,
              PolicyName: policyName,
            })
          );
          onDetached('Groups', groupName);
          this.logger.debug(`Deleted inline policy ${policyName} from group ${mask(groupName)}`);
        } catch (error) {
          if (error instanceof NoSuchEntityException) {
            await onNotFound(`group ${mask(groupName)}`, { kind: 'Groups', name: groupName });
          } else {
            throw error;
          }
        }
      }
    }

    if (users) {
      for (const userName of users) {
        throwIfDeadlineExpired();
        if (claimed('user', userName)) continue;
        const userTarget = { kind: 'Users', name: userName };
        if (await settledByVerdict('user', userName, `user ${mask(userName)}`, userTarget)) {
          continue;
        }
        try {
          throwIfDeadlineExpired();
          await this.iamClient.send(
            new DeleteUserPolicyCommand({
              UserName: userName,
              PolicyName: policyName,
            })
          );
          onDetached('Users', userName);
          this.logger.debug(`Deleted inline policy ${policyName} from user ${mask(userName)}`);
        } catch (error) {
          if (error instanceof NoSuchEntityException) {
            await onNotFound(`user ${mask(userName)}`, { kind: 'Users', name: userName });
          } else {
            throw error;
          }
        }
      }
    }

    if (mismatches.length > 0) {
      throw new InlinePolicyPrincipalMismatchError({
        policyLogicalId: logicalId,
        physicalId,
        mismatches,
        context,
      });
    }

    if (secretPrincipalLacksGrant) {
      this.logger.warn(
        safeMsg`IAM policy ${logicalId}: a principal the secret's CURRENT value names does not hold this inline policy. The value may have rotated since the policy was attached, so a principal only the OLD value named may still hold it; or an earlier cdkd run already removed it there, or that principal was deleted first. The record is KEPT rather than read as deleted: delete the inline policy from any old principal by hand (the principals the current value names are done), then drop this record with ${pasteableCommand('cdkd orphan', [{ hole: 'constructPath' }]).command}, or, with no CDK app, ${stateOrphanRecordRemedy(context, logicalId)}.`
      );
      return { outcome: 'skipped', reason: POLICY_SECRET_PRINCIPAL_LACKS_GRANT_SKIP_REASON };
    }
    this.logger.debug(`Successfully deleted IAM policy ${logicalId}`);
  } catch (error) {
    if (error instanceof RecordedIdentityError) {
      throw removedAny ? markDeleteStarted(error) : error;
    }
    const cause = error instanceof Error ? error : undefined;
    const opMask = createMaskedLogSinks(this.logger, context?.maskSecrets).mask;
    const failure = this.wrapMaskedError(
      (text) => mask(opMask(text)),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete IAM policy ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    throw maskError(removedAny ? markDeleteStarted(failure) : failure);
  }
}
