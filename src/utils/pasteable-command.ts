/**
 * Print commands unwrapped, each on its own line: a quote in an interpolated value closes a prose
 * wrapper and the rest runs as shell.
 */

import {
  displayIdent,
  displaySafe,
  isPasteableIdent,
  ROLE_ARN_MAX_CODE_POINTS,
  STACK_REF_MAX_CODE_POINTS,
  truncateCodePoints,
  UNRENDERABLE,
} from './display-safe.js';
import { pasteableRunFlags, pasteableVerbFlags } from './pasteable-run-context.js';

/** For run-flag values; deliberately wider than PASTE_ARG_UNSAFE. */
export const SHELL_ACTIVE = /[\s'"`$;&|<>()*?[\]{}!#~\\^=%,]/;

/**
 * Deliberately narrower than SHELL_ACTIVE: real names carry mid-word `#`, `=`, `,`, `~` (nested
 * stacks: `Parent~Child`).
 */
export const PASTE_ARG_UNSAFE = /[\s'"`$;&|<>()\\*?[\]{}!]|^[#=]|(?:^|[=:])~/;

export function shellQuote(value: string): string {
  // `~` is deliberately not in the unquoted set: it can tilde-expand.
  return /^[A-Za-z0-9._/@:+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Must match the breaks `tests/unit/utils/paste-harness.ts` splits on. */
const CLAUSE_BREAK = /: | -- | — |[.!?]\s/;

export function hasClauseBreak(text: string): boolean {
  return CLAUSE_BREAK.test(text);
}

export const UNSHOWABLE_VALUE = 'a value that cannot be shown safely here';

/**
 * Pass `displayIdent` output, not the raw value. Test the render for clause breaks: `displayIdent`
 * can create them.
 */
export function shellBoundedDisplay(shown: string): string {
  if (hasClauseBreak(shown)) return UNSHOWABLE_VALUE;
  return shown.startsWith('"') || shown === UNRENDERABLE ? shellQuote(shown) : shown;
}

/** Quoted because a bare `<name>` is two shell redirections. */
export function commandHole(name: string): string {
  return `'<${name}>'`;
}

export type CommandArg =
  /** Only words cdkd chose: passed through unquoted and ungated, so never user-controlled. */
  | { literal: string }
  | { value: string; hole: string; opts?: ValueGateOptions }
  | { flag: string; value: string; hole: string; opts?: ValueGateOptions }
  | { hole: string }
  | { flag: string; hole: string };

export interface ValueGateOptions {
  /** Set when the command matches PATTERNS: `*` is a wildcard and `/` selects by display path. */
  readonly patternMatched?: boolean;
  /**
   * Set when the command sits beside a labelled line: a wrapped quoted value can forge a runnable
   * screen row.
   */
  readonly plainIdent?: boolean;
  /** Must not exceed the cap the caller's prose displays the value at (e.g. 128 for a region). */
  readonly maxCodePoints?: number;
}

export type WithholdReason =
  | 'altered'
  | 'empty'
  | 'too-long'
  | 'option-shaped'
  | 'pattern-shaped'
  | 'shell-active'
  | 'not-plain';

/** Must spell no shell character: it is pasted along with the message. */
export const SHELL_ACTIVE_WHY =
  'holds whitespace or a character a shell treats specially, and only a value that stays ' +
  'inert without its quotes is named in a command here, since text pasted before the ' +
  'command can undo the quotes and leave it to run as shell';

export interface WithheldValue {
  readonly hole: string;
  readonly reason: WithholdReason;
}

export interface PasteableCommand {
  /**
   * Print unwrapped on its own line. Inside a sentence use `proseQuoted`, which adds quotes only
   * when the command holds no quote character.
   */
  readonly command: string;
  /** Gate refusals only: a caller-supplied `hole` sets `exact` false without adding an entry here. */
  readonly withheld: readonly WithheldValue[];
  /**
   * Print the hole; suppress only a command that writes, where a hole filled from nearby prose
   * could hit the wrong record or lock.
   */
  readonly exact: boolean;
}

export function plainOrDescribed(value: string, what: string): string {
  return isPasteableIdent(value) ? value : `a ${what} that is not a plain identifier`;
}

export function quotedOrDescribed(value: string, what: string): string {
  return isPasteableIdent(value) ? `'${value}'` : plainOrDescribed(value, what);
}

/**
 * `maskToken`: an id already masked may keep `displayIdent`'s quoted render (`*` is literal inside
 * double quotes).
 */
export function physicalIdShownBesideCommand(
  value: unknown,
  opts?: { maskToken?: string }
): string | undefined {
  if (typeof value !== 'string' || value.startsWith('-')) return undefined;
  const plain = (text: string): boolean =>
    isInertUnquoted(text) &&
    displayIdent(text, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }) === text;
  if (plain(value)) return value;
  const token = opts?.maskToken;
  if (token === undefined || token === '' || !value.includes(token)) return undefined;
  const rendered = displayIdent(value, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
  return value.split(token).every((part) => part === '' || plain(part)) &&
    rendered === JSON.stringify(value)
    ? rendered
    : undefined;
}

export function isInertUnquoted(value: string): boolean {
  return !PASTE_ARG_UNSAFE.test(value);
}

/**
 * First match wins and picks the caller's sentence; `not-plain` stays last because it subsumes the
 * other arms.
 */
function withholdReason(
  value: string,
  opts: ValueGateOptions | undefined
): WithholdReason | undefined {
  if (value === '') return 'empty';
  const safe = displaySafe(value, { asciiOnly: true });
  if (safe !== value) return 'altered';
  const cap =
    opts?.maxCodePoints !== undefined && Number.isFinite(opts.maxCodePoints)
      ? Math.max(1, opts.maxCodePoints)
      : STACK_REF_MAX_CODE_POINTS;
  if (truncateCodePoints(safe, cap).truncated) return 'too-long';
  if (value.startsWith('-')) return 'option-shaped';
  if (opts?.patternMatched === true && (value.includes('*') || value.includes('/'))) {
    return 'pattern-shaped';
  }
  if (opts?.plainIdent === true) return isPasteableIdent(value) ? undefined : 'not-plain';
  if (!isInertUnquoted(value)) return 'shell-active';
  return undefined;
}

/**
 * Appends this run's account flags; a hint naming another account's record must build its own
 * command.
 */
export function pasteableCommand(
  verb: string,
  args: readonly CommandArg[] = [],
  extraFlags: readonly string[] = []
): PasteableCommand {
  let exact = true;
  const withheld: WithheldValue[] = [];
  const parts: string[] = [verb];
  for (const arg of args) {
    if ('literal' in arg) {
      parts.push(arg.literal);
      continue;
    }
    if (!('value' in arg)) {
      if ('flag' in arg) parts.push(arg.flag);
      parts.push(commandHole(arg.hole));
      exact = false;
      continue;
    }
    const reason = withholdReason(arg.value, arg.opts);
    let rendered: string;
    if (reason === undefined) {
      rendered = shellQuote(arg.value);
    } else {
      rendered = commandHole(arg.hole);
      exact = false;
      withheld.push({ hole: arg.hole, reason });
    }
    if ('flag' in arg) parts.push(arg.flag);
    parts.push(rendered);
  }
  parts.push(...extraFlags);
  parts.push(...runFlagWords(verb, args, extraFlags));
  return { command: parts.join(' '), exact, withheld };
}

/**
 * `literals` must be cdkd-chosen words: the command may sit inside a sentence. Run flags matter:
 * `--aws-emulator` keeps a paste off real AWS.
 */
export function cdkdRemedy(verb: string, ...literals: readonly string[]): string {
  return pasteableCommand(
    verb,
    literals.map((literal) => ({ literal }))
  ).command;
}

/**
 * Test the final string: appended flags and quoted values carry quotes that would close the
 * wrapper.
 */
export function proseQuoted(command: string, quote: "'" | '`' | '"' = "'"): string {
  return /['"`]/.test(command) ? command : `${quote}${command}${quote}`;
}

export function deployReplaceCommand(stateful = false): string {
  return stateful
    ? cdkdRemedy('cdkd deploy', '--replace', '--force-stateful-recreation')
    : cdkdRemedy('cdkd deploy', '--replace');
}

/** `--role-arn` is always a hole: the ARN carries the account id. */
function runFlagWords(
  verb: string,
  args: readonly CommandArg[],
  extraFlags: readonly string[]
): string[] {
  const accepted = pasteableVerbFlags(verb);
  if (accepted === undefined) return [];
  const present = new Set<string>();
  for (const arg of args) {
    if ('flag' in arg) present.add(arg.flag);
    else if ('literal' in arg) present.add(arg.literal.split(' ')[0]!);
  }
  for (const f of extraFlags) present.add(f.split(' ')[0]!);
  const run = pasteableRunFlags();
  const out: string[] = [];
  const add = (
    flag: string,
    value: string | undefined,
    hole: string,
    allowEmpty: boolean
  ): void => {
    if (value === undefined || (value === '' && !allowEmpty)) return;
    if (!accepted.has(flag) || present.has(flag)) return;
    const inert =
      displaySafe(value) === value &&
      !value.startsWith('-') &&
      !SHELL_ACTIVE.test(value) &&
      // Invisible format characters survive `displaySafe` and would make the display lie about the
      // value.
      !/\p{Cf}/u.test(value) &&
      !truncateCodePoints(value, STACK_REF_MAX_CODE_POINTS).truncated;
    // cdkd-profile-display: printed only when inert in a shell (no whitespace,
    // no shell-active character, no leading `-`, unaltered by `displaySafe`),
    // else as a literal hole.
    out.push(`${flag} ${value === '' || inert ? shellQuote(value) : commandHole(hole)}`);
  };
  add('--profile', run.profile, 'profile', false);
  add('--state-bucket', run.stateBucket, 'bucket', false);
  // Test defined, not truthy: `--state-prefix ''` is a real key space.
  add('--state-prefix', run.statePrefix, 'prefix', true);
  if (run.roleArn === true && accepted.has('--role-arn') && !present.has('--role-arn')) {
    out.push(`--role-arn ${commandHole('role-arn')}`);
  }
  // Use the `=` form: the URL is optional, so a separate word could be confused with a positional.
  if (run.awsEmulator !== undefined && accepted.has('--aws-emulator')) {
    if (!present.has('--aws-emulator')) {
      const url = run.awsEmulator;
      out.push(
        url === true
          ? '--aws-emulator'
          : `--aws-emulator=${isInertUnquoted(url) ? url : commandHole('url')}`
      );
    }
  }
  return out;
}

export function withheldTargetClause(
  built: PasteableCommand,
  hole: string,
  verb: string,
  subject = "This record's name"
): string {
  // `hole` must match the name given to `pasteableCommand`, or the sentence is silently dropped.
  const reason = built.withheld.find((w) => w.hole === hole)?.reason;
  if (reason === undefined) return '';
  let why: string;
  switch (reason) {
    case 'altered':
      why = `does NOT render exactly, so another record may render identically`;
      break;
    case 'empty':
      why = `is empty`;
      break;
    case 'too-long':
      why = `is too long to print`;
      break;
    case 'option-shaped':
      why =
        `begins with a '-', so it is not safe to print as an argument to '${verb}' — a ` +
        `name like '--all' is parsed as the FLAG and targets every stack`;
      break;
    case 'pattern-shaped':
      why = `would be read as a PATTERN by '${verb}', which can match other stacks`;
      break;
    case 'shell-active':
      why = SHELL_ACTIVE_WHY;
      break;
    case 'not-plain':
      why =
        `is not a plain identifier (a letter or digit, then letters, digits, '~', '_', '.' ` +
        `or '-'), the only shape named in a command here, since a name outside it can run as ` +
        `shell or read as a line of this message once the terminal wraps`;
      break;
    default: {
      const _exhaustive: never = reason;
      throw new Error(`withheldTargetClause: unhandled WithholdReason ${String(_exhaustive)}`);
    }
  }
  return (
    ` ${subject} ${why} — so it is not named in the command below; ` +
    `list the records as stored with ${proseQuoted(cdkdRemedy('cdkd state list', '--long'))} and act on the one whose key ` +
    `matches.`
  );
}
