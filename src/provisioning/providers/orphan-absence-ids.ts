import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { errorNamed } from '../resource-absence.js';

export function arnInRegion(
  arn: string,
  service: string,
  expectedRegion: string,
  rest: RegExp
): boolean {
  const match = /^arn:[^:]+:([^:]+):([^:]+):(\d{12}):(.+)$/.exec(arn);
  if (!match || match[1] !== service || !rest.test(match[4]!)) return false;
  const expected = canonicalizeRegion(expectedRegion.trim());
  return expected !== '' && canonicalizeRegion(match[2]!) === expected;
}

export function sqsQueueUrlInRegion(url: string, expectedRegion: string): boolean {
  const match =
    /^https:\/\/(?:sqs\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?|([a-z0-9-]+)\.queue\.amazonaws\.com(?:\.cn)?)\/\d{12}\/[\w-]+(?:\.fifo)?$/.exec(
      url
    );
  const urlRegion = match?.[1] ?? match?.[2];
  const expected = canonicalizeRegion(expectedRegion.trim());
  return !!urlRegion && expected !== '' && canonicalizeRegion(urlRegion) === expected;
}

export function lambdaFunctionInRegion(value: string, expectedRegion: string): boolean {
  if (value.startsWith('arn:')) {
    return arnInRegion(value, 'lambda', expectedRegion, /^function:[A-Za-z0-9_-]+(?::[^:]+)?$/);
  }
  return /^(?:\d{12}:function:)?[A-Za-z0-9_-]+(?::[A-Za-z0-9$_-]+)?$/.test(value);
}

export function isResourceNotFound(error: unknown): boolean {
  return errorNamed(error, 'ResourceNotFoundException');
}
