import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../../types/resource.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { patchWrittenTopLevelKeys } from '../cc-readback-omitted-removals.js';
import { noteApplied } from './failed-update-marks.js';
import { refusalWords } from '../cc-named-member-retry.js';
import { parsePointer } from '../cc-patch-model.js';
import { isSettledContentRefusal, refusalText } from '../cc-up-front-removal-fallback.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { rowVoidedByDeclared } from '../write-only-travel.js';
import { writeOnlyKeysKeptWhenOmittedTable } from '../write-only-properties.js';

export type UpdateMarks = Pick<UpdateContext, 'markUnsettled'> | undefined;

/**
 * Write-only keys the patch sends again although their value did not change, and which the handler
 * is measured to keep when a patch leaves them out. Not among them: a key whose omission beside the
 * changed one was not measured, and one left unsettled, which AWS may not hold.
 */
export function unchangedResentKeys(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Record<string, unknown>>,
  previous: Readonly<Record<string, unknown>>,
  context: Pick<UpdateContext, 'unsettledProperties'> | undefined
): string[] {
  const table = writeOnlyKeysKeptWhenOmittedTable().get(resourceType);
  if (table === undefined || rowVoidedByDeclared(resourceType, desired, previous)) return [];
  const unchanged = (key: string): boolean => isDeepStrictEqual(desired[key], previous[key]);
  return [...table.row].filter(
    (key) =>
      desired[key] !== undefined &&
      unchanged(key) &&
      !table.travelsWithEveryKey.has(key) &&
      (table.needs.get(key) ?? []).every(unchanged) &&
      context?.unsettledProperties?.has(key) !== true &&
      patch.some((op) => parsePointer(op.path)?.[0] === key)
  );
}

/** Whether AWS says that an update may not hold `key`. Its name alone can be an English word. */
function saysNotUpdatable(key: string, words: string): boolean {
  return (
    new RegExp(
      `(?<![A-Za-z0-9_])${key}(?![A-Za-z0-9_])['"\`\\]]?( \\w+)? ((cannot|can't|can not|must not|may not) be (specified|updated|changed|modified|set|provided)|(is|are) not (supported|allowed|permitted|updatable|modifiable))`,
      'i'
    ).test(words) || words.includes(`extraneous key [${key}] is not permitted`)
  );
}

/**
 * cdkd sends an unchanged write-only key beside a changed one unless leaving it out there was
 * measured. CloudFormation tells the handler that it did not change, and Cloud Control cannot, so a
 * refusal of the key itself is answered once by the patch without it.
 */
export async function sendWithoutRefusedUnchanged<T>(
  patch: readonly JsonPatchOp[],
  options: {
    readonly unchanged: readonly string[];
    readonly debug: (message: string) => void;
    /** Receives the top-level keys of the patch sent last. */
    readonly written?: string[] | undefined;
    readonly marks?: UpdateMarks;
  },
  submit: (patch: readonly JsonPatchOp[], marks: UpdateMarks) => Promise<T>
): Promise<T> {
  const { unchanged, debug, written, marks } = options;
  const send = (ops: readonly JsonPatchOp[], marks: UpdateMarks): Promise<T> => {
    written?.splice(0, written.length, ...patchWrittenTopLevelKeys(ops));
    return submit(ops, marks);
  };
  if (unchanged.length === 0) return send(patch, marks);
  const touched = new Set<string>();
  let first: unknown;
  try {
    const done = await send(patch, { markUnsettled: (key) => void touched.add(key) });
    noteApplied(patch, marks);
    return done;
  } catch (error) {
    first = error;
  }
  const refusal = isSettledContentRefusal(first) ? refusalText(first)! : '';
  const refused = unchanged.filter((key) => saysNotUpdatable(key, refusalWords(refusal)));
  // AWS still holds a key it refused. A mark would send it again on every later deploy.
  for (const key of touched) if (!refused.includes(key)) marks?.markUnsettled?.(key);
  const rest = patch.filter((op) => !refused.includes(parsePointer(op.path)?.[0] ?? ''));
  if (rest.length === patch.length || rest.length === 0) throw first;
  throwIfDeadlineExpired(first);
  debug(`AWS refused the unchanged ${refused.join(', ')}; sending the update without it`);
  try {
    return await send(rest, marks);
  } catch (error) {
    try {
      (error as { message: string }).message +=
        `\ncdkd: this was a re-send without the unchanged ${refused.join(', ')} (go-to-k/cdkd#9953); the first attempt was refused: ${refusal}`;
    } catch {
      // A frozen error: propagate it as AWS sent it.
    }
    throw error;
  }
}
