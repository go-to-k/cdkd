import {
  AddTagsToResourceCommand,
  ListTagsForResourceCommand,
  RemoveTagsFromResourceCommand,
  type DocDBClient,
} from '@aws-sdk/client-docdb';
import type { Logger } from '../../types/config.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type { ProvisioningError } from '../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { normalizeAwsTagsToCfn } from '../import-helpers.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { planTagDiff, tagPlanWarning } from '../tag-list.js';

/**
 * Thrown messages are persisted and can name role ARNs: withhold AWS text. `build` runs twice and
 * must thread `error` as `cause`.
 */
export function wrapDocDBFailure(
  logger: Logger,
  mask: ((text: string) => string) | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const m = maskerOrIdentity(mask);
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(m, error, build);
  logger.debug(m(build(m(failure.detail)).message));
  const wrapped = build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

export function docdbStringList(value: unknown): string[] | undefined {
  if (value == null) return [];
  if (!Array.isArray(value)) return undefined;
  return value.every((item) => typeof item === 'string') ? (value as string[]) : undefined;
}

export function docdbLogExportChange(
  desired: readonly string[],
  previous: readonly string[]
): { EnableLogTypes?: string[]; DisableLogTypes?: string[] } | undefined {
  const enable = [...new Set(desired)].filter((type) => !previous.includes(type));
  const disable = [...new Set(previous)].filter((type) => !desired.includes(type));
  if (enable.length === 0 && disable.length === 0) return undefined;
  return {
    ...(enable.length > 0 && { EnableLogTypes: enable }),
    ...(disable.length > 0 && { DisableLogTypes: disable }),
  };
}

function cfnCapacity(value: unknown): number | undefined {
  const usable = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
  const capacity = usable ? Number(value) : Number.NaN;
  return Number.isFinite(capacity) ? capacity : undefined;
}

/** CFn numbers may be strings; don't use bare `Number`, which reads `''` as 0 and `true` as 1. */
export function docdbServerlessScaling(
  value: unknown
): { MinCapacity: number; MaxCapacity: number } | null | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const { MinCapacity, MaxCapacity } = value as Record<string, unknown>;
  const min = cfnCapacity(MinCapacity);
  const max = cfnCapacity(MaxCapacity);
  if (min === undefined || max === undefined) return null;
  return { MinCapacity: min, MaxCapacity: max };
}

export function holdsDocDBPendingValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'object') return Object.values(value).some(holdsDocDBPendingValue);
  return true;
}

export function isDocDBNotFoundError(error: unknown, faultName: string): boolean {
  if (!(error instanceof Error)) return false;
  const name = (error as { name?: string }).name ?? '';
  const message = error.message.toLowerCase();
  return name === faultName || message.includes('not found') || message.includes('does not exist');
}

export async function applyDocDBTagDiff(
  client: DocDBClient,
  logger: Logger,
  arn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    logger.warn(tagWarning);
  }
  const tagsToAdd = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
  const tagsToRemove = plan.remove;

  if (tagsToRemove.length > 0) {
    await client.send(
      new RemoveTagsFromResourceCommand({ ResourceName: arn, TagKeys: tagsToRemove })
    );
    logger.debug(safeMsg`Removed ${tagsToRemove.length} tag(s) from DocDB resource ${arn}`);
  }
  if (tagsToAdd.length > 0) {
    await client.send(new AddTagsToResourceCommand({ ResourceName: arn, Tags: tagsToAdd }));
    logger.debug(safeMsg`Added/updated ${tagsToAdd.length} tag(s) on DocDB resource ${arn}`);
  }
}

const DOCDB_TAGGED_RESOURCE_NOT_FOUND_FAULTS: ReadonlySet<string> = new Set([
  'DBInstanceNotFoundFault',
  'DBClusterNotFoundFault',
  'DBSubnetGroupNotFoundFault',
]);

/**
 * Only the not-found fault omits `Tags`; other failures must throw, or drift silently never
 * compares them.
 */
export async function attachDocDBTags(
  client: DocDBClient,
  logger: Logger,
  result: Record<string, unknown>,
  arn: string
): Promise<void> {
  try {
    const tagsResp = await client.send(new ListTagsForResourceCommand({ ResourceName: arn }));
    result['Tags'] = normalizeAwsTagsToCfn(tagsResp.TagList);
  } catch (err) {
    const name = (err as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || !DOCDB_TAGGED_RESOURCE_NOT_FOUND_FAULTS.has(name)) throw err;
    logger.debug(
      safeMsg`DocDB ListTagsForResource(${arn}) failed: ${describeAwsFailure(err).detail}`
    );
  }
}
