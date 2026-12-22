/**
 * List signal objects before reading state, and re-list locks after the scan: records can move
 * between state files mid-read.
 */

import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { WAIT_CONDITION_SIGNAL_PREFIX } from '../../../state/state-prefix.js';
import {
  classifyHandleUrl,
  isSignalKey,
} from '../../../provisioning/wait-condition-signal-store.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { STATE_KEY_MAX_CODE_POINTS } from '../state-file-keys.js';

export const WAIT_CONDITION_HANDLE_TYPE = 'AWS::CloudFormation::WaitConditionHandle';

export const SIGNAL_DELETE_CONCURRENCY = 8;

export interface WaitConditionSignalCandidate {
  key: string;
  size: number;
  lastModified: Date;
}

/** An empty or `/`-only prefix would list the whole bucket. */
export function signalSweepPrefix(prefix: string = WAIT_CONDITION_SIGNAL_PREFIX): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(prefix)) {
    throw new CdkdError(
      `Refusing to sweep wait condition signal objects under ${JSON.stringify(prefix)}: ` +
        `the prefix must be a single non-empty segment.`,
      'GC_SIGNAL_PREFIX_REFUSED'
    );
  }
  return `${prefix}/`;
}

export async function listAgedSignalObjects(
  stateBackend: Pick<S3StateBackend, 'listRawObjects'>,
  cutoffMs: number,
  logger: { debug: (message: string) => void },
  prefix: string = signalSweepPrefix()
): Promise<WaitConditionSignalCandidate[]> {
  const objects = await stateBackend.listRawObjects(prefix);
  const aged: WaitConditionSignalCandidate[] = [];
  for (const obj of objects) {
    const shown = displayIdent(obj.key, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS });
    if (!obj.key.startsWith(prefix) || !isSignalKey(obj.key)) {
      logger.debug(safeMsg`gc: keeping ${shown} — not a cdkd wait condition signal key`);
      continue;
    }
    if (obj.lastModified.getTime() >= cutoffMs) {
      logger.debug(safeMsg`gc: keeping ${shown} — newer than the --older-than cutoff`);
      continue;
    }
    aged.push(obj);
  }
  return aged;
}

const EMBEDDED_SIGNAL_KEY = new RegExp(
  `${WAIT_CONDITION_SIGNAL_PREFIX}/[A-Za-z0-9]{1,255}-` +
    `[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.json`,
  'g'
);

/**
 * Also keep any key embedded anywhere in the id: a URL form the classifier misses must still
 * protect its key.
 */
function addHandleReferences(physicalId: string, bucket: string, refs: Set<string>): void {
  const verdict = classifyHandleUrl(physicalId, bucket);
  if (verdict.kind === 'ours') refs.add(verdict.key);
  let decoded = physicalId;
  try {
    decoded = decodeURIComponent(physicalId);
  } catch {
    // Keep the raw spelling only.
  }
  for (const text of [physicalId, decoded]) {
    for (const match of text.matchAll(EMBEDDED_SIGNAL_KEY)) refs.add(match[0]);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function visitResource(
  record: unknown,
  where: string,
  bucket: string,
  refs: Set<string>
): string | undefined {
  if (!isRecord(record)) return `${where} is not an object`;
  // A WaitCondition's Handle counts too: the handle's own record may have been orphaned.
  if (record['resourceType'] === 'AWS::CloudFormation::WaitCondition') {
    const props = record['properties'];
    const handle = isRecord(props) ? props['Handle'] : undefined;
    if (typeof handle === 'string') addHandleReferences(handle, bucket, refs);
    return undefined;
  }
  if (record['resourceType'] !== WAIT_CONDITION_HANDLE_TYPE) return undefined;
  const physicalId = record['physicalId'];
  if (typeof physicalId !== 'string') return `${where} is a handle with no string physicalId`;
  addHandleReferences(physicalId, bucket, refs);
  return undefined;
}

export function collectSignalReferences(
  parsed: unknown,
  bucket: string,
  refs: Set<string>
): string | undefined {
  if (!isRecord(parsed)) return 'the document is not an object';
  const resources = parsed['resources'];
  if (!isRecord(resources)) return '`resources` is not an object';
  for (const [logicalId, record] of Object.entries(resources)) {
    const where = `resources entry ${displayIdent(logicalId, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })}`;
    const bad = visitResource(record, where, bucket, refs);
    if (bad !== undefined) return bad;
  }
  for (const field of ['orphans', 'supersededResources'] as const) {
    const list = parsed[field];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return `\`${field}\` is not a list`;
    for (const [index, entry] of list.entries()) {
      const where = `${field}[${index}]`;
      if (!isRecord(entry)) return `${where} is not an object`;
      const bad = visitResource(entry['state'], `${where}.state`, bucket, refs);
      if (bad !== undefined) return bad;
    }
  }
  return undefined;
}

export function collectRetainedSignalReferences(
  parsed: unknown,
  bucket: string,
  refs: Set<string>
): string | undefined {
  if (!isRecord(parsed) || !Array.isArray(parsed['resources'])) {
    return 'the document has no `resources` list';
  }
  for (const [index, entry] of parsed['resources'].entries()) {
    const bad = visitResource(entry, `resources[${index}]`, bucket, refs);
    if (bad !== undefined) return bad;
  }
  return undefined;
}

export async function deleteWaitConditionSignalCandidates(
  candidates: readonly WaitConditionSignalCandidate[],
  remove: (key: string) => Promise<void>,
  bucket: string,
  concurrency: number = SIGNAL_DELETE_CONCURRENCY
): Promise<void> {
  const failures: string[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < candidates.length) {
      const candidate = candidates[next++]!;
      try {
        await remove(candidate.key);
      } catch (error) {
        failures.push(
          `${displayIdent(candidate.key, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })} ` +
            `(${describeAwsFailure(error).summary})`
        );
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, concurrency), candidates.length) }, worker)
  );
  if (failures.length > 0) {
    throw new CdkdError(
      `Failed to delete ${failures.length} wait condition signal object(s) from ${bucket}: ` +
        failures.join('; '),
      'GC_DELETE_FAILED'
    );
  }
}
