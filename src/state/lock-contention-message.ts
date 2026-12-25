import {
  displaySafe,
  displayStackName,
  plainIdentOr,
  UNRENDERABLE,
} from '../utils/display-safe.js';
import {
  commandHole,
  isInertUnquoted,
  pasteableCommand,
  shellQuote,
} from '../utils/pasteable-command.js';

export { commandHole, shellQuote };
import { DEFAULT_STATE_PREFIX } from './state-prefix.js';
import type { LockManager } from './lock-manager.js';
import { lockHolderLiveness, type LockHolderLiveness } from './lock-holder-liveness.js';

export interface LockRecoveryContext {
  profile?: string | undefined;
  /**
   * The resolved state bucket, not the raw flag. Always emitted: it is the bucket the lock lives
   * in, and `--profile` alone leaves the account ambiguous.
   */
  stateBucket?: string | undefined;
  statePrefix?: string | undefined;
}

export { UNRENDERABLE };

export type LockSubject = 'stack' | 'nested stack' | 'nested-stack child';

export interface LockContentionArgs {
  lockManager: Pick<LockManager, 'getLockInfo'>;
  stackName: string;
  region: string;
  subject?: LockSubject | undefined;
  recovery?: LockRecoveryContext | undefined;
  heldClause?: string | undefined;
  suffix?: string | undefined;
}

/** Pass the raw expiresAt, never a difference, so the non-finite test agrees with isLockExpired. */
export function formatLockExpiry(expiresAt: number): string {
  if (!Number.isFinite(expiresAt)) return 'expires at an unknown time';
  const remainingMs = expiresAt - Date.now();
  return remainingMs > 0
    ? `expires in ${formatDuration(remainingMs)}`
    : `expired ${formatDuration(-remainingMs)} ago`;
}

const LOCK_OWNER_DESCRIBED = 'a lock owner that is not a plain identifier';
const LOCK_OPERATION_DESCRIBED = 'a lock operation that is not a plain identifier';

/**
 * A non-plain or comma-bearing owner is described, not echoed: it could forge this line's labels
 * and make a live lock read as expired.
 */
export function formatLockOwner(owner: string): string {
  if (owner === '') return 'an unnamed holder';
  return owner.includes(',') ? LOCK_OWNER_DESCRIBED : plainIdentOr(owner, LOCK_OWNER_DESCRIBED);
}

export function formatLockOperation(operation: string): string {
  return operation.includes(',')
    ? LOCK_OPERATION_DESCRIBED
    : plainIdentOr(operation, LOCK_OPERATION_DESCRIBED);
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${seconds % 60}s`;
}

/**
 * Suppress the whole command, never print a hole: force-unlock on a not-quite-right name deletes
 * another stack's lock.
 */
export function buildForceUnlockCommand(
  stackName: string,
  /**
   * undefined = legacy lock key (no region). An empty string is refused: force-unlock reads it as
   * unset and widens to every region.
   */
  region: string | undefined,
  recovery?: LockRecoveryContext
): string {
  const recoveryFlags = recoveryCommandFlags(recovery);
  const built = pasteableCommand(
    'cdkd force-unlock',
    region === undefined
      ? [{ value: stackName, hole: 'stack', opts: { plainIdent: true } }]
      : [
          { value: stackName, hole: 'stack', opts: { plainIdent: true } },
          { flag: '--stack-region', value: region, hole: 'region', opts: { plainIdent: true } },
        ],
    recoveryFlags.flags
  );
  if (!built.exact || !recoveryFlags.exact) return '';
  return built.command;
}

export interface RecoveryCommandFlags {
  flags: string[];
  /**
   * An inexact value becomes a quoted hole: the altered spelling or omitting the flag would target
   * a different account or key space.
   */
  exact: boolean;
}

export function recoveryCommandFlags(recovery?: LockRecoveryContext): RecoveryCommandFlags {
  // Shell-active values are inexact too: quoting fails if the operator pastes after an unbalanced
  // quote.
  const gated = (value: string | undefined): { text: string; exact: boolean } => {
    const v = sanitizeRecoveryValue(value);
    return { text: v.text, exact: v.exact && isInertUnquoted(v.text) };
  };
  const profile = gated(recovery?.profile);
  const stateBucket = gated(recovery?.stateBucket);
  const statePrefix = gated(recovery?.statePrefix);
  const flags: string[] = [];
  // cdkd-profile-display: already sanitized AND already gated. Every value
  // below came out of `sanitizeRecoveryValue`, which applies `displaySafe` and
  // reports whether that CHANGED anything, and a fragment it changed is printed
  // as a `<profile>` hole, never as text. So a second `displayIdent` pass here
  // could only alter a value that is by construction byte-identical to the
  // user's -- which would name a different lock, the harm this whole function
  // exists to avoid. `tests/unit/state/lock-contention-message.test.ts` holds
  // the behavioural proof; this comment is the verdict the source-shape fence
  // cannot derive.
  if (profile.text || !profile.exact) {
    flags.push(
      profile.exact
        ? `--profile ${shellQuote(profile.text)}`
        : `--profile ${commandHole('profile')}`
    );
  }
  if (stateBucket.text || !stateBucket.exact) {
    flags.push(
      stateBucket.exact
        ? `--state-bucket ${shellQuote(stateBucket.text)}`
        : `--state-bucket ${commandHole('bucket')}`
    );
  }
  // Test for undefined, not truthiness: an empty --state-prefix is valid and keys records under
  // `/`.
  const prefix = recovery?.statePrefix;
  if (prefix !== undefined && prefix !== DEFAULT_STATE_PREFIX) {
    flags.push(
      statePrefix.exact
        ? `--state-prefix ${shellQuote(statePrefix.text)}`
        : `--state-prefix ${commandHole('prefix')}`
    );
  }
  return { flags, exact: profile.exact && stateBucket.exact && statePrefix.exact };
}

export function sanitizeRecoveryValue(value: string | undefined): { text: string; exact: boolean } {
  if (value === undefined) return { text: '', exact: true };
  const text = displaySafe(value);
  return { text, exact: text === value };
}

/** Keep in step with the suppression guard in buildForceUnlockCommand. */
export const UNREPRODUCIBLE_LOCK_VALUES = 'the name, region, profile, state bucket or state prefix';

export const UNREPRODUCIBLE_LOCK_CLAUSE =
  `Inspect the lock object directly: ${UNREPRODUCIBLE_LOCK_VALUES} recorded for ` +
  `this stack cannot be reproduced safely on a command line (changed by sanitizing, ` +
  `unrenderable, empty, too long, not a plain identifier, beginning with '-', which ` +
  `cdkd refuses rather ` +
  `than risk it parsing ` +
  `as an option, or holding whitespace or a character a shell treats specially), so no ` +
  `command is shown: one built from it could address a different lock or run part of ` +
  `it as shell.`;

export function forceQuitRecoveryClause(
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): string {
  const command = buildForceUnlockCommand(stackName, region, recovery);
  return command
    ? ` If the next run reports a lock, run: ${command}`
    : ` ${UNREPRODUCIBLE_LOCK_CLAUSE}`;
}

export async function buildLockContentionMessage(args: LockContentionArgs): Promise<string> {
  const { lockManager, stackName, region, subject = 'stack', recovery, heldClause, suffix } = args;

  let held = heldClause ?? 'another cdkd process holds it';
  let liveness: LockHolderLiveness | undefined;
  try {
    const info = await lockManager.getLockInfo(stackName, region);
    if (info) {
      const operation = info.operation ? `, operation: ${formatLockOperation(info.operation)}` : '';
      const expires = formatLockExpiry(info.expiresAt);
      const owner = displaySafe(info.owner);
      const holder = owner
        ? `held by ${formatLockOwner(owner)}${operation}`
        : `held by an unnamed holder`;
      held = `${heldClause ? `${heldClause} — ` : ''}${holder}, ${expires}`;
      // Set last, and only for a named holder: setting it earlier can pair the degraded fallback
      // wording with a verdict about the holder.
      if (owner) liveness = lockHolderLiveness(info.owner);
    }
  } catch {
    // Best-effort: a read error must not mask the contention.
  }

  // `verdict` must read whole on its own: the no-command branch below drops `beforeCommand`.
  const [verdict, beforeCommand] =
    liveness === undefined
      ? ['Wait for it to finish.', 'If you are certain no other process is active']
      : liveness.state === 'running'
        ? [
            'That process is still running — wait for it to finish.',
            'Only if you are certain it is gone',
          ]
        : liveness.state === 'gone'
          ? [
              `No process ${liveness.pid} is running on this machine, so that run was probably ` +
                `killed or crashed.`,
              'If no other cdkd process is working on the stack',
            ]
          : [
              'If that run is still working, wait for it to finish.',
              'Only if you are certain it is gone',
            ];

  // The command goes last and unwrapped: wrapping it in quotes collides with shellQuote and breaks
  // pasting.
  const recoveryCommand = buildForceUnlockCommand(stackName, region, recovery);

  // Keep the stack name in displayStackName, never hand-quoted: a crafted name would break out and
  // run when pasted.
  const safeRegion = displaySafe(region, { asciiOnly: true }) || UNRENDERABLE;
  const head =
    `Could not acquire lock for ${subject} ${displayStackName(stackName)} (${safeRegion}) — ${held}.` +
    (suffix ? ` ${suffix}` : '');

  if (!recoveryCommand) {
    return (
      `${head} ${verdict} ` +
      `No recovery command can be shown: ${UNREPRODUCIBLE_LOCK_VALUES} recorded ` +
      `for this lock cannot be reproduced safely on a command line (changed by ` +
      `sanitizing, unrenderable, empty, too long, not a plain identifier, beginning with ` +
      `'-', which cdkd ` +
      `refuses rather than risk it ` +
      `parsing as an option, or holding whitespace or a character a shell treats ` +
      `specially), so no command is shown: one built from it could ` +
      `address a different lock or run part of it as shell — inspect the lock object directly.`
    );
  }

  return `${head} ${verdict} ${beforeCommand}, run: ${recoveryCommand}`;
}
