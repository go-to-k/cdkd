import type { JsonPatchOp } from '../json-patch-generator.js';
import { refusalText } from '../cc-up-front-removal-fallback.js';
import { isContentRefusalCode } from '../cc-named-member-retry.js';
import {
  hasCcReadModelRow,
  namedByCcReadModelRow,
  withCcReadModelRow,
} from '../cc-read-model-rows.js';
import {
  isSystemTagRefusal,
  readModelSchema,
  undeclaredUnsetRemovals,
  unsetMembersNamedIn,
  withSystemTagsCarried,
  type ReadModelSchema,
} from '../cc-read-model-refusals.js';
import { displayIdent, safeMsg } from '../../utils/display-safe.js';
import { getLogger } from '../../utils/logger.js';

type Model = Record<string, unknown>;

/** What AWS refused earlier in this update; a later send of it starts corrected. */
interface Learned {
  systemTags: boolean;
  unset: string[][];
  rowNames: Set<string>;
}

const learnedBy = new WeakMap<object, Learned>();

function learnedOf(owner: object): Learned {
  let learned = learnedBy.get(owner);
  if (learned === undefined) {
    learned = { systemTags: false, unset: [], rowNames: new Set() };
    learnedBy.set(owner, learned);
  }
  return learned;
}

/**
 * Each correction is made once, after the refusal that calls for it; only a measured row acts on
 * the first send. `readLiveModel` must be the cached read: an ordinary update adds no AWS call.
 */
export function readModelReconcilingSend<T>(args: {
  readonly resourceType: string | undefined;
  readonly desired: Readonly<Model>;
  readonly previous: Readonly<Model>;
  readonly readLiveModel: () => Promise<Model | undefined>;
  readonly send: (patch: readonly JsonPatchOp[]) => Promise<T>;
  readonly owner: object;
  readonly schema?: (resourceType: string) => Promise<ReadModelSchema | undefined>;
}): (patch: readonly JsonPatchOp[]) => Promise<T> {
  const { resourceType, desired, previous, send } = args;
  if (resourceType === undefined) return send;
  const learned = learnedOf(args.owner);
  const lookup = args.schema ?? readModelSchema;
  const log = getLogger().child('ReadModelReconcile');

  // A row that had no model to act on gets a second chance once AWS has refused the bare patch.
  let rowWithoutModel = false;
  const corrected = async (patch: readonly JsonPatchOp[]): Promise<JsonPatchOp[]> => {
    const refused = learned.systemTags || learned.unset.length > 0;
    if (!refused && !hasCcReadModelRow(resourceType)) return [...patch];
    let live: Model | undefined;
    try {
      live = await args.readLiveModel();
    } catch {
      live = undefined;
    }
    rowWithoutModel = live === undefined && hasCcReadModelRow(resourceType);
    if (live === undefined) return [...patch];
    let out = withCcReadModelRow(resourceType, patch, desired, previous, live, learned.rowNames);
    if (!refused) return out;
    const schema = await lookup(resourceType);
    if (schema === undefined) return out;
    out.push(...undeclaredUnsetRemovals(learned.unset, out, desired, live, schema.fixed));
    if (learned.systemTags) out = withSystemTagsCarried(out, live, schema.tagKey) ?? out;
    return out;
  };

  const learnFrom = (error: unknown): boolean => {
    const text = refusalText(error);
    if (text === undefined) return false;
    if (!isContentRefusalCode((error as { ccErrorCode?: unknown }).ccErrorCode)) return false;
    let news = rowWithoutModel;
    for (const name of namedByCcReadModelRow(resourceType, text)) {
      news ||= !learned.rowNames.has(name);
      learned.rowNames.add(name);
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
    for (;;) {
      try {
        return await send(out);
      } catch (error) {
        if (!learnFrom(error)) throw error;
        const next = await corrected(patch);
        if (JSON.stringify(next) === JSON.stringify(out)) throw error;
        out = next;
        log.debug(
          safeMsg`${resourceType}: the update was refused over what Cloud Control's read model ` +
            `holds beyond the template; re-sending it with corrected ` +
            `${out.map((op) => displayIdent(op.path)).join(', ')}`
        );
      }
    }
  };
}
