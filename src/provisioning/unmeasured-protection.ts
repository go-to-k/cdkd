import { markNonRetryable } from '../deployment/retryable-errors/marks.js';
import { CdkdError } from '../utils/error-handler.js';
import { UNMEASURED_PROTECTION_PATHS } from './unreviewed-safety.generated.js';

/**
 * A declared or last-read setting vetoes delete even under --remove-protection. Return only the
 * schema path: values can be secret.
 */
export function unmeasuredProtectionPath(
  resourceType: string,
  ...bags: readonly unknown[]
): string | undefined {
  const paths = UNMEASURED_PROTECTION_PATHS.get(resourceType);
  return paths?.find((path) => {
    const keys = path.split('.');
    return bags.some((bag) => activeAt(bag, keys, 0));
  });
}

function activeAt(value: unknown, keys: readonly string[], index: number): boolean {
  if (value == null) return false;
  const key = keys[index];
  if (key === undefined) {
    if (typeof value === 'string') return !/^(false|disabled)$/i.test(value);
    // Bedrock's threshold is checked independently, even when the block's status is off.
    if (
      keys.at(-1) === 'DeletionProtectionConfiguration' &&
      typeof value === 'object' &&
      Object.hasOwn(value, 'DeletionProtectionStatus') &&
      (value as Record<string, unknown>)['DeletionProtectionStatus'] === 'DISABLED'
    ) {
      return false;
    }
    return value !== false;
  }
  // Spec paths elide list indices.
  if (Array.isArray(value)) return value.some((entry) => activeAt(entry, keys, index));
  return (
    typeof value === 'object' &&
    Object.hasOwn(value, key) &&
    activeAt((value as Record<string, unknown>)[key], keys, index + 1)
  );
}

export function unmeasuredProtectionRefusal(
  resourceType: string,
  ...bags: readonly unknown[]
): string | undefined {
  const path = unmeasuredProtectionPath(resourceType, ...bags);
  if (path === undefined) return undefined;
  return (
    `cdkd refused to delete ${resourceType} because ${path} is set and may protect it. ` +
    'cdkd cannot safely clear this setting with --remove-protection. ' +
    'Review the setting and deploy an update that clears it before retrying. ' +
    'If it cannot be updated, keep the resource and manage it in AWS.'
  );
}

export function assertNoUnmeasuredProtection(
  resourceType: string,
  ...bags: readonly unknown[]
): void {
  const refusal = unmeasuredProtectionRefusal(resourceType, ...bags);
  if (refusal) throw markNonRetryable(new CdkdError(refusal, 'UNMEASURED_PROTECTION'));
}
