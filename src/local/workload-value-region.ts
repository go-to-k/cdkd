import { firstUsableRegion } from 'cdk-local/internal';
import { canonicalizeRegion } from '../utils/aws-partition.js';

/**
 * An ARN's region outranks every configured one: Secrets Manager and SSM answer not-found for
 * another region's ARN.
 */
export function regionForWorkloadValue(
  value: string,
  fallback: string | undefined
): string | undefined {
  const region = firstUsableRegion(arnRegion(value), fallback);
  return region === undefined ? undefined : canonicalizeRegion(region);
}

export function arnRegion(value: string): string | undefined {
  if (!value.startsWith('arn:')) return undefined;
  const parts = value.split(':');
  if (parts.length < 6) return undefined;
  return parts[3] || undefined;
}
