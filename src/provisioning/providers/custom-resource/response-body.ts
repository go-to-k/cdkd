import { displaySafe } from '../../../utils/display-safe.js';
import { hasAddressablePhysicalId } from '../../../state/malformed-resources-bag.js';
import type { AwsAccountInfo } from '../../../deployment/intrinsic-function-resolver.js';
import type { CfnCustomResourceResponse } from './lambda-payload.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { CR_LOG_TAIL_BOILERPLATE } from './retry-policy.js';

/**
 * LEGACY StackId that existing records were created under. Partition, region and account must come
 * from the same source.
 */
export function syntheticStackId(logicalId: string, accountInfo: AwsAccountInfo): string {
  return `arn:${accountInfo.partition}:cloudformation:${accountInfo.region}:${accountInfo.accountId}:stack/cdkd-${logicalId}/cdkd`;
}

/**
 * Test for handler output, not tail length: Lambda's boilerplate lines alone are several hundred
 * characters.
 */
export function hasHandlerLogOutput(logTail: string): boolean {
  return logTail
    .split('\n')
    .some((line) => line.trim().length > 0 && !CR_LOG_TAIL_BOILERPLATE.test(line.trimStart()));
}

export type CfnResponseBodyParse =
  | { kind: 'envelope'; response: CfnCustomResourceResponse }
  | { kind: 'non-object' }
  | { kind: 'unparseable' };

/**
 * The body is untrusted handler input: any malformed shape must mean "keep polling", never a
 * throw.
 */
export function parseCfnResponseBody(body: string): CfnResponseBodyParse {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { kind: 'unparseable' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { kind: 'non-object' };
  }
  return { kind: 'envelope', response: value as CfnCustomResourceResponse };
}

/**
 * Handler-controlled text: parsing undoes JSON escaping, so sanitize (terminal injection) and cap
 * it.
 */
export function capForLog(value: string): string {
  const safe = displaySafe(value);
  const capped =
    safe.length > DESCRIBE_MAX_FIELD_CHARS
      ? `${safe.slice(0, DESCRIBE_MAX_FIELD_CHARS)}...(${safe.length} chars)`
      : safe;
  // Quote too: printable `]`, `=` or `,` in a handler value can forge other fields of the log
  // line.
  return JSON.stringify(capped);
}

export const DESCRIBE_MAX_FIELD_CHARS = 200;

export const DESCRIBE_MAX_LINE_CHARS = 1000;

export const DESCRIBE_MAX_DATA_KEYS = 20;

/** Never log `Data` values, `Reason` or raw body bytes: they can hold secrets. */
export function describeCfnResponseBody(
  body: string,
  parsed: CfnResponseBodyParse,
  mask: MaskerFn | undefined
): string {
  if (parsed.kind !== 'envelope') {
    const shape = parsed.kind === 'unparseable' ? 'unparseable body' : 'JSON body is not an object';
    return `${shape} (${body.length} chars)`;
  }

  // Mask before quoting and capping: an escaped or cut value no longer matches a needle.
  const show = (text: string): string => capForLog(maskerOrIdentity(mask)(text));
  const envelope = parsed.response as unknown as Record<string, unknown>;
  const status = typeof envelope['Status'] === 'string' ? envelope['Status'] : '<absent>';
  const physicalId =
    typeof envelope['PhysicalResourceId'] === 'string'
      ? envelope['PhysicalResourceId']
      : '<absent>';

  const data = envelope['Data'];
  let dataPart: string;
  if (data === undefined) {
    dataPart = 'Data absent';
  } else if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
    const keys = Object.keys(data);
    const shown = keys.slice(0, DESCRIBE_MAX_DATA_KEYS).map((k) => show(k));
    const omitted = keys.length - shown.length;
    dataPart = `Data keys [${shown.join(', ')}${omitted > 0 ? `, +${omitted} more` : ''}]`;
  } else {
    dataPart = 'Data not an object';
  }

  const line = `Status=${show(status)} PhysicalResourceId=${show(physicalId)} ${dataPart}`;
  return line.length > DESCRIBE_MAX_LINE_CHARS
    ? `${line.slice(0, DESCRIBE_MAX_LINE_CHARS)}...(${line.length} chars total)`
    : line;
}

export function respondedPhysicalId(response: {
  PhysicalResourceId?: unknown;
}): string | undefined {
  return hasAddressablePhysicalId({ physicalId: response.PhysicalResourceId })
    ? (response.PhysicalResourceId as string)
    : undefined;
}
