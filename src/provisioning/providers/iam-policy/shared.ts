import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { readPrincipalLists, recordedPrincipalsRepair } from '../../iam-policy-targets.js';

export const POLICY_NAME_SKIP_REASON = 'no policy name in state — no delete issued';

export const POLICY_NO_TARGET_SKIP_REASON = 'no Roles/Groups/Users in state — no delete issued';

export const POLICY_MALFORMED_TARGET_SKIP_REASON =
  'malformed Roles/Groups/Users in state — no delete issued';

export const POLICY_SECRET_PRINCIPAL_LACKS_GRANT_SKIP_REASON =
  'the current value of the secret names a principal that lacks this grant — the value may have rotated';

export const DEPLOY_SKIP_CAVEAT =
  `NOTE this arm is ALSO reached from cdkd deploy. Since issue 1762 the DELETE of a resource ` +
  `removed from the template behaves like destroy — the record is KEPT and the next deploy ` +
  `re-attempts it — but a REPLACEMENT / rollback delete FAILS the resource instead ` +
  `(https://github.com/go-to-k/cdkd/issues/1762), leaving the old one untracked; there, remove the resource by hand.`;

export const IAM_POLICY_NAME = /^[\w+=,.@-]{1,128}$/;

export interface PolicyTargetLists {
  roles: string[] | undefined;
  groups: string[] | undefined;
  users: string[] | undefined;
}

export type PolicyTargetKind = 'Roles' | 'Groups' | 'Users';

export interface AttachedPrincipals {
  roles: string[];
  groups: string[];
  users: string[];
}

export interface MalformedPolicyTargets {
  malformed: PolicyTargetKind[];
  secretDerived: PolicyTargetKind[];
  wellFormed: PolicyTargetLists;
}

/**
 * A malformed list must never be iterated: a string walks by character, addressing principals the
 * bag never named.
 */
export function readPolicyTargetLists(
  bag: Record<string, unknown> | undefined
): PolicyTargetLists | MalformedPolicyTargets {
  const read = readPrincipalLists({
    Roles: bag?.['Roles'],
    Groups: bag?.['Groups'],
    Users: bag?.['Users'],
  });
  const lists = { roles: read.lists.Roles, groups: read.lists.Groups, users: read.lists.Users };
  if ('malformed' in read) {
    return { malformed: read.malformed, secretDerived: read.secretDerived, wellFormed: lists };
  }
  return lists;
}

export const SECRET_DERIVED_NOTE =
  'is secret-derived (cdkd keeps the dynamic reference or its mask in state), so do not ' +
  'write the name into state.json';

export function policySecretDerivedRepair(renamed: boolean): string {
  return (
    'IAM has no call that lists the principals holding an inline policy, so cdkd cannot ' +
    'diff it: detach the inline policy by hand from every principal it should no longer be ' +
    'on' +
    (renamed
      ? ', and since this change renames the policy, also remove the OLD-named inline policy ' +
        'from every principal that holds it (the re-created record names only the new one)'
      : '') +
    `, then drop this record with ${pasteableCommand('cdkd orphan', [{ hole: 'constructPath' }]).command} so the next deploy ` +
    're-attaches it from the template (an attachment left in place across the orphan is no ' +
    'longer tracked by cdkd). A later update proceeds only while the template spells the ' +
    'same reference and PolicyName, so a changed reference, a rename or a mask is refused ' +
    'this way again'
  );
}

/**
 * With any secret-derived kind, orphan is the only repair: fixing a plain kind in state.json would
 * still be refused.
 */
export function recordedSideRepair(targets: MalformedPolicyTargets, renamed: boolean): string {
  const { malformed, secretDerived } = targets;
  if (secretDerived.length === 0) {
    return recordedPrincipalsRepair(malformed, [], 'role / group / user names', '');
  }
  const plain = malformed.filter((k) => !secretDerived.includes(k));
  return (
    `the recorded ${secretDerived.join(' / ')} ${SECRET_DERIVED_NOTE}` +
    (plain.length > 0
      ? `, and the recorded ${plain.join(' / ')} need not be repaired there either: the ` +
        `route below drops the whole record`
      : '') +
    `; ${policySecretDerivedRepair(renamed)}`
  );
}

export function refusalRepair(
  desired: PolicyTargetLists | MalformedPolicyTargets,
  recorded: PolicyTargetLists | MalformedPolicyTargets,
  renamed: boolean
): string {
  const clauses: string[] = [];
  const recordedMalformed = 'malformed' in recorded;
  if ('malformed' in desired) {
    if (desired.secretDerived.length > 0) {
      clauses.push(
        `the desired ${desired.secretDerived.join(' / ')} holds a dynamic reference or cdkd's ` +
          `mask that resolved to no names; fix that value in the template` +
          (recordedMalformed ? ' first, since the repair below re-applies it' : '')
      );
    } else if (recordedMalformed) {
      clauses.push('fix the desired side first, since the repair below re-applies it');
    }
  }
  if (recordedMalformed) {
    const repair = recordedSideRepair(recorded, renamed);
    clauses.push('malformed' in desired ? `then ${repair}` : repair);
  }
  return clauses.length > 0 ? `: ${clauses.join('; ')}` : '';
}
