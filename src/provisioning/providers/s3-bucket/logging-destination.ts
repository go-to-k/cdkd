/**
 * What a `LoggingConfiguration` without `DestinationBucketName` means
 * (go-to-k/cdkd#7873): CloudFormation logs to the bucket itself.
 */
import { declaresNoMember } from './empty-structs.js';

/** Every member the schema gives `LoggingConfiguration`. */
const LOGGING_MEMBERS = ['DestinationBucketName', 'LogFilePrefix', 'TargetObjectKeyFormat'];

/** How `parseLoggingConfiguration` reads its block. */
export interface LoggingReadOptions {
  /**
   * The block comes from an AWS readback (`cdkd drift --revert`'s
   * `desiredFromAwsReadback`), where `readLogging` spells "logging off" as
   * `{}`. A template never means that by `{}` (go-to-k/cdkd#7873).
   */
  readonly fromAwsReadback?: boolean;
}

/**
 * Whether a present `LoggingConfiguration` without `DestinationBucketName`
 * logs to the bucket itself, as CloudFormation does (go-to-k/cdkd#7873,
 * measured: `{}`, `{LogFilePrefix}` and `{TargetObjectKeyFormat}` alone each
 * log to the bucket itself on create and on update; only removing the block
 * turns logging off).
 *
 * A readback's `{}` (no member at all) is the one exception: `readLogging`
 * returns it for a bucket with logging off, and a bucket with logging on
 * always reads back a `DestinationBucketName`. So a readback-derived block
 * holding a prefix or a key format without a destination did not come from a
 * readback (a record with no observed baseline reverts to its template), and
 * logs to the bucket itself too.
 */
export function loggingLogsToItself(loggingConfig: unknown, options?: LoggingReadOptions): boolean {
  if (typeof loggingConfig !== 'object' || loggingConfig === null || Array.isArray(loggingConfig))
    return false;
  const block = loggingConfig as Record<string, unknown>;
  if (block['DestinationBucketName'] != null) return false;
  if (options?.fromAwsReadback === true && declaresNoMember(block, LOGGING_MEMBERS)) return false;
  return true;
}

/**
 * The refusal of `LoggingConfiguration.DestinationBucketName: ''`, or
 * `undefined` (go-to-k/cdkd#7873). CloudFormation forwards the blank name and
 * S3 answers "The specified bucket is not valid" (measured
 * 2026-12-08); cdkd used to read
 * it as "no destination" and turn logging off.
 *
 * cfn-verdict: s3-logging-blank-destination (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function blankLoggingDestinationRefusal(loggingConfig: unknown): string | undefined {
  if (typeof loggingConfig !== 'object' || loggingConfig === null) return undefined;
  if ((loggingConfig as Record<string, unknown>)['DestinationBucketName'] !== '') return undefined;
  return (
    'AWS::S3::Bucket LoggingConfiguration.DestinationBucketName is an empty string, which ' +
    'CloudFormation refuses (S3 answers "The specified bucket is not valid"). Omit ' +
    'DestinationBucketName to log to the bucket itself, or remove LoggingConfiguration to turn ' +
    'access logging off'
  );
}

/**
 * `AWS::S3::Bucket`'s `canonicalizeDriftPair` (go-to-k/cdkd#7873): a
 * declared `LoggingConfiguration` with no `DestinationBucketName` logs to the
 * bucket itself, so a baseline holding it without a destination is completed
 * to what the bucket reads back once that holds.
 *
 * Two baselines lack the destination:
 *
 * - a record with no observed baseline compares against its template, which
 *   omits the destination while AWS reads back the bucket's own name;
 * - an observed baseline captured by a binary that turned such a block into
 *   "logging off", which `readLogging` spells `{}`. The bucket still has
 *   logging off, and the completion surfaces that as drift that
 *   `cdkd drift --revert` repairs (its desired bag goes through this too).
 *
 * A current baseline holds the destination the readback gave it, so nothing
 * applies. Completion takes the template's members, never the readback's, so
 * a live difference stays visible. Non-mutating; both inputs come back by
 * identity when nothing applies.
 */
export function completeOwnBucketLogging(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  const declared = properties?.['LoggingConfiguration'];
  const recorded = baseline['LoggingConfiguration'];
  const bucket = aws['BucketName'] ?? baseline['BucketName'];
  if (
    !loggingLogsToItself(declared) ||
    !isPlainObject(recorded) ||
    recorded['DestinationBucketName'] != null ||
    typeof bucket !== 'string' ||
    bucket === ''
  ) {
    return { baseline, aws };
  }
  const block = declared as Record<string, unknown>;
  const prefix = block[PREFIX];
  const keyFormat = block[KEY_FORMAT];
  // COMPUTED keys: this is a comparison-side fold, not a request, and
  // `gen-nested-key-coverage` reads a spelled-out CFn key under `s3-bucket/`
  // as a write (`.claude/rules/provider-diff-record-folds.md`).
  return {
    baseline: {
      ...baseline,
      [LOGGING]: {
        [DESTINATION]: bucket,
        // The readback's spelling of an omitted prefix (measured: `""`).
        [PREFIX]: typeof prefix === 'string' ? prefix : '',
        ...(isPlainObject(keyFormat) && { [KEY_FORMAT]: keyFormat }),
      },
    },
    aws,
  };
}

const LOGGING = 'LoggingConfiguration';
const [DESTINATION, PREFIX, KEY_FORMAT] = LOGGING_MEMBERS as [string, string, string];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
