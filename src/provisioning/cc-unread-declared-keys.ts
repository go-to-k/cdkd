import type { JsonPatchOp } from './json-patch-generator.js';
import { isPlainObject, parsePointer } from './cc-patch-model.js';
import { displayIdent } from '../utils/display-safe.js';
import { CC_READ_BACK_EXCLUSIVE_KEYS } from './cc-read-back-exclusive-keys.js';
import { measuredShapeHolds } from './cc-measured-removal-shape.js';
import { readModelAliasTarget } from './cc-read-model-aliases.js';
import {
  CC_READ_MODEL_OMITTED_LEFT_OUT,
  isUnusedFeatureSetting,
  settingsMissingWhileOn,
} from './cc-read-model-omitted-enablers.js';
import {
  CC_READBACK_OMITTED_ACCEPTED,
  equalsSchemaDefault,
} from './cc-readback-omitted-removals.js';
import { CC_TOP_LEVEL_REMOVALS } from './cc-top-level-removals.js';
import { coerceCfnBoolean } from './config-shape.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from './create-only-snapshot.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from './read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from './write-only-snapshot.generated.js';

/** `false` counts as nothing unless the default is on: reads commonly leave a disabled setting out. */
function nothingToLose(resourceType: string, key: string, value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (coerceCfnBoolean(value) === false) return !equalsSchemaDefault(resourceType, key, true);
  if (Array.isArray(value)) return value.length === 0;
  return isPlainObject(value) && Object.keys(value).length === 0;
}

/** Keys whose absence from the read model is explained, so an update without them loses nothing. */
export function unreadKeyIsAccountedFor(
  resourceType: string,
  key: string,
  desired: Readonly<Record<string, unknown>>
): boolean {
  const names = (paths: ReadonlyArray<readonly string[]> | undefined, whole: boolean): boolean =>
    paths?.some((path) => path[0] === key && (!whole || path.length === 1)) === true;
  if (names(CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType), true)) return true;
  if (names(READ_ONLY_PATHS_SNAPSHOT.get(resourceType), true)) return true;
  // The write-only path re-sends every key that holds a write-only member.
  if (names(WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType), false)) return true;
  if (readModelAliasTarget(resourceType, key) !== undefined) return true;
  if (Object.hasOwn(CC_READBACK_OMITTED_ACCEPTED.get(resourceType) ?? {}, key)) return true;
  const own = <T>(table: Readonly<Record<string, readonly T[]>>): readonly T[] =>
    Object.hasOwn(table, resourceType) ? table[resourceType]! : [];
  const row = CC_TOP_LEVEL_REMOVALS.get(resourceType)?.[key];
  // AWS never holds the key in that shape, so no update can lose it.
  if (row?.onlyWhileValue !== undefined && measuredShapeHolds(row, (k) => desired[k])) return true;
  if (own(CC_READ_BACK_EXCLUSIVE_KEYS).some((pair) => pair.writtenAs.includes(key))) return true;
  return own(CC_READ_MODEL_OMITTED_LEFT_OUT).includes(key);
}

export interface UnreadDeclaredInput {
  readonly resourceType: string;
  readonly patch: readonly JsonPatchOp[];
  readonly desired: Readonly<Record<string, unknown>>;
  /** The model this update read; the recorded omission alone can be stale. */
  readonly live: Readonly<Record<string, unknown>> | undefined;
  /** Keys cdkd sent that the read right after lacked. */
  readonly provenOmitted: readonly string[] | undefined;
}

/**
 * Declared keys an update goes out without, as Cloud Control applies the patch to a read model
 * that lacks them. Never re-send one unmeasured: a handler can act on it as a change.
 */
export function unreadDeclaredKeys(input: UnreadDeclaredInput): string[] {
  const { resourceType, patch, desired, live, provenOmitted } = input;
  if (live === undefined || provenOmitted === undefined || patch.length === 0) return [];
  const written = new Set(patch.map((op) => parsePointer(op.path)?.[0]));
  return [...new Set(provenOmitted)]
    .filter(
      (key) =>
        Object.hasOwn(desired, key) &&
        !nothingToLose(resourceType, key, desired[key]) &&
        !Object.hasOwn(live, key) &&
        !isUnusedFeatureSetting(resourceType, key, desired) &&
        !written.has(key) &&
        !equalsSchemaDefault(resourceType, key, desired[key]) &&
        !unreadKeyIsAccountedFor(resourceType, key, desired)
    )
    .sort();
}

/** Names keys only: a value can be a NoEcho parameter or a dynamic reference. */
export function unreadDeclaredWarnings(logicalId: string, input: UnreadDeclaredInput): string[] {
  const id = displayIdent(logicalId);
  const { resourceType, patch, desired, live } = input;
  const missing = settingsMissingWhileOn(resourceType, patch, desired, live);
  const lines =
    missing === undefined
      ? []
      : [
          `${id}: ${missing.keys.map((key) => displayIdent(key)).join(', ')} is declared but not ` +
            `in effect: ${missing.remedy} (go-to-k/cdkd#9007).`,
        ];
  const unread = unreadDeclaredKeys(input).filter((key) => missing?.keys.includes(key) !== true);
  if (unread.length > 0) {
    const names = unread.map((key) => displayIdent(key)).join(', ');
    lines.push(
      `${id}: this update goes out without the declared ${names}, which Cloud Control does not ` +
        `report for this resource, so AWS may drop or ignore ${unread.length === 1 ? 'it' : 'them'}. ` +
        `After the deploy, check ${names} on the resource in AWS (go-to-k/cdkd#9007).`
    );
  }
  return lines;
}
