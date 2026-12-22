import { safeStringify } from '../../../utils/aws-failure-text.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { errorCauseChain } from '../../../deployment/secret-redaction.js';
import { displayIdent, displayStackName } from '../../../utils/display-safe.js';
import type { SecretSafeKeyDisplay } from '../../../deployment/outputs-export-alias.js';
import { STATE_RESOURCES_MALFORMED } from '../../../state/malformed-resources-bag.js';

export class ScrubNeededError extends CdkdError {
  readonly silent: boolean = true;

  constructor() {
    super('scrub needed', 'SCRUB_NEEDED');
    this.name = 'ScrubNeededError';
    Object.setPrototypeOf(this, ScrubNeededError.prototype);
  }
}

/**
 * Distinct class so the exports-index catch rethrows it instead of reporting the index as
 * unreadable.
 */
export class ScrubIndexInvariantError extends CdkdError {
  readonly exitCode: number = 2;

  constructor(message: string) {
    super(message, 'SCRUB_EXPORT_INDEX_INVARIANT');
    this.name = 'ScrubIndexInvariantError';
    Object.setPrototypeOf(this, ScrubIndexInvariantError.prototype);
  }
}

/**
 * Withhold non-ASCII: displayIdent blanks it after the secret check, which can print the secret
 * itself.
 */
export function renderStateKeyForLine(
  shown: SecretSafeKeyDisplay,
  withheldBecause = 'it holds a secret this run recorded'
): string {
  if (shown.kind !== 'withheld' && /[^ -~]/.test(shown.text)) {
    return '(name withheld: it carries characters this line cannot show as tested)';
  }
  switch (shown.kind) {
    case 'safe':
      return displayIdent(shown.text);
    case 'masked':
      return `(masked: ${displayIdent(shown.text)})`;
    case 'withheld':
      return `(name withheld: ${withheldBecause})`;
  }
}

// Exit code 2 (error), since 1 means `--fail` found plaintext.
export class ScrubRefusalError extends CdkdError {
  readonly exitCode: number = 2;

  constructor(message: string, code: string) {
    super(message, code);
    this.name = 'ScrubRefusalError';
    Object.setPrototypeOf(this, ScrubRefusalError.prototype);
  }
}

/** Use errorCauseChain so only links that maskSecretsInError masked get printed. */
export function describeFailure(err: unknown): string {
  // `safeStringify`, not `String`: a throw here would abort the whole `--all` run.
  if (!(err instanceof Error)) return safeStringify(err);
  return errorCauseChain(err)
    .map((link, i) => (i === 0 ? link.message : `\n    Caused by: ${link.message}`))
    .join('');
}

export function scrubStacksFailedError(failures: ReadonlyArray<{ stackName: string }>): CdkdError {
  return new ScrubRefusalError(
    `${failures.length} stack(s) could not be scrubbed: ` +
      `${failures.map((f) => displayStackName(f.stackName)).join(', ')}. ` +
      `Each one's reason was logged as it happened — see the ` +
      `'Scrub of <stack> failed:' line above for it.`,
    'SCRUB_STACKS_FAILED'
  );
}

export function droppedOutputReadersUnverifiedError(
  stackNames: readonly string[]
): ScrubRefusalError {
  const names = stackNames.map((n) => displayIdent(n)).join(', ');
  return new ScrubRefusalError(
    `${stackNames.length} stack(s) hold output keys their template no longer declares, and ` +
      `the other stacks' state could not be read to confirm none of them reads one, so none ` +
      `was dropped: ${names}. Those stacks were scrubbed for everything else. Fix the read ` +
      `(see the warnings above) and re-run.`,
    'SCRUB_DROPPED_OUTPUT_READERS_UNVERIFIED'
  );
}

export function damagedProducerRecordsError(stackNames: readonly string[]): ScrubRefusalError {
  const names = stackNames.map((n) => displayIdent(n)).join(', ');
  return new ScrubRefusalError(
    `${stackNames.length} stack(s) import a value from a PRODUCER whose state record has no ` +
      `readable 'outputs' map, so this run could not tell whether that producer still holds ` +
      `the plaintext: ${names}. Those stacks were scrubbed for everything else and are NOT ` +
      `reported clean. Repair the producer record and scrub it first, then re-run. See the ` +
      `warnings above for which producer.`,
    'SCRUB_PRODUCER_RECORD_UNREADABLE'
  );
}

export function malformedRecordsAuditedError(
  stackNames: readonly string[],
  outputStackNames: readonly string[],
  orphanStackNames: readonly string[]
): ScrubRefusalError {
  // `displayIdent`, not hand-quoting: a name containing a quote could forge an extra list entry.
  const safeNames = (names: readonly string[]): string =>
    names.map((n) => displayIdent(n)).join(', ');
  const parts: string[] = [];
  if (stackNames.length > 0) {
    parts.push(
      `${stackNames.length} stack(s) were audited with an INCOMPLETE resource set because ` +
        `their state record has no readable 'resources' map, or a row inside it that cannot ` +
        `be read as a resource: ${safeNames(stackNames)}. Whichever it was, the warning above ` +
        `names it per stack. The report above describes their readable resources and their ` +
        `outputs only — nothing is known about the rest, so this run cannot certify them clean.`
    );
  }
  if (outputStackNames.length > 0) {
    parts.push(
      `${outputStackNames.length} stack(s) were audited with an EMPTY outputs bag because ` +
        `their state record has no readable 'outputs' map: ${safeNames(outputStackNames)}. ` +
        `The report above describes their resources only — nothing is known about the values ` +
        `their outputs hold, and those values are what the exports index republishes to ` +
        `consumer stacks, so this run cannot certify them clean.`
    );
  }
  if (orphanStackNames.length > 0) {
    parts.push(
      `${orphanStackNames.length} stack(s) were audited with an INCOMPLETE orphan list because ` +
        `their state record has no readable 'orphans' list, or a record inside it that no ` +
        `reader can use: ${safeNames(orphanStackNames)}. Whichever it was, the warning above ` +
        `names it per stack. Nothing is known about the resources those records describe — ` +
        `resources an earlier failed deploy may have left live in AWS — so this run cannot ` +
        `certify them clean.`
    );
  }
  return new ScrubRefusalError(
    `${parts.join(' ')} See the warnings above for the record to inspect.`,
    STATE_RESOURCES_MALFORMED
  );
}
