import type { ResourceDeleteResult } from '../types/resource.js';
import { plainIdentOr } from '../utils/display-safe.js';
import { ProvisioningError } from '../utils/error-handler.js';
import { plainOrDescribed } from '../utils/pasteable-command.js';
import { maskerOrIdentity, type MaskerFn } from './masked-retry-logger.js';
import type { DeleteContext } from './region-check.js';
import {
  recordNamesAnother,
  SKIPPED_OTHER_COPY_REMEDY,
  stateOrphanRecordRemedy,
} from './state-orphan-remedy.js';

export const COMPOSITE_ID_SEPARATOR = '|';

export interface CompositeIdSegment {
  readonly name: string;
  /**
   * unknown: an unvalidated template array like ['a|b'] stringifies to an ambiguous id, so test
   * String(value).
   */
  readonly value: unknown;
}

export interface CompositeIdOptions {
  /**
   * Pass onRefusal when replaying state or re-creating after a delete: throwing there would strand
   * the resource.
   */
  readonly onRefusal?: (message: string) => void;

  /** Segment values are resolved and may be secrets; this message is persisted. */
  readonly maskSecrets?: MaskerFn | undefined;
}

/**
 * Query side follows Route 53's stored spelling (lowercase, escapes encoded) since it orders by
 * it; never decode.
 */
export function canonicalizeRoute53QueryName(name: string): string {
  const lowered = name.toLowerCase().replaceAll('*', '\\052').replaceAll('|', '\\174');
  return lowered.endsWith('.') ? lowered : `${lowered}.`;
}

export function segmentAfterAnchor(physicalId: string, anchor: unknown): string | undefined {
  if (typeof anchor !== 'string' || anchor === '') return undefined;
  const prefix = `${anchor}${COMPOSITE_ID_SEPARATOR}`;
  if (!physicalId.startsWith(prefix)) return undefined;
  const rest = physicalId.slice(prefix.length);
  return rest === '' ? undefined : rest;
}

const QUOTABLE_VALUE = /^(?:[A-Za-z0-9:_@./+=,~|*-]+| *)$/;

/** Template/state text is quoted only if inert inside either quote when pasted into a shell. */
function quotedOr(value: string, quote: "'" | '"', description: string): string {
  return QUOTABLE_VALUE.test(value) ? `${quote}${value}${quote}` : description;
}

export function logicalIdShown(logicalId: string): string {
  return plainOrDescribed(logicalId, 'logical id');
}

const RESOURCE_TYPE_SHAPE = /^[A-Za-z0-9]+(?:::[A-Za-z0-9_@-]+)+$/;

export function resourceTypeShown(resourceType: string): string {
  return RESOURCE_TYPE_SHAPE.test(resourceType) && plainIdentOr(resourceType, '') === resourceType
    ? resourceType
    : 'a resource type that is not a plain identifier';
}

function idShape(segments: readonly CompositeIdSegment[]): string {
  return segments.map((segment) => `<${segment.name}>`).join(COMPOSITE_ID_SEPARATOR);
}

export function compositeIdSeparatorRefusal(
  resourceType: string,
  logicalId: string,
  segments: readonly CompositeIdSegment[],
  maskSecrets?: MaskerFn
): string | undefined {
  const offending = segments.filter((segment) =>
    String(segment.value).includes(COMPOSITE_ID_SEPARATOR)
  );
  if (offending.length === 0) return undefined;

  // Mask the raw value: whole-message masking misses secrets shorter than the substring minimum.
  const mask = maskerOrIdentity(maskSecrets);
  const named = offending
    .map(
      (segment) =>
        `${segment.name} ${quotedOr(mask(String(segment.value)), "'", '(its value is not shown: it is not a plain identifier)')}`
    )
    .join(' and ');

  const typeShown = resourceTypeShown(resourceType);
  return (
    `${typeShown} ${logicalIdShown(logicalId)}: ${named} contains '${COMPOSITE_ID_SEPARATOR}', which cdkd uses ` +
    `as the separator in this type's physical id (${idShape(segments)}). Recording it would ` +
    `produce an id that decodes back to a DIFFERENT resource, so a later cdkd destroy / drift / ` +
    `update would target the wrong one — or silently skip it while the real resource stays ` +
    `alive. cdkd cannot record a value containing '${COMPOSITE_ID_SEPARATOR}' in this position. ` +
    `Change the named value so it does not contain ` +
    `'${COMPOSITE_ID_SEPARATOR}', or manage the resource outside cdkd.`
  );
}

export function packCompositeId(
  resourceType: string,
  logicalId: string,
  segments: readonly CompositeIdSegment[],
  options?: CompositeIdOptions
): string {
  const refusal = compositeIdSeparatorRefusal(
    resourceType,
    logicalId,
    segments,
    options?.maskSecrets
  );
  if (refusal !== undefined) {
    if (options?.onRefusal) {
      options.onRefusal(
        `${refusal} Continuing with the ambiguous id because the value comes from a cdkd state ` +
          `record, which no template edit can repair; the same value is REFUSED on a ` +
          `template-path create.`
      );
    } else {
      throw new ProvisioningError(refusal, resourceType, logicalId);
    }
  }

  return segments.map((segment) => String(segment.value)).join(COMPOSITE_ID_SEPARATOR);
}

export interface CompositeIdFormat {
  readonly label: string;
  /** Segment names must match the type's packCompositeId names. */
  readonly segments: readonly string[];
  readonly alsoAccepts?: string;
}

function formatShape(segments: readonly string[]): string {
  return segments.map((segment) => `<${segment}>`).join(COMPOSITE_ID_SEPARATOR);
}

/**
 * A DELETE caller that skips must also return `{ outcome: 'skipped', reason:
 * COMPOSITE_ID_SKIP_REASON }`, or the skip is reported as a successful delete.
 */
export function compositeIdFormatMessage(
  format: CompositeIdFormat,
  logicalId: string,
  physicalId: string,
  /** A skipped delete must pass its context, which decides what the text may advise. */
  options?: { readonly skipping: true; readonly context: DeleteContext | undefined }
): string {
  const accepted = format.alsoAccepts
    ? `"${formatShape(format.segments)}" or ${format.alsoAccepts}`
    : `"${formatShape(format.segments)}"`;

  const head =
    `Invalid physicalId format for ${format.label} ${logicalIdShown(logicalId)}: ` +
    `expected ${accepted}, got ${quotedOr(physicalId, '"', 'an id that is not a plain identifier')}`;

  if (!options?.skipping) return head;
  if (recordNamesAnother(options.context)) {
    return (
      `${head}. Skipping the delete — no AWS call is issued, so the resource is LEFT IN PLACE. ` +
      SKIPPED_OTHER_COPY_REMEDY
    );
  }

  return (
    `${head}. Skipping the delete — no AWS call is issued, so the resource is LEFT ` +
    `IN PLACE. The state record is KEPT and the run reports the skip: on ` +
    `'cdkd destroy' / 'cdkd state destroy' (which exits non-zero) and, since issue ` +
    `1762, on the plain DELETE of a resource removed from the template during ` +
    `cdkd deploy (which re-attempts it on the next deploy). So repair the id in ` +
    `state.json and re-run, or delete the resource by hand and drop the record ` +
    `with ${stateOrphanRecordRemedy(options.context, logicalId)}. NOTE a deploy-side ` +
    `REPLACEMENT or rollback delete ` +
    `instead FAILS the resource ` +
    `(https://github.com/go-to-k/cdkd/issues/1762) — the old resource is left ` +
    `untracked there, so delete it by hand.`
  );
}

export const COMPOSITE_ID_SKIP_REASON = 'malformed physicalId in state — no delete issued';

export function compositeIdSkipResult(): ResourceDeleteResult {
  return { outcome: 'skipped', reason: COMPOSITE_ID_SKIP_REASON };
}
