/**
 * A row with onlyWhileValue means AWS held nothing in that shape, not that removal clears a value:
 * drift --revert must never read it as a reset.
 */
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

export interface MeasuredValueShape {
  readonly property: string;
  readonly values: readonly string[];
  readonly orUndeclared?: true;
}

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
