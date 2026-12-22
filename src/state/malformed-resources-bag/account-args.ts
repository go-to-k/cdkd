import { isPasteableIdent } from '../../utils/display-safe.js';
import {
  cdkdRemedy,
  pasteableCommand,
  proseQuoted,
  type CommandArg,
  type WithheldValue,
  SHELL_ACTIVE_WHY,
  type WithholdReason,
} from '../../utils/pasteable-command.js';
import type { LockRecoveryContext } from '../lock-contention-message.js';
import { DEFAULT_STATE_PREFIX } from '../state-prefix.js';

/** Holes stay literal and quoted: a bare <name> is a shell redirection when pasted. */
export function dropRecordTemplate(recovery: LockRecoveryContext | undefined): string {
  return pasteableCommand('cdkd state orphan', [
    { hole: 'stack' },
    { flag: '--stack-region', hole: 'region' },
    ...accountArgs(recovery),
  ]).command;
}

export function dropRecordLine(recovery: LockRecoveryContext | undefined): string {
  return `Drop the record: ${dropRecordTemplate(recovery)}`;
}

export const JSON_LISTING_HOLE_VALUE = 'the value decoded from its JSON string, then shell-quoted';

const LISTING_SOURCE_TAIL =
  `which prints each name as a JSON string, escaped but never trimmed or sanitized, and act ` +
  `on the one whose stackName and region match (a legacy record that names no region lists it as null)`;
function listingCommand(): string {
  return proseQuoted(cdkdRemedy('cdkd state list', '--json'));
}
function listingSourceUnflagged(): string {
  return `${listingCommand()}, ${LISTING_SOURCE_TAIL}`;
}

export function listingSource(flagged: boolean): string {
  return flagged
    ? `${listingCommand()} run with the same account flags as the command at the end of ` +
        `this line, ${LISTING_SOURCE_TAIL}`
    : listingSourceUnflagged();
}

/** Use --json, never --long: --long trims names and can point at a sibling stack. */
export function withheldListingPointerProse(): string {
  return (
    `${listingSourceUnflagged()}, filling the Inspect command's holes from it — replacing each quoted ` +
    `hole, quotes included, with ${JSON_LISTING_HOLE_VALUE}`
  );
}

export function withheldListingPointer(recovery: LockRecoveryContext | undefined): {
  readonly pointer: string;
  readonly line: string | undefined;
} {
  const args = accountArgs(recovery);
  if (args.length === 0) return { pointer: withheldListingPointerProse(), line: undefined };
  return {
    pointer:
      `the 'Find the exact name' command below, ${LISTING_SOURCE_TAIL}, filling the Inspect ` +
      `command's holes from it — replacing each quoted hole, quotes included, with ` +
      JSON_LISTING_HOLE_VALUE,
    line: `Find the exact name: ${pasteableCommand('cdkd state list', [{ literal: '--json' }, ...args]).command}`,
  };
}

/**
 * Stricter than recoveryCommandFlags (plainIdent): a quoted value could still forge a labelled
 * line when the terminal wraps.
 */
export function accountArgs(recovery: LockRecoveryContext | undefined): CommandArg[] {
  if (recovery === undefined) return [];
  const args: CommandArg[] = [];
  if (recovery.profile) {
    args.push({
      flag: '--profile',
      value: recovery.profile,
      hole: 'profile',
      opts: { plainIdent: true },
    });
  }
  if (recovery.stateBucket) {
    args.push({
      flag: '--state-bucket',
      value: recovery.stateBucket,
      hole: 'bucket',
      opts: { plainIdent: true },
    });
  }
  const prefix = recovery.statePrefix;
  if (prefix !== undefined && prefix !== DEFAULT_STATE_PREFIX) {
    args.push(
      prefix === ''
        ? { literal: `--state-prefix ''` }
        : { flag: '--state-prefix', value: prefix, hole: 'prefix', opts: prefixGate(prefix) }
    );
  }
  return args;
}

/** Checked per `/` segment: a slash prefix such as team/dev is legitimate. */
function prefixGate(prefix: string): { plainIdent?: true } {
  return prefix.split('/').every((seg) => isPasteableIdent(seg)) ? {} : { plainIdent: true };
}

const ACCOUNT_FLAG_BY_HOLE: Readonly<Record<string, string>> = {
  profile: '--profile',
  bucket: '--state-bucket',
  prefix: '--state-prefix',
};

export function withheldAccountClause(
  recovery: LockRecoveryContext | undefined,
  where: string
): string {
  const slashPrefix = recovery?.statePrefix?.includes('/') === true;
  const parts = withheldAccountValues(recovery)
    .filter((w) => ACCOUNT_FLAG_BY_HOLE[w.hole] !== undefined)
    .map(
      (w) =>
        `the '${ACCOUNT_FLAG_BY_HOLE[w.hole]}' value this run was given ${
          w.hole === 'prefix' && w.reason === 'not-plain' && slashPrefix
            ? PREFIX_NOT_PLAIN_WHY
            : accountReason(w.reason)
        }`
    );
  if (parts.length === 0) return '';
  const sentence = parts.join(', and ');
  const holes = parts.length === 1 ? 'a quoted hole in its place' : 'quoted holes in their place';
  return (
    `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}, so ${where} ${holes}: replace ` +
    `each such hole whole, quotes included, with the shell-quoted value you passed this run. `
  );
}

const PREFIX_NOT_PLAIN_WHY =
  `has a '/'-separated part that is not a plain identifier (a letter or digit, then letters, ` +
  `digits, '~', '_', '.' or '-'), the only shape printed in a command beside a labelled line`;

function accountReason(reason: WithholdReason): string {
  switch (reason) {
    case 'altered':
      return 'does not render exactly';
    case 'empty':
      return 'is empty';
    case 'too-long':
      return 'is too long to print';
    case 'option-shaped':
      return `begins with a '-', which cdkd refuses to print as an argument`;
    case 'pattern-shaped':
      return 'would be read as a pattern';
    case 'shell-active':
      return SHELL_ACTIVE_WHY;
    case 'not-plain':
      return (
        `is not a plain identifier (a letter or digit, then letters, digits, '~', '_', '.' or ` +
        `'-'), the only shape printed in a command beside a labelled line`
      );
    default: {
      const _exhaustive: never = reason;
      throw new Error(`accountReason: unhandled WithholdReason ${String(_exhaustive)}`);
    }
  }
}

function withheldAccountValues(
  recovery: LockRecoveryContext | undefined
): readonly WithheldValue[] {
  return pasteableCommand('cdkd', accountArgs(recovery)).withheld;
}

export function confirmKeyListing(recovery: LockRecoveryContext | undefined): string {
  return accountArgs(recovery).length === 0
    ? proseQuoted(cdkdRemedy('cdkd state list', '--long'))
    : `${proseQuoted(cdkdRemedy('cdkd state list', '--long'))} run with the same account flags as the command lines below`;
}

export function destroyAccountClause(recovery: LockRecoveryContext | undefined): string {
  const clause = withheldAccountClause(recovery, 'the command lines below print');
  return clause === '' ? '' : ` ${clause.trimEnd()}`;
}
