import type { JsonPatchOp } from './json-patch-generator.js';
import { displayIdent } from '../utils/display-safe.js';
import { isContentRefusalCode, plainKeptRemoval as eligible } from './cc-named-member-retry.js';
import { isPlainObject, isPrefix, parsePointer } from './cc-patch-model.js';
import { refusalText, sendWithoutUpFrontRemovals } from './cc-up-front-removal-fallback.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  declaresCcProperty,
  type CcRemovalMeasurement,
} from './cc-top-level-removals.js';

type Table = ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>>;

/**
 * go-to-k/cdkd#8729: Cloud Control builds an update's request from its read
 * model, so a top-level member the template no longer declares (or never
 * did) but AWS still holds rides along on every later update. CloudFormation's
 * template-only request never carries it. Some handlers then refuse an
 * unrelated change without naming the member: a Verified Access endpoint whose
 * undeclared `SseSpecification` (kept by AWS when the template dropped it)
 * went out beside a policy removal failed with "An internal error has
 * occurred" (HTTP 500); without `SseSpecification` the same update completes
 * and AWS keeps the key, as under CloudFormation (both measured).
 *
 * The `remove` ops for every top-level member of `live` (the read model) that:
 * - is non-empty there, and `desired` (the template) does not declare it;
 * - no op of `patch` writes, reaches, or lies below;
 * - `table` (`CC_TOP_LEVEL_REMOVALS`) measures as `kept-cfn-parity` for the
 *   type with a plain Cloud Control `remove` (no `omitRemoval`, no
 *   `onlyWhileValue` shape, none of its `onlyWhileUndeclared` siblings
 *   declared): a removal AWS was measured to ignore, so leaving it out of the
 *   request changes nothing AWS holds.
 * Sorted by key; empty when nothing qualifies.
 *
 * Each row measured ONE declared value removed alone; this removes several
 * at once beside another change, AWS-filled ones included. A handler that
 * re-sends its whole configuration on any change could still clear one: an
 * unmeasured combination. Performance and strict measurement gave way here,
 * deliberately: the pass runs only after a refusal that would otherwise fail
 * the deploy, sends once, and warns with each path.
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

/** The re-sends this pass made that were refused again (the #8708 fallback still runs after one). */
const keptRetryFailures = new WeakSet<object>();

/** Whether `thrown` is a {@link sendWithoutKeptUndeclared} re-send's own refusal. */
export function isKeptUndeclaredRetryFailure(thrown: unknown): boolean {
  return typeof thrown === 'object' && thrown !== null && keptRetryFailures.has(thrown);
}

/** The hook `sendWithEmptyKeyRetry` takes to log this pass's re-send. */
export interface KeptUndeclaredHooks {
  /** The update is re-sent once without these undeclared, measured-kept members (go-to-k/cdkd#8729). */
  onKeptUndeclaredRemoved?: (paths: readonly string[]) => void;
}

/**
 * Re-send ONCE without {@link keptUndeclaredRemovals} when the refusal
 * (`error`) is one no other retry took (`thrown` is still `error`): AWS's own
 * text of a refusal ({@link refusalText}) carrying a content code, not an
 * empty-member refusal, on a template bag (a deploy or a rollback replay;
 * never `drift --revert`, whose bag is the read-back, nor a protection flip).
 * The read model is read afresh (the first attempt may have written). Anything
 * else rethrows `thrown`. The re-send's own refusal propagates, carrying the
 * first, and is marked ({@link isKeptUndeclaredRetryFailure}) so the #8708
 * fallback may still try the pre-#8078 request.
 */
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
  // No read for a type the ledger gives nothing to remove (review of #8729).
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
      keptRetryFailures.add(retryError as object); // first: a frozen message must not skip #8708
      (retryError as { message: string }).message +=
        `\ncdkd: this was a re-send without the undeclared ${removals.map((op) => op.path.slice(1)).join(', ')} (go-to-k/cdkd#8729); the first attempt was refused: ${first}`;
    } catch {
      // A frozen error: propagate it as AWS sent it.
    }
    throw retryError;
  }
}

/** {@link KeptUndeclaredHooks} writing one `warn` line: the re-send removes NON-empty values. */
export function keptUndeclaredLog(
  logicalId: string,
  warn: (line: string) => void
): Required<KeptUndeclaredHooks> {
  return {
    onKeptUndeclaredRemoved: (paths) =>
      warn(
        `${logicalId}: the update was refused without naming a member; re-sending it once without ${paths.map((p) => displayIdent(p)).join(', ')}, which the template does not declare and whose removal AWS is measured to ignore, as CloudFormation's template-only request omits them (go-to-k/cdkd#8729)`
      ),
  };
}

/**
 * The `.catch` for a refusal no named or empty-member retry took: first
 * {@link sendWithoutKeptUndeclared} (go-to-k/cdkd#8729), then, when that pass
 * sent nothing or its re-send was refused too, the go-to-k/cdkd#8708 re-send of
 * the request without its up-front removals (`base`).
 */
export function unnamedRefusalFallbacks<T>(
  error: unknown,
  emptyMemberRefusal: boolean,
  patch: readonly JsonPatchOp[],
  upFrontRemovals: readonly JsonPatchOp[],
  base: readonly JsonPatchOp[],
  args: Parameters<typeof sendWithoutKeptUndeclared<T>>[4] & {
    onUpFrontRemovalsDropped?: (paths: readonly string[]) => void;
  }
): (thrown: unknown) => Promise<T> {
  return (thrown) =>
    sendWithoutKeptUndeclared(thrown, error, emptyMemberRefusal, patch, args).catch(
      (e: unknown) => {
        const keptFailed = isKeptUndeclaredRetryFailure(e);
        // Nothing for #8708 to drop: the kept re-send's refusal (carrying the first) propagates.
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
        // #8708's refusal carries the kept re-send's too, not only the first.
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
}
