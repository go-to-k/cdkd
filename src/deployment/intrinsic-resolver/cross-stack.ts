import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { pinScopedSecretVerdict } from '../secret-redaction/mask-only.js';

export { reresolveCrossStackValue } from './cross-stack/reresolve.js';
export { resolveImportValue, recordImport } from './cross-stack/import-value.js';
export { readProducerStateOnce } from './cross-stack/producer-state.js';

/**
 * A producer-region guest writes nothing: the redaction path reads the bare set, which carries no
 * region.
 */
export function pinSecretVerdict(
  resolver: IntrinsicFunctionResolver,
  expression: string,
  secret: boolean,
  scope: string
): void {
  if (resolver.producerRegionGuest) return;
  pinScopedSecretVerdict(scope, expression, secret);
}
