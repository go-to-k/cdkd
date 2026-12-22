import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generateResourceNameWithFallback } from '../../resource-name.js';
import {
  onlySecretDerived,
  readPrincipalLists,
  recordedPrincipalsRepair,
} from '../../iam-policy-targets.js';

export type UserOrGroupType = 'AWS::IAM::User' | 'AWS::IAM::Group';

export function isUserOrGroupName(resourceType: UserOrGroupType, id: string): boolean {
  return resourceType === 'AWS::IAM::User'
    ? /^[\w+=,.@-]{1,64}$/.test(id)
    : /^[\w+=,.@-]{1,128}$/.test(id);
}

export function isUserOrGroupType(resourceType: string): resourceType is UserOrGroupType {
  return resourceType === 'AWS::IAM::User' || resourceType === 'AWS::IAM::Group';
}

export function userOrGroupIdentityToken(id: string | undefined): string | undefined {
  return typeof id === 'string' && id !== '' ? id : undefined;
}

export const PROFILE_SETTLING_ERROR = 'EntityTemporarilyUnmodifiableException';

/**
 * The message must keep `concurrent update operation`, a retryable-table phrase, so the engine
 * replays the create.
 */
export const LOGIN_PROFILE_SETTLING_MESSAGE =
  'IAM cannot modify the login profile yet: a concurrent update operation has not settled';

export const MEMBERSHIP_NO_PROPERTIES_SKIP_REASON =
  'no properties in state — group membership not removed';

export const MEMBERSHIP_MISSING_FIELDS_SKIP_REASON =
  'GroupName/Users missing from state — membership not removed';

export const MEMBERSHIP_MALFORMED_USERS_SKIP_REASON =
  'malformed Users in state — membership not removed';

export const MEMBERSHIP_SECRET_USER_NOT_MEMBER_SKIP_REASON =
  // Keep free of `'` and `;`: `deleteSkippedMessage` shows only such a reason.
  'the current value of the secret names a user outside the group — the value may have rotated';

export function membershipSecretDerivedRepair(): string {
  return (
    'cdkd cannot diff it, so make the membership change by hand, then drop this record with ' +
    `${pasteableCommand('cdkd orphan', [{ hole: 'constructPath' }]).command} so the next deploy re-creates it from the template. A ` +
    'later update proceeds only while the template spells the same reference and GroupName, so ' +
    'a changed reference, another group or a mask is refused this way again'
  );
}

/**
 * readLive is ADD-only: IAM's list holds memberships made elsewhere, so never remove anything on
 * its evidence.
 */
export async function readPrincipalSides<K extends string>(opts: {
  desired: Record<K, unknown>;
  recorded: Record<K, unknown>;
  subject: string;
  nothingDone: string;
  names: string;
  secretDerivedRepair: string;
  readLive?: () => Promise<Record<K, string[]>>;
  resourceType: string;
  logicalId: string;
  physicalId: string;
}): Promise<{
  next: Record<K, string[] | undefined>;
  prev: Record<K, string[] | undefined>;
  unmatchedKinds: K[];
}> {
  const { subject, nothingDone, names, resourceType, logicalId, physicalId } = opts;
  const next = readPrincipalLists(opts.desired);
  let prev = readPrincipalLists(opts.recorded);
  const unmatchedKinds: K[] = [];
  if (opts.readLive && !('malformed' in next) && onlySecretDerived(prev)) {
    const kinds = prev.malformed.join(' / ');
    let live: Record<K, string[]>;
    try {
      live = await opts.readLive();
    } catch (error) {
      throw new ProvisioningError(
        `the recorded ${kinds} of ${subject} ${logicalId} is secret-derived and could not be ` +
          `read from IAM — ${nothingDone}`,
        resourceType,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      );
    }
    const lists = { ...prev.lists };
    for (const kind of prev.malformed) {
      const desired = next.lists[kind] ?? [];
      lists[kind] = live[kind].filter((name) => desired.includes(name));
      if (live[kind].some((name) => !desired.includes(name))) unmatchedKinds.push(kind);
    }
    prev = { lists };
  }
  if ('malformed' in next || 'malformed' in prev) {
    const which = [
      ...('malformed' in next ? next.malformed.map((k) => `desired ${k}`) : []),
      ...('malformed' in prev ? prev.malformed.map((k) => `recorded ${k}`) : []),
    ];
    throw new ProvisioningError(
      `${which.join(' / ')} of ${subject} ${logicalId} is not a list of ${names} — ` +
        nothingDone +
        ('malformed' in prev
          ? `: ${recordedPrincipalsRepair(
              prev.malformed,
              prev.secretDerived,
              names,
              opts.secretDerivedRepair
            )}`
          : ''),
      resourceType,
      logicalId,
      physicalId
    );
  }
  return { next: next.lists, prev: prev.lists, unmatchedKinds };
}

export const DEPLOY_SKIP_CAVEAT =
  `NOTE this arm is ALSO reached from cdkd deploy. Since issue 1762 the DELETE of a resource ` +
  `removed from the template behaves like destroy — the record is KEPT and the next deploy ` +
  `re-attempts it — but a REPLACEMENT / rollback delete FAILS the resource instead ` +
  `(https://github.com/go-to-k/cdkd/issues/1762), leaving the old one untracked; there, remove the memberships by hand.`;

export const USER_NAME_MAX_LENGTH = 64;
export const GROUP_NAME_MAX_LENGTH = 128;

export function iamPathOf(value: unknown): string {
  return (value as string | undefined) || '/';
}

/**
 * A removed `Path` keeps the live path, as in CloudFormation; a recorded side without one may
 * follow such a removal.
 */
export function declaredIamPathMove(previous: unknown, desired: unknown): string | undefined {
  if (desired == null) return undefined;
  const next = iamPathOf(desired);
  if (typeof previous === typeof desired && iamPathOf(previous) === next) {
    return undefined;
  }
  return next;
}

export function derivedNamePairs(
  resourceType: string,
  logicalId: string,
  properties: Record<string, unknown>
): Array<readonly [unknown, string]> {
  const spec =
    resourceType === 'AWS::IAM::User'
      ? { key: 'UserName', maxLength: USER_NAME_MAX_LENGTH }
      : resourceType === 'AWS::IAM::Group'
        ? { key: 'GroupName', maxLength: GROUP_NAME_MAX_LENGTH }
        : undefined;
  if (!spec) return [];
  const raw = properties[spec.key];
  if (typeof raw !== 'string') return [];
  return [[raw, generateResourceNameWithFallback(raw, logicalId, { maxLength: spec.maxLength })]];
}
