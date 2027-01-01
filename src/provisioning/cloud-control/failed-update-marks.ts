/**
 * A failed accepted update may be partly applied, so mark touched keys unsettled. Sync refusals,
 * NotFound, NotUpdatable and a refused read model changed nothing.
 */
import type { UpdateResourceCommandOutput } from '@aws-sdk/client-cloudcontrol';
import type { UpdateContext } from '../../types/resource.js';
import { isReadModelRefusal } from './service-tag-types.js';
import { CloudControlOperationFailedError } from './shared.js';
import { MAX_CAUSE_CHAIN_DEPTH } from '../../deployment/retryable-errors/marks.js';

/** Includes `remove`: a removal is a write too. */
export function patchTouchedTopLevelKeys(
  ops: ReadonlyArray<{ readonly op?: unknown; readonly path?: unknown }>
): string[] {
  const keys = new Set<string>();
  for (const { op, path } of ops) {
    if (op !== 'add' && op !== 'replace' && op !== 'remove') continue;
    if (typeof path !== 'string') continue;
    const key = path.split('/')[1];
    if (key !== undefined && key !== '') keys.add(key.replace(/~1/g, '/').replace(/~0/g, '~'));
  }
  return [...keys];
}

function handlerRefusedUpdate(error: unknown): boolean {
  return (
    error instanceof CloudControlOperationFailedError &&
    error.ccOperation === 'UPDATE' &&
    (error.ccErrorCode === 'NotUpdatable' || isReadModelRefusal(error.resourceType, error))
  );
}

const TOUCHED = Symbol('ccTouchedTopLevelKeys');

export function refusedPatchTouchedKeys(error: unknown): ReadonlySet<string> | undefined {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current !== null && typeof current === 'object';
    depth++
  ) {
    const keys = (current as { [TOUCHED]?: ReadonlySet<string> })[TOUCHED];
    if (keys !== undefined) return keys;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function handlerFoundNoResource(error: unknown): boolean {
  return (
    error instanceof CloudControlOperationFailedError &&
    error.ccOperation === 'UPDATE' &&
    error.ccErrorCode === 'NotFound'
  );
}

export function markTouched(
  ops: Parameters<typeof patchTouchedTopLevelKeys>[0],
  context: Pick<UpdateContext, 'markUnsettled'> | undefined
): void {
  for (const key of patchTouchedTopLevelKeys(ops)) context?.markUnsettled?.(key);
}

export function notingRequest(
  answer: Promise<UpdateResourceCommandOutput>,
  context: Pick<UpdateContext, 'noteRequest'> | undefined
): Promise<UpdateResourceCommandOutput> {
  context?.noteRequest?.(
    answer.then((response) => response.ProgressEvent?.RequestToken !== undefined)
  );
  return answer;
}

// By the callback, which every copy of the context shares.
const appliedKeys = new WeakMap<NonNullable<UpdateContext['markUnsettled']>, Set<string>>();

export function noteApplied(
  ops: Parameters<typeof patchTouchedTopLevelKeys>[0],
  context: Pick<UpdateContext, 'markUnsettled'> | undefined
): void {
  const mark = context?.markUnsettled;
  if (mark === undefined) return;
  const applied = appliedKeys.get(mark) ?? new Set();
  for (const key of patchTouchedTopLevelKeys(ops)) applied.add(key);
  appliedKeys.set(mark, applied);
}

/** Cloud Control can finish its part before a later step of the same update fails. */
export async function markAppliedOnFailure<T>(
  update: Promise<T>,
  context: Pick<UpdateContext, 'markUnsettled'>
): Promise<T> {
  try {
    return await update;
  } catch (error) {
    const mark = context.markUnsettled;
    if (mark !== undefined) for (const key of appliedKeys.get(mark) ?? []) mark(key);
    throw error;
  }
}

export async function markTouchedKeysOnFailure<T>(
  wait: Promise<T>,
  ops: ReadonlyArray<{ readonly op?: unknown; readonly path?: unknown }>,
  context: Pick<UpdateContext, 'markUnsettled'> | undefined
): Promise<T> {
  try {
    const done = await wait;
    noteApplied(ops, context);
    return done;
  } catch (error) {
    if (handlerRefusedUpdate(error)) {
      Object.defineProperty(error, TOUCHED, {
        value: new Set(patchTouchedTopLevelKeys(ops)),
        configurable: true,
      });
    } else if (!handlerFoundNoResource(error)) {
      markTouched(ops, context);
    }
    throw error;
  }
}
