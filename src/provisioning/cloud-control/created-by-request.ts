import type { RequestRun } from '../../deployment/cc-pending-requests.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import { readCcResourceModelOutcome } from './read.js';
import { getTopLevelReadOnlyProperties } from '../read-only-properties.js';

const CREATION_TIME = /^(Create|Created|Creation)(Time|Date|DateTime|TimeStamp|Timestamp|At|On)$/;
/** An offset is required: without one the same text names another moment in each time zone. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

function instantOf(value: unknown): number | undefined {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string') return undefined;
  if (/^\d{10}(\.\d+)?$/.test(text)) return Number(text) * 1000;
  if (/^\d{13}$/.test(text)) return Number(text);
  return ISO_INSTANT.test(text) ? Date.parse(text) : undefined;
}

export async function creationTimeProperties(resourceType: string): Promise<string[]> {
  const readOnly = await getTopLevelReadOnlyProperties(resourceType);
  return [...(readOnly ?? [])].filter((name) => CREATION_TIME.test(name));
}

/**
 * One resource holds a name at a time, so the one created while the request ran is the request's;
 * any doubt answers false. `unanswered`: AWS could not be read for now, so ask again later.
 */
export async function createdByRequest(
  this: CloudControlProvider,
  resourceType: string,
  identifier: string,
  acceptedAt: number,
  completedAt: number
): Promise<boolean | 'unanswered'> {
  if ((await creationTimeProperties(resourceType)).length === 0) return false;
  const read = await readCcResourceModelOutcome.call(this, resourceType, identifier, undefined, {
    retryThrottles: true,
  });
  if (!('model' in read)) return read.transient || read.unanswered === true ? 'unanswered' : false;
  return createdWithinRun(resourceType, read.model, { acceptedAt, completedAt });
}

export async function createdWithinRun(
  resourceType: string,
  model: Record<string, unknown>,
  { acceptedAt, completedAt }: RequestRun
): Promise<boolean> {
  const names = await creationTimeProperties(resourceType);
  const times = names.map((name) => instantOf(model[name])).filter((t) => t !== undefined);
  // Some services cut their creation time to the second.
  const from = Math.floor(acceptedAt / 1000) * 1000;
  return times.length > 0 && times.every((t) => t >= from && t <= completedAt);
}
