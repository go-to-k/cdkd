import { isAwsAuthoredFailure } from '../utils/aws-failure-text.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { escapeRegExp } from '../utils/regexp.js';
import { removeProtectionTypes } from './remove-protection-types.js';

/** Require the separator so logical ids such as `DeletionProtectionTable` do not match. */
const PROTECTION_REFUSAL_TEXT =
  /(?<![a-z])(?:delet(?:e|ion)[ _-]protection|termination[ _-]protect(?:ion|ed))(?![a-z])|\bprotected against deletion\b|\bdisableApiTermination\b|\bprevent-all-deletion\b/i;

const ARN_TEXT = /\barn:\S+/g;

const MAX_CAUSE_DEPTH = 8;

/** Read only AWS-written text: cdkd's own wrappers interpolate template values. */
function isAwsWrittenLink(link: Error): boolean {
  return isAwsAuthoredFailure(link) || link.name === 'CloudControlOperationFailedError';
}

/** Strip the physical id and ARNs first: user-chosen names can spell the phrases. */
export function isProtectionRefusal(error: unknown, physicalId?: string): boolean {
  let link: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && link instanceof Error; depth++) {
    if (isAwsWrittenLink(link)) {
      let text = link.message.replace(ARN_TEXT, ' ');
      if (physicalId) {
        const own = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(physicalId)}(?![A-Za-z0-9])`, 'g');
        text = text.replace(own, ' ');
      }
      if (PROTECTION_REFUSAL_TEXT.test(text)) return true;
    }
    link = link.cause;
  }
  return false;
}

/** A site that already adds protectionRefusalNote to its own text must not mark. */
const RETHROWN_DELETE_FAILURES = new WeakMap<object, { physicalId?: string }>();

export function markRethrownDeleteFailure<E>(error: E, physicalId?: string): E {
  if (typeof error === 'object' && error !== null) {
    RETHROWN_DELETE_FAILURES.set(error, physicalId === undefined ? {} : { physicalId });
  }
  return error;
}

export function isRethrownDeleteFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && RETHROWN_DELETE_FAILURES.has(error);
}

export function rethrownDeleteFailureId(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null
    ? RETHROWN_DELETE_FAILURES.get(error)?.physicalId
    : undefined;
}

export function protectionRefusalWayOut(
  error: unknown,
  resourceType: string | undefined,
  physicalId: string | undefined,
  removeProtection?: boolean
): 'flag' | 'manual' | undefined {
  if (!isProtectionRefusal(error, physicalId)) return undefined;
  if (removeProtection === true) return 'manual';
  return resourceType !== undefined && removeProtectionTypes().includes(resourceType)
    ? 'flag'
    : 'manual';
}

export interface ProtectionFlagReach {
  readonly command: 'destroy' | 'rollback';
  readonly resourceType: string;
  readonly removeProtection?: boolean | undefined;
}

/** Never render `physicalId` here: scripts/check-secret-physical-id-log.ts relies on it. */
export function protectionRefusalNote(
  error: unknown,
  physicalId?: string,
  flag?: ProtectionFlagReach
): string {
  const way = protectionRefusalWayOut(
    error,
    flag?.resourceType,
    physicalId,
    flag?.removeProtection
  );
  if (way === undefined) return '';
  const cause = ' (AWS refused the delete because deletion protection is on for this resource; ';
  if (way === 'flag' && flag !== undefined) {
    return (
      cause +
      'every retry fails the same way while it is on, and ' +
      (flag.command === 'destroy'
        ? 're-running the destroy with --remove-protection'
        : proseQuoted(cdkdRemedy('cdkd rollback', '--remove-protection'), '`')) +
      ' turns it off and deletes it)'
    );
  }
  return (
    cause +
    'every retry fails the same way until the protection is turned off in the console ' +
    "or with the service's own API)"
  );
}
