import { type DeployEngine } from '../../deploy-engine.js';
import type { ResourceState } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { sameUncutValue } from '../../../provisioning/cloud-control/unapplied-update.js';

/**
 * go-to-k/cdkd#7538: `UpdateContext.currentRecordObservedProperties`, the
 * pre-deploy reading of what an earlier failed update left unsettled. Only
 * when something is unsettled and the record holds a snapshot (a failed
 * update keeps the record's snapshot, so it predates the attempt).
 */
export function unsettledObservedContext(
  unsettled: ReadonlySet<string>,
  currentResource: ResourceState
): { currentRecordObservedProperties?: Readonly<Record<string, unknown>> } {
  if (unsettled.size === 0 || currentResource.observedProperties === undefined) return {};
  return { currentRecordObservedProperties: currentResource.observedProperties };
}

/**
 * The record-snapshot fields of an in-place update's `UpdateContext`:
 * go-to-k/cdkd#7538's `currentRecordObservedProperties` (above), plus
 * go-to-k/cdkd#8175's `observedBeforeUpdate` / `readModelOmittedKeys`, set
 * whatever is unsettled, on a `provisionedBy: 'cc-api'` record that holds a
 * snapshot, so Cloud Control can prove an update cleared a declared key the
 * template did not change.
 */
export function recordObservedContext(
  unsettled: ReadonlySet<string>,
  currentResource: ResourceState,
  resolvedProps?: Readonly<Record<string, unknown>>
): {
  currentRecordObservedProperties?: Readonly<Record<string, unknown>>;
  observedBeforeUpdate?: Readonly<Record<string, unknown>>;
  readModelOmittedKeys?: readonly string[];
  unsettledHeldByRecord?: ReadonlySet<string>;
} {
  const base = unsettledObservedContext(unsettled, currentResource);
  if (currentResource.provisionedBy !== 'cc-api') return base;
  const held = heldByRecord(unsettled, currentResource.properties ?? {}, resolvedProps);
  return {
    ...base,
    ...(currentResource.observedProperties !== undefined && {
      observedBeforeUpdate: currentResource.observedProperties,
    }),
    ...((currentResource.observedProperties !== undefined || held.size > 0) &&
      currentResource.ccReadModelOmittedKeys !== undefined && {
        readModelOmittedKeys: currentResource.ccReadModelOmittedKeys,
      }),
    ...(held.size > 0 && { unsettledHeldByRecord: held }),
  };
}

/**
 * go-to-k/cdkd#8175: the unsettled names whose record value equals the
 * template's (non-empty): a key the cleared-sibling check left unsettled
 * (the record keeps the template's value), never one #7099 left (the record
 * keeps the PREVIOUS value there).
 */
function heldByRecord(
  unsettled: ReadonlySet<string>,
  recorded: Readonly<Record<string, unknown>>,
  resolvedProps: Readonly<Record<string, unknown>> | undefined
): ReadonlySet<string> {
  if (resolvedProps === undefined) return new Set();
  return new Set(
    [...unsettled].filter(
      (name) =>
        !isEmptyValue(resolvedProps[name]) && sameUncutValue(recorded[name], resolvedProps[name])
    )
  );
}

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

/**
 * The `UpdateContext.markUnsettled` / `markAttempted` sinks of an in-place
 * update (go-to-k/cdkd#5380, #5498), split out of `update-in-place.ts`.
 */
export function unsettledMarkSinks(
  engine: DeployEngine,
  logicalId: string,
  resolvedProps: Record<string, unknown>,
  currentResource: ResourceState
): {
  markUnsettled: (propertyName: string) => void;
  markAttempted: (path: string, items: readonly string[]) => void;
} {
  return {
    // go-to-k/cdkd#5380: the sink lives on the engine, so a mark
    // outlives this call's promise (deadline race, Ctrl-C, retry).
    markUnsettled: (propertyName: string) => {
      if (typeof propertyName !== 'string' || propertyName === '') return;
      // Only a top-level key this update sends or the record holds:
      // anything else names no property this resource has, and the
      // record must not carry it into every later deploy's diff. (A
      // name the record already carries unsettled stays by the union
      // at the failure save.)
      if (
        !Object.hasOwn(resolvedProps, propertyName) &&
        !Object.hasOwn(currentResource.properties ?? {}, propertyName)
      ) {
        engine.logger.debug(
          safeMsg`${logicalId}: ignored an unsettled mark for ${propertyName}, which is not one of its properties`
        );
        return;
      }
      let marks = engine.unsettledMarks.get(logicalId);
      if (marks === undefined) {
        marks = new Set();
        engine.unsettledMarks.set(logicalId, marks);
      }
      marks.add(propertyName);
    },
    // go-to-k/cdkd#5498: the items a resolved call added, per path.
    markAttempted: (path: string, items: readonly string[]) => {
      if (typeof path !== 'string' || path === '') return;
      let byPath = engine.unsettledItemMarks.get(logicalId);
      if (byPath === undefined) {
        byPath = new Map();
        engine.unsettledItemMarks.set(logicalId, byPath);
      }
      const names = byPath.get(path) ?? new Set<string>();
      for (const item of items) if (typeof item === 'string' && item !== '') names.add(item);
      byPath.set(path, names);
    },
  };
}
