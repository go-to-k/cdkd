import {
  STACK_REF_MAX_CODE_POINTS,
  UNRENDERABLE,
  isPasteableIdent,
} from '../../utils/display-safe.js';
import {
  isInertUnquoted,
  pasteableCommand,
  type CommandArg,
  type WithheldValue,
  SHELL_ACTIVE_WHY,
  type WithholdReason,
} from '../../utils/pasteable-command.js';
import { shellQuote } from '../lock-contention-message.js';
import type { LockRecoveryContext } from '../lock-contention-message.js';
import { SHORT_NAME_MAX_CODE_POINTS, safeIdentifier, safeStackName, safeRegion } from './core.js';
import {
  dropRecordTemplate,
  JSON_LISTING_HOLE_VALUE,
  listingSource,
  accountArgs,
  withheldAccountClause,
} from './account-args.js';

/**
 * Exactness keeps spaces and `:`, enough to forge a labelled destructive command, hence
 * isPasteableIdent too.
 */
export function mayNameTargetWithDestructiveRemedy(stackName: string, region: string): boolean {
  // The region exactness check is needed: isPasteableIdent measures at the larger stack cap.
  return (
    rendersExactly(stackName) &&
    rendersExactly(region, SHORT_NAME_MAX_CODE_POINTS) &&
    isPasteableIdent(stackName) &&
    isPasteableIdent(region)
  );
}

/**
 * Pass only a caller-trusted identity, never the record's own `stackName` / `region`, which can be
 * planted.
 */
export function stackClause(
  stackName: string | undefined,
  region: string | undefined,
  kind = ''
): string {
  if (stackName === undefined) return 'The state record this command loaded';
  const where =
    region === undefined
      ? ''
      : ` (${proseIdentity(region, safeRegion, 'a region that cannot be shown safely here')})`;
  return `State for ${kind ? `${kind} ` : ''}${proseIdentity(stackName, safeStackName, 'a stack whose name cannot be shown safely here')}${where}`;
}

/**
 * A shellQuoted value in prose can still run once quote parity flips, so non-inert values are
 * described instead.
 */
function proseIdentity(value: string, safe: (v: string) => string, description: string): string {
  const shown = safe(value);
  return shown === UNRENDERABLE || isInertUnquoted(shown) ? shellQuote(shown) : description;
}

/**
 * With a known region, omitting `--stack-region` drops every region's record; a v1 record has no
 * region, so omit the flag there. Account flags go on every arm.
 */
export function dropRecordCommand(
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): string {
  if (stackName === undefined || stackName === '') return dropRecordTemplate(recovery);
  const known = region === undefined || region === '' ? undefined : region;
  return pasteableCommand('cdkd state orphan', [
    ...orphanIdentityArgs(stackName, known),
    ...accountArgs(recovery),
  ]).command;
}

export function orphanIdentityVerdict(
  stackName: string,
  region: string | undefined
): { readonly stack: WithholdReason | undefined; readonly region: WithholdReason | undefined } {
  const { withheld } = pasteableCommand('cdkd state orphan', [
    { value: stackName, hole: 'stack' },
    ...(region === undefined ? [] : [orphanRegionArg(region)]),
  ]);
  return {
    stack: withheld.find((w) => w.hole === 'stack')?.reason,
    region: withheld.find((w) => w.hole === 'region')?.reason,
  };
}

/** A withheld region makes the name a hole too: the pair is one identity. */
export function orphanIdentityArgs(stackName: string, region: string | undefined): CommandArg[] {
  if (region === undefined) return [{ value: stackName, hole: 'stack' }];
  const regionWithheld = orphanIdentityVerdict(stackName, region).region !== undefined;
  return [
    regionWithheld ? { hole: 'stack' } : { value: stackName, hole: 'stack' },
    orphanRegionArg(region),
  ];
}

/** Gate the region at the cap its prose renders it at, not the larger stack cap. */
function orphanRegionArg(region: string): CommandArg {
  return {
    flag: '--stack-region',
    value: region,
    hole: 'region',
    opts: { maxCodePoints: SHORT_NAME_MAX_CODE_POINTS },
  };
}

/**
 * Not enough alone to gate a destructive command: add isPasteableIdent, or build it through the
 * shared pasteableCommand gate.
 */
export function rendersExactly(
  value: string,
  maxCodePoints: number = STACK_REF_MAX_CODE_POINTS
): boolean {
  return safeIdentifier(value, maxCodePoints) === value;
}

export function inspectCommand(
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): string {
  return inspectGate(stackName, region, recovery).command;
}

export function inspectClause(
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): string {
  const accounts = withheldAccountClause(recovery, 'the command at the end of this line prints');
  if (stackName === undefined) return accounts;
  const { withheld } = inspectGate(stackName, region, recovery);
  const parts = [
    inspectWithheldPart('stack name above', withheld, 'stack', true),
    inspectWithheldPart('region above', withheld, 'region', false),
  ].filter((part) => part !== '');
  if (parts.length === 0) return accounts;
  const holes = parts.length === 1 ? 'a quoted hole in its place' : 'quoted holes in their place';
  // Restate the option-parse risk unless the stack's own reason is `option-shaped`: the gate
  // reports `altered` / `too-long` first, which do not mention it.
  const stackReason = withheld.find((w) => w.hole === 'stack')?.reason;
  const noFill =
    (stackReason === 'option-shaped'
      ? ''
      : `A value beginning with '-' could parse as an option there, so `) +
    `do not fill the stack hole with it: repair or remove the record by hand. `;
  return (
    `The ${parts.join(', and the ')}, so the command at the end of this line prints ${holes}. ` +
    (stackName.startsWith('-')
      ? noFill.charAt(0).toUpperCase() + noFill.slice(1)
      : `Take the values from ${listingSource(accountArgs(recovery).length > 0)}, replacing ` +
        `each quoted hole in the command at the end of this line, quotes included, with ` +
        `${JSON_LISTING_HOLE_VALUE}. `) +
    accounts
  );
}

function inspectWithheldPart(
  what: string,
  withheld: readonly WithheldValue[],
  hole: string,
  positional: boolean
): string {
  const reason = withheld.find((w) => w.hole === hole)?.reason;
  if (reason === undefined) return '';
  switch (reason) {
    case 'altered':
      return `${what} did not render exactly`;
    case 'empty':
      return `${what} is empty`;
    case 'too-long':
      return `${what} is too long to name in a command`;
    case 'option-shaped':
      return positional
        ? `${what} begins with a '-', which 'cdkd state show' could parse as an option`
        : `${what} begins with a '-', which cdkd refuses to print as an argument`;
    case 'not-plain':
      return (
        `${what} is not a plain identifier (a letter or digit, then letters, digits, '~', ` +
        `'_', '.' or '-'), the only shape the command at the end of this line names, since it sits beside a ` +
        `labelled line`
      );
    case 'shell-active':
      return `${what} ${SHELL_ACTIVE_WHY}`;
    case 'pattern-shaped':
      throw new Error(
        `inspectWithheldPart: 'pattern-shaped' needs a gate option never passed here`
      );
    default: {
      const _exhaustive: never = reason;
      throw new Error(`inspectWithheldPart: unhandled WithholdReason ${String(_exhaustive)}`);
    }
  }
}

function inspectGate(
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): { readonly command: string; readonly withheld: readonly WithheldValue[] } {
  const account = accountArgs(recovery);
  if (stackName === undefined) {
    return pasteableCommand('cdkd state show', [
      { hole: 'stack' },
      { flag: '--stack-region', hole: 'region' },
      { literal: '--json' },
      ...account,
    ]);
  }
  // A refused value prints as a hole, never sanitized; plainIdent also blocks padding that forges
  // a labelled line on wrap.
  return pasteableCommand('cdkd state show', [
    { value: stackName, hole: 'stack', opts: { plainIdent: true } },
    ...(region === undefined
      ? []
      : [
          {
            flag: '--stack-region',
            value: region,
            hole: 'region',
            opts: { plainIdent: true, maxCodePoints: SHORT_NAME_MAX_CODE_POINTS },
          },
        ]),
    { literal: '--json' },
    ...account,
  ]);
}
