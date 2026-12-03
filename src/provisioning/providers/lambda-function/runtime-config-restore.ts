import type { FunctionRuntimeConfig } from '@aws-sdk/client-lambda';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * go-to-k/cdkd#7538: the `RuntimeConfig` a rollback revert puts back when the
 * restored record keeps `Runtime: custom` without declaring one: what AWS held
 * after that record's own deploy, from its `observedProperties`
 * (`readCurrentState` emits both members). `undefined` when no usable reading
 * exists (absent, malformed, or redacted).
 */
export function runtimeConfigToRestore(
  observed: Readonly<Record<string, unknown>> | undefined
): FunctionRuntimeConfig | undefined {
  const value = observed?.['RuntimeConfig'];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { RuntimeArn, RuntimeAlias } = value as Record<string, unknown>;
  if (
    typeof RuntimeArn !== 'string' ||
    typeof RuntimeAlias !== 'string' ||
    isRedactedRecordedValue(RuntimeArn) ||
    isRedactedRecordedValue(RuntimeAlias)
  ) {
    return undefined;
  }
  return { RuntimeArn, RuntimeAlias };
}
