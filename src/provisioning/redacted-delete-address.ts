import { dynamicReferenceTokens } from '../deployment/secret-redaction.js';
import { holdsMaskLeaf } from '../deployment/secret-redaction/recorded-secrecy.js';
import type { ResourceDeleteResult } from '../types/resource.js';
import { safeMsg } from '../utils/display-safe.js';
import type { DeleteContext } from './region-check.js';
import {
  recordNamesAnother,
  SKIPPED_OTHER_COPY_REMEDY,
  stateOrphanRecordRemedy,
} from './state-orphan-remedy.js';

/**
 * State holds `***` or `{{resolve:...}}` for secrets; sent to AWS, a not-found can drop the record
 * of a live resource.
 */
export function isRedactedRecordedValue(value: unknown): boolean {
  if (holdsMaskLeaf(value)) return true;
  let text: string | undefined;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    return false;
  }
  return text !== undefined && dynamicReferenceTokens(text).length > 0;
}

/** No interpolation: "already deleted" is classified by substring of the error message. */
export const REDACTED_DELETE_ADDRESS_SKIP_REASON =
  'redacted address property in state — no delete issued';

export function redactedDeleteAddressFields(fields: Record<string, unknown>): string[] {
  return Object.keys(fields).filter((key) => isRedactedRecordedValue(fields[key]));
}

function keptRecordRemedy(context: DeleteContext | undefined, logicalId: string): string {
  return (
    `Re-deploying records the same redaction again. The ` +
    `state record is KEPT and the run reports the skip: on 'cdkd destroy' / 'cdkd state ` +
    `destroy' (which exits non-zero) and, since issue 1762, on the plain DELETE of a ` +
    `resource removed from the template during cdkd deploy. Remove the resource by hand, ` +
    `then drop the record with ${stateOrphanRecordRemedy(context, logicalId)}. ` +
    `NOTE a deploy-side REPLACEMENT or ` +
    `rollback delete instead FAILS the resource ` +
    `(https://github.com/go-to-k/cdkd/issues/1762) — the old resource is left untracked ` +
    `there, so remove it by hand.`
  );
}

/** Name the fields, never their values: a reference names a secret. */
export function redactedDeleteAddressSkip(
  logger: { warn: (message: string) => void },
  logicalId: string,
  what: string,
  redactedFields: readonly string[],
  context: DeleteContext | undefined
): ResourceDeleteResult | undefined {
  if (redactedFields.length === 0) return undefined;
  logger.warn(
    safeMsg`${what} ${logicalId} is recorded in state with ${redactedFields.join(', ')} ` +
      `redacted (the '***' mask of a NoEcho value it read, or a secret '{{resolve:...}}' ` +
      `reference), which names nothing in AWS; skipping deletion — no AWS call is issued, so ` +
      `the resource is LEFT IN PLACE unless a parent resource this run also deletes removes ` +
      `it (then only the record is stale). ` +
      safeMsg`${recordNamesAnother(context) ? SKIPPED_OTHER_COPY_REMEDY : keptRecordRemedy(context, logicalId)}`
  );
  return { outcome: 'skipped', reason: REDACTED_DELETE_ADDRESS_SKIP_REASON };
}
