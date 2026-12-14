import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { UpdateContext } from '../../../types/resource.js';

/**
 * go-to-k/cdkd#7538: removing `Runtime` from a function whose `Code` is an
 * inline `ZipFile` fails on CloudFormation before any change ("Using the
 * ZipFile attribute requires a runtime to be specified", real CloudFormation
 * A/B, us-east-1, 2026-12-03; the function kept its runtime). `UpdateFunctionConfiguration`
 * treats the omitted member as "no change", so cdkd would keep the live
 * runtime and report success. The template path refuses it before any call.
 *
 * With S3 code CloudFormation keeps the runtime (same A/B: `UPDATE_COMPLETE`,
 * runtime unchanged), as the omitted member does here, so that shape passes.
 * A state replay (`replayingState`) or `drift --revert`
 * (`desiredFromAwsReadback`) cannot edit its bag and keeps the live runtime.
 */
export function refuseInlineCodeRuntimeRemoval(
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): void {
  if (properties['Runtime'] != null || previousProperties['Runtime'] == null) return;
  if (context?.replayingState === true || context?.desiredFromAwsReadback === true) return;
  const code = properties['Code'];
  const inline =
    code !== null &&
    typeof code === 'object' &&
    !Array.isArray(code) &&
    (code as Record<string, unknown>)['ZipFile'] != null;
  if (!inline) return;
  // cfn-verdict: lambda-inline-code-runtime-removal (dated in scripts/cfn-verdicts.ts, #8006)
  throw markNonRetryable(
    new ProvisioningError(
      `Lambda function ${logicalId}: the template removes Runtime while Code is an inline ` +
        'ZipFile, which CloudFormation refuses (Using the ZipFile attribute requires a runtime ' +
        'to be specified). Nothing was changed; keep Runtime.',
      resourceType,
      logicalId,
      physicalId
    )
  );
}
