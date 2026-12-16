import { type Architecture } from '@aws-sdk/client-lambda';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { UpdateContext } from '../../../types/resource.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';

/**
 * An absent `Architectures` means the Lambda default, so an explicit `x86_64`
 * and an absent one are the same value on both comparison sides.
 */
export function normalizeArchitectures(value: unknown): Architecture[] {
  return Array.isArray(value) && value.length > 0
    ? (value as Architecture[])
    : (['x86_64'] as Architecture[]);
}

/** What `update()` sends through `UpdateFunctionCode`, if anything. */
export interface CodeUpdatePlan {
  /** The desired `Code` changed, or the architecture did (it rides on the same call). */
  needed: boolean;
  architecturesChanged: boolean;
}

/**
 * Whether `update()` sends `UpdateFunctionCode`: the desired `Code` differs
 * from the previous one, or `Architectures` changed (the Lambda API ties the
 * instruction set to a code deployment). The one decision both the pre-write
 * check ({@link refuseCodeUpdateWithoutSource}) and the call site read.
 */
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

/**
 * Whether `code` names the code itself, as `buildCode` forwards it: an S3
 * object (`S3Bucket` and `S3Key`), an inline `ZipFile`, or an `ImageUri`.
 */
export function hasCodeSource(code: unknown): boolean {
  if (code === null || typeof code !== 'object' || Array.isArray(code)) return false;
  const c = code as Record<string, unknown>;
  return Boolean((c['S3Bucket'] && c['S3Key']) || c['ZipFile'] || c['ImageUri']);
}

/**
 * go-to-k/cdkd#8454: `UpdateFunctionCode` without the code itself is refused
 * ("Please provide a source for function code", measured us-east-1), and so is
 * the update after any change it made before that call. A complete template
 * `Code` names its source. `drift --revert` builds its update from the
 * function's read, which returns no ZIP source: a revert of
 * `Code.SourceKMSKeyArn` (the key changes only with a code upload) or of
 * `Architectures` sends the template's S3 object or inline code where the
 * write-only fill can use it (`write-only-gaps.ts`: the read's `Code` matches
 * the template's, or a template baseline restores `Code` whole), and otherwise
 * has none to send: on an observed baseline, the live function holds no key,
 * or `--accept` recorded another one than the template declares.
 *
 * Refused here, before any write, naming the cause and the next step. A state
 * replay (`replayingState`) restores a record it cannot edit (an imported
 * record holds the read's `Code`, the key without a source): it warns, naming
 * what stays unrestored and how to restore it, and returns `false`, so the
 * caller sends the rest of the update (the configuration) without the code
 * upload. Returns whether the code update may be sent.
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
