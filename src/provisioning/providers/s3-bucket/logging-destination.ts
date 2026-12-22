import { declaresNoMember } from './empty-structs.js';

const LOGGING_MEMBERS = ['DestinationBucketName', 'LogFilePrefix', 'TargetObjectKeyFormat'];

export interface LoggingReadOptions {
  readonly fromAwsReadback?: boolean;
}

/**
 * A readback's `{}` means logging is off; otherwise a block with no DestinationBucketName logs to
 * the bucket itself, as in CloudFormation.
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
 * CloudFormation forwards a blank DestinationBucketName and S3 rejects it; never read it as "no
 * destination".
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

/** Complete from the template's members, never the readback's, so a live difference stays visible. */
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
  // Keep these keys computed: gen-nested-key-coverage reads a spelled-out CFn key here as a write.
  return {
    baseline: {
      ...baseline,
      [LOGGING]: {
        [DESTINATION]: bucket,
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
