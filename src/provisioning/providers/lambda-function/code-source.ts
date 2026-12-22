import { type Architecture } from '@aws-sdk/client-lambda';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { UpdateContext } from '../../../types/resource.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';

export function normalizeArchitectures(value: unknown): Architecture[] {
  return Array.isArray(value) && value.length > 0
    ? (value as Architecture[])
    : (['x86_64'] as Architecture[]);
}

export interface CodeUpdatePlan {
  needed: boolean;
  architecturesChanged: boolean;
}

export function planCodeUpdate(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): CodeUpdatePlan {
  const architecturesChanged =
    JSON.stringify(normalizeArchitectures(properties['Architectures'])) !==
    JSON.stringify(normalizeArchitectures(previousProperties['Architectures']));
  const newCode = properties['Code'];
  const codeChanged =
    newCode !== undefined &&
    newCode !== null &&
    JSON.stringify(newCode) !== JSON.stringify(previousProperties['Code']);
  return { needed: codeChanged || architecturesChanged, architecturesChanged };
}

export function hasCodeSource(code: unknown): boolean {
  if (code === null || typeof code !== 'object' || Array.isArray(code)) return false;
  const c = code as Record<string, unknown>;
  return Boolean((c['S3Bucket'] && c['S3Key']) || c['ZipFile'] || c['ImageUri']);
}

/**
 * UpdateFunctionCode without a code source is refused, so check before any write; a state replay
 * only warns and skips the code upload.
 */
export function refuseCodeUpdateWithoutSource(
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  warn: (message: string) => void
): boolean {
  const plan = planCodeUpdate(properties, previousProperties);
  if (!plan.needed || hasCodeSource(properties['Code'])) return true;
  const what = plan.architecturesChanged
    ? 'its Architectures (the instruction set changes only with a code upload)'
    : 'its Code (Code.SourceKMSKeyArn changes only with a code upload)';
  const head =
    `Lambda function ${logicalId}: applying ${what} needs UpdateFunctionCode, which Lambda ` +
    `refuses without the code itself, and this update holds no code source ` +
    `(S3Bucket and S3Key, ZipFile or ImageUri)`;
  const restore = plan.architecturesChanged
    ? ''
    : `, or deploy a change to the function's code: that update sends the template's ` +
      `code source with the SourceKMSKeyArn it declares`;
  let next: string;
  if (context?.desiredFromAwsReadback === true) {
    next =
      `: a read never returns a ZIP function's code, and the template's is used only ` +
      `where the function's read Code matches the template's (it does not when no key is ` +
      `live, or when --accept recorded another key than the template declares). Nothing ` +
      `was changed. Run ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} to record ` +
      `what the function holds${restore}.`;
  } else if (context?.replayingState === true) {
    warn(
      `${head}: the record this replay restores names no code source (an imported record ` +
        `holds only what a read returns), so the replay restores the rest of the function ` +
        `and leaves its code, key and architecture as AWS holds them. The next drift check ` +
        `compares against a re-read and does not show them; deploy a change to the ` +
        `function's code to send the template's code source with its SourceKMSKeyArn.`
    );
    return false;
  } else {
    next = `. Nothing was changed; declare the function's code source in Code.`;
  }
  throw markNonRetryable(
    new ProvisioningError(`${head}${next}`, resourceType, logicalId, physicalId)
  );
}
