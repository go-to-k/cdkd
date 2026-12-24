import {
  cdkdRemedy,
  pasteableCommand,
  proseQuoted,
  type CommandArg,
  type PasteableCommand,
  SHELL_ACTIVE_WHY,
  isInertUnquoted,
  type WithholdReason,
} from '../../../utils/pasteable-command.js';
import {
  STACK_REF_MAX_CODE_POINTS,
  cutMarker,
  displayIdent,
  displaySafe,
  truncateCodePoints,
} from '../../../utils/display-safe.js';
import { UNRENDERABLE } from '../../../state/lock-contention-message.js';
import {
  JSON_LISTING_HOLE_VALUE,
  accountArgs,
  withheldAccountClause,
} from '../../../state/malformed-resources-bag.js';
import { type LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { type StackState } from '../../../types/state.js';
import { SECRET_PHYSICAL_ID_TYPES } from '../../../provisioning/secret-physical-id.js';

export interface CdkdStateStackTree {
  stackName: string;
  region: string;
  state: StackState;
  /** Of the read the tree was built from; absent on the root. */
  etag?: string | undefined;
  nestedChildren: Map<string, CdkdStateStackTree>;
}

/**
 * These values land in pasteable messages: print only plain identifiers that cannot close the
 * quote or run when unquoted.
 */
export function quotedOrNotShown(value: unknown): string {
  return value === '' ||
    (typeof value === 'string' &&
      !/\s/.test(value) &&
      displayIdent(value, { maxCodePoints: STACK_REF_MAX_CODE_POINTS }) === value &&
      isInertUnquoted(value))
    ? `'${String(value)}'`
    : '(not shown: it is not a plain identifier)';
}

const NOT_SHOWN = '(not shown: it is not a plain identifier)';

export function quotedRegion(region: unknown): string {
  return region === '' ? '(not shown: it is empty)' : quotedOrNotShown(region);
}

/**
 * JSON quotes are not shell-inert (`$( )` and backticks expand), so describe any non-plain or
 * non-inert value.
 */
export function recordValueOrNotShown(value: unknown): string {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= RECORD_VALUE_MAX_CODE_POINTS &&
    RECORD_VALUE_PLAIN.test(value) &&
    isInertUnquoted(value)
    ? value
    : NOT_SHOWN;
}

export function plainOrNotShown(value: unknown): string {
  const quoted = quotedOrNotShown(value);
  return quoted.startsWith("'") && quoted !== "''" ? quoted.slice(1, -1) : quoted;
}

export function adoptionPreparingLabel(logicalId: string): string {
  return `Preparing the adoption of nested child ${plainOrNotShown(logicalId)}`;
}

export function safeDetail(value: unknown): string {
  // Not `String(value)`: it throws on a JSON-derived `{"toString": null}`.
  const safe = displaySafe(value instanceof Error ? value.message : value, { asciiOnly: true });
  if (!safe) return UNRENDERABLE;
  const { text, truncated } = truncateCodePoints(safe, STACK_REF_MAX_CODE_POINTS);
  // No tail digest: a message tail can hold an echoed secret that a bounded masker missed.
  return truncated ? `${text} ${cutMarker(safe.length - text.length)}` : text;
}

const RECORD_VALUE_MAX_CODE_POINTS = 2048;

/**
 * Do not widen `displayIdent`'s plain set instead: it also gates names beside pasteable commands,
 * where `$` and `*` are shell syntax.
 */
const RECORD_VALUE_PLAIN = /^[A-Za-z0-9:_@./+=,~$|#*-]+$/;

/**
 * Record values are untrusted: callers add no quotes; non-plain values are JSON-escaped so
 * distinct ids never print alike.
 */
export function showRecordValue(value: unknown): string {
  const cap = { maxCodePoints: RECORD_VALUE_MAX_CODE_POINTS };
  if (typeof value !== 'string') return displayIdent(value, cap);
  if (
    value.length <= RECORD_VALUE_MAX_CODE_POINTS &&
    RECORD_VALUE_PLAIN.test(value) &&
    isInertUnquoted(value)
  ) {
    return value;
  }
  const codePoints = Array.from(value);
  const escape = (cp: string): string =>
    JSON.stringify(cp)
      .slice(1, -1)
      .replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  let body = '';
  let kept = 0;
  for (const cp of codePoints) {
    const piece = escape(cp);
    if (body.length + piece.length > RECORD_VALUE_MAX_CODE_POINTS) break;
    body += piece;
    kept += 1;
  }
  const withheld = codePoints.length - kept;
  // Digest the escaped form: hashing raw text maps every lone surrogate to U+FFFD, so distinct
  // tails collide.
  return withheld === 0
    ? `"${body}"`
    : `"${body}" ${cutMarker(withheld, codePoints.slice(kept).map(escape).join(''))}`;
}

export function preDeletedLine(physicalId: unknown, readOnly = false): string {
  return readOnly
    ? `✓ read the policy of ${showRecordValue(physicalId)} (phase 2 replaces it in place)`
    : `✓ deleted ${showRecordValue(physicalId)}`;
}

/**
 * `region` is required: `state orphan` without `--stack-region` drops every region. Callers put
 * the command alone on its own line.
 */
export function orphanCommandFor(
  stackName: unknown,
  region: unknown,
  recovery?: LockRecoveryContext
): OrphanCommand {
  const account = accountArgs(recovery);
  const accountNote = spacedAccountClause(recovery, "the next line's command prints");
  // Never `String(x)` the name or region: a non-string such as 123 would pass as exact.
  const identity: CommandArg[] = [
    { value: stackName as string, hole: 'stack', opts: { plainIdent: true } },
    { flag: '--stack-region', value: region as string, hole: 'region', opts: { plainIdent: true } },
  ];
  const built = pasteableCommand('cdkd state orphan', identity);
  if (built.exact) {
    return {
      command: pasteableCommand('cdkd state orphan', [...identity, ...account]).command,
      note: accountNote,
    };
  }
  const reasons = [
    orphanWithheldPart('stack name', stackName, built, 'stack'),
    orphanWithheldPart('region', region, built, 'region'),
  ].filter((part) => part !== '');
  // Commander reads even a quoted leading-`-` positional as an option. Check `typeof` first: a
  // throw here aborts state cleanup.
  const dashName = typeof stackName === 'string' && stackName.startsWith('-');
  return {
    command: pasteableCommand('cdkd state orphan', [
      { hole: 'stack' },
      { flag: '--stack-region', hole: 'region' },
      ...account,
    ]).command,
    note:
      ` The next line's command names neither value, because its record's ` +
      `${reasons.join('; and its ')}. List the records with ` +
      (account.length > 0
        ? `${proseQuoted(cdkdRemedy('cdkd state list', '--json'))} run with the same account flags as the next line's command, and `
        : `${proseQuoted(cdkdRemedy('cdkd state list', '--json'))} and `) +
      (dashName
        ? `repair or remove the one whose stackName and region match by hand — this stack ` +
          `name begins with a '-' and could parse as an option in that position, so do not ` +
          `fill a hole with it.`
        : `act on the one whose stackName and region match, replacing each quoted hole, ` +
          `quotes included, with ${JSON_LISTING_HOLE_VALUE}.`) +
      accountNote,
  };
}

interface OrphanCommand {
  readonly command: string;
  readonly note: string;
}

function orphanWithheldPart(
  what: string,
  raw: unknown,
  built: PasteableCommand,
  hole: string
): string {
  const reason = built.withheld.find((w) => w.hole === hole)?.reason;
  if (reason === undefined) return '';
  if (typeof raw !== 'string') return `${what} is not a string`;
  return `${what} ${orphanWithholdWhy(reason, hole === 'stack')}`;
}

export function orphanWithholdWhy(reason: WithholdReason, positional: boolean): string {
  switch (reason) {
    case 'altered':
      return 'does NOT render exactly (another record may render identically)';
    case 'empty':
      return 'is empty';
    case 'too-long':
      return 'is too long to print';
    case 'option-shaped':
      return positional
        ? `begins with a '-', which 'cdkd state orphan' could parse as a flag`
        : `begins with a '-', which cdkd refuses to print as an argument`;
    case 'not-plain':
      return (
        `is not a plain identifier (a letter or digit, then letters, digits, '~', '_', '.' or '-'), which cdkd does not ` +
        `print on a command line`
      );
    case 'pattern-shaped':
      return `cannot be printed as an argument to 'cdkd state orphan'`;
    case 'shell-active':
      return SHELL_ACTIVE_WHY;
    default: {
      const _exhaustive: never = reason;
      throw new Error(`orphanWithholdWhy: unhandled WithholdReason ${String(_exhaustive)}`);
    }
  }
}

export function rowIdent(value: unknown): string {
  return plainOrNotShown(value);
}

export function spacedAccountClause(
  recovery: LockRecoveryContext | undefined,
  where: string
): string {
  const clause = withheldAccountClause(recovery, where).trimEnd();
  return clause === '' ? '' : ` ${clause}`;
}

/**
 * An `AWS::AppSync::ApiKey`'s `ApiKeyId` is the `x-api-key` secret, so mask it wherever import
 * identifiers can surface.
 */
export function secretImportIdentifierValues(
  entries: Iterable<{
    resourceType: string | undefined;
    resourceIdentifier: Record<string, unknown> | undefined;
  }>
): string[] {
  const out: string[] = [];
  for (const { resourceType, resourceIdentifier } of entries) {
    if (resourceType === undefined || !SECRET_PHYSICAL_ID_TYPES.has(resourceType)) continue;
    const identifier = resourceIdentifier ?? {};
    const values =
      resourceType === 'AWS::AppSync::ApiKey'
        ? [identifier['ApiKeyId']]
        : Object.values(identifier);
    for (const value of values) if (typeof value === 'string' && value !== '') out.push(value);
  }
  return out;
}
