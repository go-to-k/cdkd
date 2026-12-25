import type { JsonPatchOp } from './json-patch-generator.js';
import { displayIdent } from '../utils/display-safe.js';
import { isContentRefusalCode, plainKeptRemoval as eligible } from './cc-named-member-retry.js';
import { isPlainObject, isPrefix, parsePointer } from './cc-patch-model.js';
import { refusalText, sendWithoutUpFrontRemovals } from './cc-up-front-removal-fallback.js';
import { firstRefusalBehind } from './cloud-control/read-model-reconcile.js';
import {
  exclusiveSiblingLog,
  sendWithoutExclusiveSiblings,
  type ExclusiveSiblingHooks,
} from './cc-exclusive-sibling-retry.js';
import {
  sendWithoutUndeclaredSubtrees,
  type UndeclaredSubtreeHooks,
} from './cc-undeclared-subtree-retry.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  declaresCcProperty,
  type CcRemovalMeasurement,
} from './cc-top-level-removals.js';

type Table = ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>>;

/**
 * Selects only undeclared members whose removal AWS was measured to ignore; sent once, and only
 * after a refusal that would otherwise fail the deploy.
 */
export function keptUndeclaredRemovals(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Record<string, unknown>>,
  live: Readonly<Record<string, unknown>> | undefined,
  table: Table = CC_TOP_LEVEL_REMOVALS
): JsonPatchOp[] {
  const measured = table.get(resourceType);
  if (measured === undefined || live === undefined || !hasEligibleRow(measured)) return [];
  const opPaths = patch.map((op) => parsePointer(op.path));
  if (opPaths.some((p) => p === undefined)) return [];
  const declared = (key: string): boolean =>
    Object.hasOwn(desired, key) && declaresCcProperty(desired[key]);
  return Object.keys(live)
    .filter((key) => {
      const row = measured[key];
      if (row === undefined || !eligible(row)) return false;
      if (row.onlyWhileUndeclared?.some(declared) === true) return false;
      if (declared(key) || !nonEmpty(live[key])) return false;
      return !opPaths.some((op) => isPrefix(op!, [key]) || isPrefix([key], op!));
    })
    .sort()
    .map((key) => ({ op: 'remove', path: `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}` }));
}

function hasEligibleRow(measured: Readonly<Record<string, CcRemovalMeasurement>>): boolean {
  return Object.values(measured).some(eligible);
}

function nonEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return true;
}

const keptRetryFailures = new WeakSet<object>();

export function isKeptUndeclaredRetryFailure(thrown: unknown): boolean {
  return typeof thrown === 'object' && thrown !== null && keptRetryFailures.has(thrown);
}

export interface KeptUndeclaredHooks extends UndeclaredSubtreeHooks {
  onKeptUndeclaredRemoved?: (paths: readonly string[]) => void;
}

export async function sendWithoutKeptUndeclared<T>(
  thrown: unknown,
  error: unknown,
  emptyMemberRefusal: boolean,
  patch: readonly JsonPatchOp[],
  args: KeptUndeclaredHooks & {
    desired: Record<string, unknown>;
    resourceType?: string;
    desiredIsReadBack?: boolean;
    retryNamedUndeclaredMembers?: boolean;
    send: (patch: readonly JsonPatchOp[]) => Promise<T>;
    readLiveModel: () => Promise<Record<string, unknown> | undefined>;
    keptTable?: Table;
  }
): Promise<T> {
  if (thrown !== error || emptyMemberRefusal) throw thrown;
  if (args.retryNamedUndeclaredMembers !== true || args.desiredIsReadBack === true) throw error;
  if (args.resourceType === undefined) throw error;
  const first = refusalText(error);
  if (first === undefined) throw error;
  if (!isContentRefusalCode((error as { ccErrorCode?: unknown } | null)?.ccErrorCode)) throw error;
  const measured = (args.keptTable ?? CC_TOP_LEVEL_REMOVALS).get(args.resourceType);
  if (measured === undefined || !hasEligibleRow(measured)) throw error;
  let live: Record<string, unknown> | undefined;
  try {
    live = await args.readLiveModel();
  } catch {
    throw error;
  }
  const removals = keptUndeclaredRemovals(
    args.resourceType,
    patch,
    args.desired,
    live,
    args.keptTable
  );
  if (removals.length === 0) throw error;
  args.onKeptUndeclaredRemoved?.(removals.map((op) => op.path));
  try {
    return await args.send([...patch, ...removals]);
  } catch (retryError) {
    try {
      keptRetryFailures.add(retryError as object); // Add to keptRetryFailures before editing the message: a frozen message throws here, and the failure must already be marked.
      (retryError as { message: string }).message +=
        `\ncdkd: this was a re-send without the undeclared ${removals.map((op) => op.path.slice(1)).join(', ')} (go-to-k/cdkd#8729); the first attempt was refused: ${first}`;
    } catch {
      // A frozen error: propagate it as AWS sent it.
    }
    throw retryError;
  }
}

export function keptUndeclaredLog(
  logicalId: string,
  warn: (line: string) => void
): Required<KeptUndeclaredHooks & ExclusiveSiblingHooks> {
  return {
    ...exclusiveSiblingLog(logicalId, warn),
    onKeptUndeclaredRemoved: (paths) =>
      warn(
        `${logicalId}: the update was refused without naming a member; re-sending it once without ${paths.map((p) => displayIdent(p)).join(', ')}, which the template does not declare and whose removal AWS is measured to ignore, as CloudFormation's template-only request omits them (go-to-k/cdkd#8729)`
      ),
    onUndeclaredSubtreesRemoved: (paths) =>
      warn(
        `${logicalId}: the update was refused, and AWS holds ${paths.map((p) => displayIdent(p)).join(', ')}, which the template does not declare (AWS filled them in, or they were set outside cdkd); re-sending it once without them, as CloudFormation's template-only request omits them (go-to-k/cdkd#8873)`
      ),
  };
}

export function unnamedRefusalFallbacks<T>(
  error: unknown,
  emptyMemberRefusal: boolean,
  patch: readonly JsonPatchOp[],
  upFrontRemovals: readonly JsonPatchOp[],
  base: readonly JsonPatchOp[],
  args: Parameters<typeof sendWithoutKeptUndeclared<T>>[4] &
    Parameters<typeof sendWithoutExclusiveSiblings<T>>[3] & {
      onUpFrontRemovalsDropped?: (paths: readonly string[]) => void;
    }
): (thrown: unknown) => Promise<T> {
  const earlier = (thrown: unknown): Promise<T> =>
    sendWithoutKeptUndeclared(thrown, error, emptyMemberRefusal, patch, args).catch(
      (e: unknown) => {
        const keptFailed = isKeptUndeclaredRetryFailure(e);
        if (keptFailed && upFrontRemovals.length === 0) throw e;
        const fallback = sendWithoutUpFrontRemovals(
          keptFailed ? error : e,
          error,
          emptyMemberRefusal,
          upFrontRemovals,
          base,
          args
        );
        if (!keptFailed) return fallback;
        return fallback.catch((last: unknown) => {
          try {
            (last as { message: string }).message +=
              `\ncdkd: before it, ${(refusalText(e) ?? (e as Error).message).split('\ncdkd:')[0]}`;
          } catch {
            // A frozen error: propagate it as AWS sent it.
          }
          throw last;
        });
      }
    );
  return (thrown) =>
    earlier(thrown)
      .catch((last: unknown) => {
        if (thrown !== error || emptyMemberRefusal) throw last;
        return sendWithoutUndeclaredSubtrees(error, last, patch, args);
      })
      .catch((last: unknown) => {
        if (thrown !== error || emptyMemberRefusal) throw last;
        return sendWithoutExclusiveSiblings(error, last, patch, args);
      })
      .catch((last: unknown) => {
        const first = firstRefusalBehind(last);
        if (first === undefined || (last as Error).message.includes(first)) throw last;
        try {
          (last as Error).message +=
            `\ncdkd: this was a corrected re-send (go-to-k/cdkd#8873); before it, the update was ` +
            `refused: ${first}`;
        } catch {
          // A frozen error: propagate it as AWS sent it.
        }
        throw last;
      });
}
