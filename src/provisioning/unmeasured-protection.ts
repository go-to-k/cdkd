import { markNonRetryable } from '../deployment/retryable-errors/marks.js';
import { CdkdError } from '../utils/error-handler.js';
import { UNMEASURED_PROTECTION_PATHS } from './unreviewed-safety.generated.js';

/**
 * go-to-k/cdkd#8310: these paths have no verified AWS refusal or safe flip.
 * Keep them out of the --remove-protection table. Both a declared setting
 * and one in the last AWS read-back veto a delete, even under that flag.
 * Return only the schema path, never the value (it can be a secret).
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
    // Unknown enums, masked values and lock configurations are still set.
    if (typeof value === 'string') return !/^(false|disabled)$/i.test(value);
    // Bedrock's block has a required status. Its threshold has a separate
    // baseline row and is checked independently, even with the status off.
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

/** No live read, and no inference that the service itself blocks deletion. */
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
