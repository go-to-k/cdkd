import type { FunctionRuntimeConfig } from '@aws-sdk/client-lambda';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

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
