/**
 * The `disable` command must change nothing but the protection flag; `evidence` must name the bag
 * read and hold no unsanitized value.
 */

import { displaySafe } from '../utils/display-safe.js';
import { withPasteableAwsProfile } from '../utils/pasteable-aws-profile.js';
import { isInertUnquoted } from '../utils/pasteable-command.js';
import { shellQuote } from '../state/lock-contention-message.js';

export const DELETION_PROTECTION_DOC_POINTER =
  '"Deletion protection blocks a replacement, and deploy cannot clear it" at https://cdkd.dev/cli-deploy-safety/#deletion-protection-blocks-a-replacement-and-deploy-cannot-clear-it';

export const UNNAMEABLE_ID_CLAUSE =
  'Then disable protection out of band, via the console: the physical id cdkd recorded for this ' +
  'resource cannot be reproduced safely on a command line (sanitizing would change it, so a ' +
  'command would act on a different resource, or it holds a character or prefix a pasted shell ' +
  'line, or the AWS CLI itself, would act on, or it is derived from a secret, which a pasted ' +
  'command would print).';

/**
 * The aws CLI itself acts on `file://`/URL prefixes, shorthand `@=` and a leading `-`, so quoting
 * cannot neutralize them.
 */
export const AWS_CLI_ACTIVE_ARG = /^-|^(?:fileb?|https?):\/\/|@=/i;

export function isAwsCliLiteral(value: string): boolean {
  return !AWS_CLI_ACTIVE_ARG.test(value);
}

/**
 * A string the COMPILER can prove is a literal.
 *
 * Two shapes are rejected, and the second is the one a plain
 * `string extends T` test misses:
 *
 *  - a WIDENED `string` -- what every non-literal expression produces:
 *    `'lit ' + String(x)`, a `const` declared `: string`, a value read out of a
 *    builder's return type, a spread of any of those, and (deliberately) a
 *    concatenation of two literals;
 *  - a TEMPLATE LITERAL TYPE carrying an interpolation. `` `aws x ${derived}` ``
 *    does NOT widen to `string` -- its type is `` `aws x ${string}` ``, so
 *    `string extends T` is FALSE and a one-line constraint accepts it, while
 *    the interpolated span is exactly the attacker-controlled text this module
 *    exists to keep out of a pasteable command. `HasInterpolation` walks the
 *    type one character at a time and reports any tail that IS `string`, which
 *    is what a `${...}` hole leaves behind. Measured on the longest literal in
 *    use (203 characters): no depth error, whole-project typecheck unchanged.
 *
 * Both resolve to `never` and fail to assign, at `vp run typecheck`.
 *
 * **Why a TYPE and not a test.** This constraint replaced a source-text sniff
 * over `src/` that was three spellings deep by the time issue [#2610]'s fifth
 * review round reached it: the first cut tested only a value's opening
 * character; the second joined continuation lines only until the value first
 * looked literal, so Prettier's operator-at-line-start layout walked through;
 * the third derived its population from field names near an `identifier`, which
 * a builder returning `{ before, after }` from another module simply exits.
 * Each hole was closed and the next one was found by the next probe. A grep
 * cannot see a type, so the honest fix is to stop grepping: a widened `string`
 * is now a COMPILE ERROR, which no refactor, spread, shorthand or far-away
 * `const` can walk out of. `tests/unit/cli/replacement-remedy-cli-facts.test.ts`
 * pins one `@ts-expect-error` per evasion shape instead.
 *
 * The one shape it also rejects is a concatenation of two LITERALS
 * (`'a' + 'b'` widens to `string` in TypeScript). That is a real cost, paid
 * deliberately: a single literal is what the fence can see, and the one caller
 * that concatenated was rewritten to use one.
 */
type HasInterpolation<T extends string> = string extends T
  ? true
  : T extends `${infer _Head}${infer Rest}`
    ? string extends Rest
      ? true
      : HasInterpolation<Rest>
    : false;

export type CdkdAuthoredLiteral<T extends string> = HasInterpolation<T> extends true ? never : T;

export interface ProtectedReplacementDisableCommand<
  Before extends string = string,
  After extends string = string,
  Caveat extends string = string,
> {
  before: CdkdAuthoredLiteral<Before>;
  identifier: string;
  after?: CdkdAuthoredLiteral<After>;
  caveat?: CdkdAuthoredLiteral<Caveat>;
  /**
   * Withhold an id the masker would change; masking the finished line misses values whose quotes
   * `shellQuote` rewrote.
   */
  maskSecrets?: (text: string) => string;
}

interface ResolvedDisableCommand {
  before: string;
  identifier: string;
  after?: string;
  caveat?: string;
  maskSecrets?: (text: string) => string;
}

export interface ProtectedReplacementAdviceArgs<
  Before extends string = string,
  After extends string = string,
  Caveat extends string = string,
> {
  /** A subject + verb clause with no trailing punctuation. */
  evidence: string;
  replaceFlags: string;
  disable: ProtectedReplacementDisableCommand<Before, After, Caveat>;
}

export function renderDisableCommand<
  Before extends string,
  After extends string = string,
  Caveat extends string = string,
>(disable: ProtectedReplacementDisableCommand<Before, After, Caveat>): string {
  // Keep the exported signature constrained, so a template-derived `before`/`after` stays a
  // compile error.
  const resolved = disable as ResolvedDisableCommand;
  const quoted = pasteableArg(resolved.identifier, resolved.maskSecrets);
  if (quoted === undefined) return '';
  const tail = resolved.after ? ` ${resolved.after}` : '';
  return `${withPasteableAwsProfile(resolved.before)} ${quoted}${tail}`;
}

function pasteableArg(
  value: string,
  maskSecrets: ((text: string) => string) | undefined
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const safe = displaySafe(value, { asciiOnly: true });
  if (!safe || safe !== value) return undefined;
  if (maskSecrets && maskSecrets(safe) !== safe) return undefined;
  // Quoting is not enough: the command is printed inside backticks and prose, where a pasted line
  // can break the quoting.
  if (!isInertUnquoted(safe)) return undefined;
  if (!isAwsCliLiteral(safe)) return undefined;
  return shellQuote(safe);
}

/** Only the type is exported, so no caller can construct raw text that skips the value gate. */
class PasteableAwsCommand {
  readonly text: string | undefined;
  readonly #origin: object;

  constructor(text: string | undefined, origin: object) {
    this.text = text;
    this.#origin = origin;
  }

  builtBy(tag: object): boolean {
    return this.#origin === tag;
  }

  render(): string {
    return this.text ?? WITHHELD_AWS_COMMAND;
  }
}

export type { PasteableAwsCommand };

export const WITHHELD_AWS_COMMAND =
  '[command withheld: a name or id it would carry cannot be printed safely on a command ' +
  'line (inexact, so a pasted copy could act on a different resource, or holding a character ' +
  'or prefix a pasted shell line, or the AWS CLI itself, would act on); use the console]';

export function pasteableAwsCommand(
  maskSecrets?: (text: string) => string
): (
  strings: TemplateStringsArray,
  ...values: ReadonlyArray<string | PasteableAwsCommand>
) => PasteableAwsCommand {
  const tag = (
    strings: TemplateStringsArray,
    ...values: ReadonlyArray<string | PasteableAwsCommand>
  ): PasteableAwsCommand => {
    let text = withPasteableAwsProfile(strings[0] ?? '');
    for (let i = 0; i < values.length; i++) {
      const value = values[i]!;
      // A fragment from another tag passed a different masker, so it withholds the command.
      const rendered =
        value instanceof PasteableAwsCommand
          ? value.builtBy(tag)
            ? value.text
            : undefined
          : pasteableArg(value, maskSecrets);
      if (rendered === undefined) return new PasteableAwsCommand(undefined, tag);
      text += rendered + withPasteableAwsProfile(strings[i + 1] ?? '');
    }
    return new PasteableAwsCommand(text, tag);
  };
  return tag;
}

/**
 * Claim nothing about `UpdateReplacePolicy` or the replacement's outcome: `update()` cannot see
 * them.
 */
export function protectedReplacementAdvice<
  Before extends string,
  After extends string = string,
  Caveat extends string = string,
>(args: ProtectedReplacementAdviceArgs<Before, After, Caveat>): string {
  const { evidence, replaceFlags } = args;
  const command = renderDisableCommand(args.disable);
  const disable = args.disable as ResolvedDisableCommand;
  const head =
    `${evidence}, so ${replaceFlags} alone will NOT succeed while AWS still has protection on: ` +
    `the replacement DELETES the resource, AWS refuses that delete while protection is on, and ` +
    `cdkd deploy has no --remove-protection flag to clear it (only cdkd destroy and ` +
    `cdkd state destroy act on one). Read ${DELETION_PROTECTION_DOC_POINTER} BEFORE you disable ` +
    `anything: whether disabling helps at all, and what the flag ends up as, depend on your ` +
    `UpdateReplacePolicy and on whether the deploy completes — neither of which this refusal can ` +
    `see.`;
  if (!command) return `${head} ${UNNAMEABLE_ID_CLAUSE} Then re-run with ${replaceFlags}.`;
  const caveat = disable.caveat ? ` ${disable.caveat}` : '';
  return (
    `${head} Then disable protection out of band — \`${command}\`, or via the console.${caveat} ` +
    `Then re-run with ${replaceFlags}.`
  );
}
