import { coerceCfnBoolean, coerceCfnInteger } from '../../config-shape.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import type { PathReplay } from './path-restore.js';
import { recordOwnWriteRemoval, type OwnWriteRemovals } from '../../own-write-removals.js';

/**
 * go-to-k/cdkd#7898: the `PasswordResetRequired` an `AWS::IAM::User` login
 * profile write sends (`CreateLoginProfile` / `UpdateLoginProfile`), and
 * whether it alone calls for an `UpdateLoginProfile`.
 *
 * A TEMPLATE that removes `LoginProfile.PasswordResetRequired` (the profile
 * kept) sends nothing for it: CloudFormation keeps the live value (real
 * CloudFormation A/B: a user deployed with `PasswordResetRequired: true`, then
 * with the member removed, still read `true`; cdkd used to send `false` and
 * lift the forced reset). So a record without the member says nothing about
 * the live flag, and:
 *
 * - a declared value is sent whenever the recorded side declares none or a
 *   different one: an absent recorded side may be a kept removal, the flag
 *   still `true` at IAM, so an explicit `false` against none is a change;
 * - only a rollback revert (`replayingState`) of a failed deploy that
 *   declared the member, or that deleted the profile the restored record
 *   declares, sends anything for an absent desired member: what IAM held
 *   after the RESTORED record's deploy, read from its `observedProperties`
 *   (`UpdateContext.restoredObservedProperties`; `readCurrentState` emits the
 *   live flag for a record that declares the profile without the member);
 * - no snapshot, or an unusable / redacted value: send nothing and say so,
 *   since `replayingState` alone never licenses changing the flag. A
 *   re-created profile then takes IAM's default (`false`).
 *
 * A CREATE outside a rollback revert still sends `false` for an absent member,
 * IAM's own default.
 *
 * `cdkd drift --revert` never reaches the absent arm: its desired bag
 * overlays the baseline on the live readback, which always carries the flag.
 */

/** The login profile members this module reads; `Password` is never read here. */
export interface LoginProfileFlagBag {
  PasswordResetRequired?: unknown;
}

/** What the login profile write sends for the flag. */
export interface PasswordResetRequiredPlan {
  /** The value to send, or `undefined` to leave the member out of the request. */
  value: boolean | undefined;
  /** True when the flag alone is a reason to call `UpdateLoginProfile`. */
  changed: boolean;
}

const declares = (bag: LoginProfileFlagBag | undefined): boolean =>
  bag !== undefined && bag.PasswordResetRequired != null;

/**
 * @param next the desired `LoginProfile`.
 * @param previous the recorded `LoginProfile`, or `undefined` when the
 *   recorded side has none (the profile is created).
 * @param replay set only on a rollback revert.
 * @param warn called (once) when a rollback revert keeps the live flag, or
 *   re-creates the profile at IAM's default, for want of a usable reading.
 * @param label `IAM user <name>`, already masked.
 */
export function passwordResetRequiredToSend(
  next: LoginProfileFlagBag,
  previous: LoginProfileFlagBag | undefined,
  replay: PathReplay | undefined,
  warn: (message: string) => void,
  label: string
): PasswordResetRequiredPlan {
  if (declares(next)) {
    const raw = next.PasswordResetRequired;
    const value = coerceCfnBoolean(raw) ?? (raw as boolean);
    const changed =
      previous !== undefined &&
      (!declares(previous) ||
        coerceCfnBoolean(previous.PasswordResetRequired) !== coerceCfnBoolean(raw));
    return { value, changed };
  }
  const creating = previous === undefined;
  // A template removal, or a failed record that changed nothing about it.
  if (replay === undefined || (!creating && !declares(previous))) {
    return { value: creating ? false : undefined, changed: false };
  }
  const observedProfile = replay.restoredObservedProperties?.['LoginProfile'];
  const observed =
    typeof observedProfile === 'object' &&
    observedProfile !== null &&
    !Array.isArray(observedProfile)
      ? (observedProfile as Record<string, unknown>)['PasswordResetRequired']
      : undefined;
  if (typeof observed === 'boolean' && !isRedactedRecordedValue(observedProfile)) {
    return { value: observed, changed: !creating };
  }
  warn(
    `${label}: the restored template's LoginProfile declares no PasswordResetRequired and cdkd ` +
      `recorded no usable pre-deploy reading of it, so ` +
      (creating
        ? `the re-created login profile takes IAM's default (no reset required). `
        : `the login profile keeps the setting the failed deploy applied. `) +
      `Declare LoginProfile.PasswordResetRequired to set it.`
  );
  return { value: creating ? false : undefined, changed: false };
}

/**
 * The own-write note key (`own-write-removals.ts`) for a flag sent although
 * the desired profile declares none: a rollback revert's restored reading, or
 * IAM's default on a create. Its one identity is `'true'` / `'false'`.
 */
const SENT_FLAG_NOTE = 'LoginProfile.PasswordResetRequired';

/**
 * go-to-k/cdkd#7898: note the flag a write just sent for a profile whose
 * desired side declares none, so the capture right after records it even if
 * IAM still reads the previous one ({@link sentUndeclaredResetFlag}). A
 * declared flag needs no note: the capture compares against the record.
 */
export function noteUndeclaredResetFlagSent(
  userName: string,
  next: LoginProfileFlagBag,
  sent: boolean | undefined
): void {
  if (declares(next) || typeof sent !== 'boolean') return;
  recordOwnWriteRemoval('AWS::IAM::User', userName, SENT_FLAG_NOTE, String(sent));
}

/**
 * go-to-k/cdkd#8111: the `MaxSigninSessionDuration` a login profile write
 * sends. A declared value goes out on a create, and on an update whose
 * recorded side declares none or a different one. A template that REMOVES it
 * (the profile kept) sends `ResetMaxSigninSessionDuration`: CloudFormation
 * returns it to the unset default there (real CloudFormation A/B: a user at
 * 7200 read 43200 after the member was removed, the reading of a profile that
 * never set it), and the reset is the API's documented way back. Unlike
 * `PasswordResetRequired`, no live reading is needed on a rollback revert:
 * the removal lands on the same default whichever deploy removes it.
 */
export interface MaxSigninSessionDurationPlan {
  /** The members to spread into `CreateLoginProfile` / `UpdateLoginProfile`. */
  members: { MaxSigninSessionDuration?: number; ResetMaxSigninSessionDuration?: boolean };
  /** True when the duration alone is a reason to call `UpdateLoginProfile`. */
  changed: boolean;
}

/** The login profile members the duration plan reads; `Password` is never read here. */
export interface LoginProfileDurationBag {
  MaxSigninSessionDuration?: unknown;
}

const durationOf = (bag: LoginProfileDurationBag | undefined): number | undefined => {
  const raw = bag?.MaxSigninSessionDuration;
  if (raw == null) return undefined;
  // A malformed value is sent as written, for IAM to refuse with its own words.
  return coerceCfnInteger(raw) ?? (raw as number);
};

/**
 * @param next the desired `LoginProfile`.
 * @param previous the recorded `LoginProfile`, or `undefined` when the
 *   profile is created.
 */
export function maxSigninSessionDurationToSend(
  next: LoginProfileDurationBag,
  previous: LoginProfileDurationBag | undefined
): MaxSigninSessionDurationPlan {
  const desired = durationOf(next);
  if (previous === undefined) {
    return {
      members: desired === undefined ? {} : { MaxSigninSessionDuration: desired },
      changed: false,
    };
  }
  const recorded = durationOf(previous);
  if (desired !== undefined) {
    return desired === recorded
      ? { members: {}, changed: false }
      : { members: { MaxSigninSessionDuration: desired }, changed: true };
  }
  return recorded === undefined
    ? { members: {}, changed: false }
    : { members: { ResetMaxSigninSessionDuration: true }, changed: true };
}

/** The flag {@link noteUndeclaredResetFlagSent} noted, from the capture's taken notes. */
export function sentUndeclaredResetFlag(noted: OwnWriteRemovals | undefined): boolean | undefined {
  const sent = noted?.get(SENT_FLAG_NOTE);
  if (sent === undefined || sent.size !== 1) return undefined;
  return sent.has('true') ? true : sent.has('false') ? false : undefined;
}
