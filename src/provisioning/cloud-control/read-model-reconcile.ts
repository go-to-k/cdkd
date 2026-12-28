import type { JsonPatchOp } from '../json-patch-generator.js';
import { refusalText } from '../cc-up-front-removal-fallback.js';
import { isContentRefusalCode } from '../cc-named-member-retry.js';
import {
  ccReadModelRowPurpose,
  hasCcReadModelRow,
  namedByCcReadModelRow,
  withCcReadModelRow,
} from '../cc-read-model-rows.js';
import {
  droppedMembersNamedIn,
  isSystemTagRefusal,
  readModelSchema,
  undeclaredUnsetRemovals,
  unsetMembersNamedIn,
  withSystemTagsCarried,
  writtenObjectKeys,
  type ReadModelSchema,
} from '../cc-read-model-refusals.js';
import { isPlainObject } from '../cc-patch-model.js';
import type { UpdateContext } from '../../types/resource.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { displayIdent, safeMsg } from '../../utils/display-safe.js';
import { getLogger } from '../../utils/logger.js';

type Model = Record<string, unknown>;

/** What tells a value set outside cdkd from one a failed update sent. */
export type AttemptSides = Pick<
  UpdateContext,
  | 'attemptsKnown'
  | 'unsettledRecordedValues'
  | 'unsettledForwardValues'
  | 'restoredObservedProperties'
  | 'observedBeforeUpdate'
>;

/** What AWS refused earlier in this update; a later send of it starts corrected. */
interface Learned {
  systemTags: boolean;
  unset: string[][];
  rowNames: Set<string>;
  /** Refusals of a patch that wrote a whole object, which may name a member it dropped. */
  objectWrites: string[];
  /** The first refusal answered since the last accepted send. */
  first?: string | undefined;
  /** What the last send failed with, while none has been accepted since. */
  failed?: { readonly error: unknown } | undefined;
}

const learnedBy = new WeakMap<object, Learned>();
const firstRefusals = new WeakMap<object, string>();

/**
 * The refusal a corrected send answered, when that send failed another way. Append it only after
 * the outer retries, which parse the whole message.
 */
export function firstRefusalBehind(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? firstRefusals.get(error) : undefined;
}

function learnedOf(owner: object): Learned {
  let learned = learnedBy.get(owner);
  if (learned === undefined) {
    learned = { systemTags: false, unset: [], rowNames: new Set(), objectWrites: [] };
    learnedBy.set(owner, learned);
  }
  return learned;
}

/**
 * The previous side of an unsettled key is the live read, which holds members nothing here ever
 * sent. Once every sent value is known, those values say what was declared. Never send the result.
 */
function declaredBefore(
  previous: Readonly<Model>,
  sides: AttemptSides | undefined
): Readonly<Model> {
  const out = { ...previous };
  for (const key of sides?.attemptsKnown ?? []) {
    const held = [sides?.unsettledForwardValues?.[key], sides?.unsettledRecordedValues?.[key]];
    if (!isPlainObject(previous[key]) || !held.every((side) => side == null || isPlainObject(side)))
      continue;
    const set = held.flatMap((side) => Object.entries(side ?? {})).filter(([, v]) => v != null);
    out[key] = Object.fromEntries(set);
  }
  return out;
}

/**
 * Each correction is made once, after the refusal that calls for it; only a measured row acts on
 * the first send. `readLiveModel` must be the cached read: an ordinary update adds no AWS call.
 */
export function readModelReconcilingSend<T>(args: {
  readonly resourceType: string | undefined;
  readonly desired: Readonly<Model>;
  readonly previous: Readonly<Model>;
  readonly attempts?: AttemptSides | undefined;
  readonly readLiveModel: () => Promise<Model | undefined>;
  /** Rejects, naming the cause, when the model cannot be read. */
  readonly requireModel: (purpose: string) => Promise<Model>;
  readonly send: (patch: readonly JsonPatchOp[]) => Promise<T>;
  readonly owner: object;
  readonly schema?: (resourceType: string) => Promise<ReadModelSchema | undefined>;
}): (patch: readonly JsonPatchOp[]) => Promise<T> {
  const { resourceType, desired, send } = args;
  const previous = declaredBefore(args.previous, args.attempts);
  const onRecord = [
    args.attempts?.unsettledRecordedValues,
    args.attempts?.unsettledForwardValues,
    args.attempts?.restoredObservedProperties,
    args.attempts?.observedBeforeUpdate,
  ].filter((bag) => bag !== undefined);
  if (resourceType === undefined) return send;
  const learned = learnedOf(args.owner);
  const lookup = args.schema ?? readModelSchema;
  const log = getLogger().child('ReadModelReconcile');

  const corrected = async (patch: readonly JsonPatchOp[]): Promise<JsonPatchOp[]> => {
    const refused = learned.systemTags || learned.unset.length > 0;
    const objectWrites = learned.objectWrites;
    if (!refused && objectWrites.length === 0 && !hasCcReadModelRow(resourceType)) {
      return [...patch];
    }
    let live: Model | undefined;
    try {
      live = await args.readLiveModel();
    } catch {
      live = undefined;
    }
    if (live === undefined) {
      const purpose = ccReadModelRowPurpose(resourceType, patch, desired, previous);
      if (purpose === undefined) return [...patch];
      if (learned.failed !== undefined) throw learned.failed.error;
      live = await args.requireModel(purpose);
    }
    let out = withCcReadModelRow(
      resourceType,
      patch,
      desired,
      previous,
      live,
      learned.rowNames,
      onRecord
    );
    out.push(...droppedMembersNamedIn(resourceType, objectWrites, out, desired, previous, live));
    if (!refused) return out;
    const schema = await lookup(resourceType);
    if (schema === undefined) return out;
    out.push(...undeclaredUnsetRemovals(learned.unset, out, desired, live, schema.fixed));
    if (learned.systemTags) out = withSystemTagsCarried(out, live, schema.tagKey) ?? out;
    return out;
  };

  const learnFrom = (error: unknown, sent: readonly JsonPatchOp[]): boolean => {
    const text = refusalText(error);
    if (text === undefined) return false;
    if (!isContentRefusalCode((error as { ccErrorCode?: unknown }).ccErrorCode)) return false;
    let news = false;
    for (const name of namedByCcReadModelRow(resourceType, text)) {
      news ||= !learned.rowNames.has(name);
      learned.rowNames.add(name);
    }
    if (writtenObjectKeys(sent).length > 0 && !learned.objectWrites.includes(text)) {
      news = learned.objectWrites.push(text) > 0;
    }
    if (!learned.systemTags && isSystemTagRefusal(text)) {
      news = learned.systemTags = true;
    }
    const known = new Set(learned.unset.map((at) => at.join('/')));
    const members = unsetMembersNamedIn(text).filter((at) => !known.has(at.join('/')));
    learned.unset.push(...members);
    return news || members.length > 0;
  };

  return async (patch) => {
    let out = await corrected(patch);
    const propagate = (error: unknown): never => {
      if (learned.first !== undefined && typeof error === 'object' && error !== null) {
        firstRefusals.set(error, learned.first);
      }
      throw error;
    };
    let refusal: unknown = learned.failed?.error;
    for (;;) {
      try {
        throwIfDeadlineExpired(refusal);
      } catch (stop) {
        return propagate(stop);
      }
      try {
        const result = await send(out);
        learned.first = undefined;
        learned.failed = undefined;
        return result;
      } catch (error) {
        learned.failed = { error };
        refusal = error;
        if (!learnFrom(error, out)) return propagate(error);
        try {
          throwIfDeadlineExpired(error);
        } catch (stop) {
          return propagate(stop);
        }
        const next = await corrected(patch).catch(() => out);
        if (JSON.stringify(next) === JSON.stringify(out)) return propagate(error);
        out = next;
        learned.first ??= refusalText(error);
        log.debug(
          safeMsg`${resourceType}: the update was refused over what Cloud Control's read model ` +
            `holds beyond the template; re-sending it with corrected ` +
            `${out.map((op) => displayIdent(op.path)).join(', ')}`
        );
      }
    }
  };
}
