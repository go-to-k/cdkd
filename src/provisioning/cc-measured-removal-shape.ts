/**
 * go-to-k/cdkd#8672: a completing removal row (`reset` / `kept-cfn-parity` in
 * `CC_TOP_LEVEL_REMOVALS`) whose outcome depends on a sibling's VALUE, not
 * only on whether it is declared. An AppSync data source stores no service
 * role for type `HTTP` but requires one for `AMAZON_DYNAMODB`; an Athena
 * `GLUE` catalog never stores `ConnectionType` / `Error`; a Glue function
 * under the default (undeclared) governance mode never stores
 * `ArtifactLocation`. CloudFormation completes the removal in the measured
 * shape, where AWS held nothing to remove.
 *
 * The read-back-omitted guard (`cc-readback-omitted-removals.ts`) defers to
 * such a row only while {@link measuredShapeHolds}: any other shape is
 * unmeasured and keeps the refusal. Such a row says AWS held nothing, not
 * that a removal clears what AWS holds, so `cdkd drift --revert`'s unset keys
 * (`revert-unset-keys.ts`) never read it as a reset. Only `reset` rows carry
 * a shape (the #8672 test pins it).
 */
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

/** The desired value of `property` this row was measured with. */
export interface MeasuredValueShape {
  readonly property: string;
  /** The string values measured. */
  readonly values: readonly string[];
  /** The property left undeclared was measured too. */
  readonly orUndeclared?: true;
}

/**
 * Whether `measurement` covers the desired shape `valueOf` reads (the
 * desired value of a top-level key). A row with no `onlyWhileValue` always
 * does. A caller with no desired side to read (`valueOf` undefined) gets
 * `false` for a conditioned row: unmeasured, never a guess. An intrinsic or
 * any non-string value is outside `values`.
 */
export function measuredShapeHolds(
  measurement: Pick<CcRemovalMeasurement, 'onlyWhileValue'>,
  valueOf: ((key: string) => unknown) | undefined
): boolean {
  const shape = measurement.onlyWhileValue;
  if (shape === undefined) return true;
  if (valueOf === undefined) return false;
  const value = valueOf(shape.property);
  if (value === undefined || value === null) return shape.orUndeclared === true;
  return typeof value === 'string' && shape.values.includes(value);
}
