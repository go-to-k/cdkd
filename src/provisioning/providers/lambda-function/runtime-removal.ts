import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { UpdateContext } from '../../../types/resource.js';

/**
 * CloudFormation refuses removing Runtime with inline ZipFile code but keeps it with S3 code;
 * replays and drift revert cannot edit the bag.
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
