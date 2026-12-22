import { ProvisioningError } from '../../../utils/error-handler.js';

export const LOG_GROUP_TYPE = 'AWS::Logs::LogGroup';

export function isLogGroupName(id: string): boolean {
  return /^[A-Za-z0-9._/#-]{1,512}$/.test(id);
}

/**
 * CloudFormation removes retention on absent or blank but rejects false, 0 and null. Numeric 0 is
 * absent only in cdkd's own AWS readback.
 */
export function isAbsentRetention(raw: unknown, desiredFromAwsReadback: boolean): boolean {
  if (raw === undefined) return true;
  if (typeof raw === 'string' && raw.trim() === '') return true;
  return desiredFromAwsReadback && raw === 0;
}

/**
 * Never put the value in the message: it may be a resolved secret in plaintext.
 *    cfn-verdict: logs-retention-in-days-shape (dated in scripts/cfn-verdicts.ts, #8006)
 * cfn-verdict: logs-retention-in-days-shape (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function assertUsableRetention(
  raw: unknown,
  coerced: number | undefined,
  logicalId: string,
  resourceType: string
): void {
  const detail = (() => {
    if (typeof raw === 'number' && !Number.isFinite(raw)) {
      return 'the template declares a non-finite number';
    }
    // cfn-verdict: logs-retention-in-days-shape (dated in scripts/cfn-verdicts.ts, #8006)
    if (raw === null) {
      return (
        "the template declares null, which CloudFormation rejects ('null' values are not " +
        'allowed in templates); to declare no retention, omit the property'
      );
    }
    if (coerced === undefined) {
      if (typeof raw === 'string') {
        return (
          'the template declares a string that is not a CloudFormation Integer (hex, ' +
          'exponent and decimal-point spellings are rejected, as they are by CloudFormation)'
        );
      }
      return `the template's value is of type ${Array.isArray(raw) ? 'array' : typeof raw}`;
    }
    if (coerced === 0) {
      return (
        'the template declares zero, which CloudWatch Logs rejects; to declare no retention, ' +
        'omit the property or declare an empty string'
      );
    }
    if (coerced < 0) return 'the template declares a negative number';
    return undefined;
  })();
  if (detail === undefined) return;
  throw new ProvisioningError(
    `${logicalId} (${resourceType}): RetentionInDays must be a positive CloudFormation Integer ` +
      `(optional sign then decimal digits, as a number or a string — 30 or '30'); ${detail}`,
    resourceType,
    logicalId
  );
}

export interface LogGroupIdentityRead {
  arn: string;
  creationTime: number | undefined;
  deletionProtectionEnabled: boolean;
}

export function logGroupIdentityToken(group: LogGroupIdentityRead): string | undefined {
  return group.creationTime === undefined ? undefined : `${group.arn}@${group.creationTime}`;
}

export function listedCreationTime(created: unknown): number | undefined {
  return typeof created === 'number' && Number.isSafeInteger(created) && created > 0
    ? created
    : undefined;
}
