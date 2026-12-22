import { coerceCfnBoolean, coerceCfnInteger } from '../../config-shape.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import type { PathReplay } from './path-restore.js';
import { recordOwnWriteRemoval, type OwnWriteRemovals } from '../../own-write-removals.js';

export interface LoginProfileFlagBag {
  PasswordResetRequired?: unknown;
}

export interface PasswordResetRequiredPlan {
  value: boolean | undefined;
  changed: boolean;
}

const declares = (bag: LoginProfileFlagBag | undefined): boolean =>
  bag !== undefined && bag.PasswordResetRequired != null;

// CloudFormation keeps the live PasswordResetRequired when removed; an absent recorded value may
// still be true live, so send an explicit false.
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

const SENT_FLAG_NOTE = 'LoginProfile.PasswordResetRequired';

export function noteUndeclaredResetFlagSent(
  userName: string,
  next: LoginProfileFlagBag,
  sent: boolean | undefined
): void {
  if (declares(next) || typeof sent !== 'boolean') return;
  recordOwnWriteRemoval('AWS::IAM::User', userName, SENT_FLAG_NOTE, String(sent));
}

/**
 * CloudFormation returns a removed MaxSigninSessionDuration to the default, so a removal sends
 * ResetMaxSigninSessionDuration.
 */
export interface MaxSigninSessionDurationPlan {
  members: { MaxSigninSessionDuration?: number; ResetMaxSigninSessionDuration?: boolean };
  changed: boolean;
}

export interface LoginProfileDurationBag {
  MaxSigninSessionDuration?: unknown;
}

const durationOf = (bag: LoginProfileDurationBag | undefined): number | undefined => {
  const raw = bag?.MaxSigninSessionDuration;
  if (raw == null) return undefined;
  return coerceCfnInteger(raw) ?? (raw as number);
};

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

export function sentUndeclaredResetFlag(noted: OwnWriteRemovals | undefined): boolean | undefined {
  const sent = noted?.get(SENT_FLAG_NOTE);
  if (sent === undefined || sent.size !== 1) return undefined;
  return sent.has('true') ? true : sent.has('false') ? false : undefined;
}
