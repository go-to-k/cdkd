/**
 * Mirrors the RDS handler's immutability checks, never broader; where a CloudFormation measurement
 * differs, it wins.
 */
import { keyOrderFreeJson } from '../../deployment/deploy-value-equality.js';
import type { ReplacementSiblings } from './types.js';

/** An unresolved string: non-empty once resolved, equal only to the same unresolved value. */
const UNRESOLVED = Symbol('unresolved');

const UNDECIDABLE = Symbol('undecidable');

type JavaString = string | null | typeof UNRESOLVED;

interface StringChange {
  readonly before: JavaString;
  readonly after: JavaString;
  readonly equal: boolean;
}

function javaString(value: unknown): JavaString {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' ? value : UNRESOLVED;
}

function stringChange(oldValue: unknown, newValue: unknown): StringChange {
  if (oldValue === undefined && newValue === undefined) {
    return { before: UNRESOLVED, after: UNRESOLVED, equal: false };
  }
  const before = javaString(oldValue);
  const after = javaString(newValue);
  const equal =
    before === UNRESOLVED && after === UNRESOLVED
      ? keyOrderFreeJson(oldValue) === keyOrderFreeJson(newValue)
      : before === after;
  return { before, after, equal };
}

function javaBoolean(value: unknown): boolean | null | typeof UNDECIDABLE {
  if (value === undefined || value === null) return null;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return UNDECIDABLE;
}

const isNullOrEmpty = (value: JavaString): boolean => value === null || value === '';

export function dbInstanceRestoreInputChangeReplaces(
  oldValue: unknown,
  newValue: unknown
): boolean {
  const { after, equal } = stringChange(oldValue, newValue);
  return !equal && !isNullOrEmpty(after);
}

export function dbInstanceUseLatestRestorableTimeChangeReplaces(
  oldValue: unknown,
  newValue: unknown
): boolean {
  if (oldValue === undefined && newValue === undefined) return true;
  const before = javaBoolean(oldValue);
  const after = javaBoolean(newValue);
  if (before === UNDECIDABLE || after === UNDECIDABLE) return false;
  return before !== after && after === true;
}

export function dbInstanceReplicaSourceChangeReplaces(
  oldValue: unknown,
  newValue: unknown
): boolean {
  const { before, after, equal } = stringChange(oldValue, newValue);
  if (equal) return false;
  const promotion = !isNullOrEmpty(before) && isNullOrEmpty(after);
  return !promotion;
}

/**
 * A removed key stays in place despite the handler source: CloudFormation keeps the instance and
 * RDS keeps the key.
 */
export function dbInstancePerformanceInsightsKmsKeyChangeReplaces(
  oldValue: unknown,
  newValue: unknown
): boolean {
  const { before, after, equal } = stringChange(oldValue, newValue);
  return !isNullOrEmpty(before) && !isNullOrEmpty(after) && !equal;
}

export function dbInstanceAvailabilityZoneChangeReplaces(
  oldValue: unknown,
  newValue: unknown,
  siblings?: ReplacementSiblings
): boolean {
  const { after, equal } = stringChange(oldValue, newValue);
  if (equal) return false;
  if (isNullOrEmpty(after)) {
    if (siblings === undefined) return false;
    const multiAz = javaBoolean(siblings.newProperties['MultiAZ']);
    if (multiAz === UNDECIDABLE || multiAz === true) return false;
  }
  return true;
}

export function dbClusterGlobalClusterChangeReplaces(
  oldValue: unknown,
  newValue: unknown
): boolean {
  const { before, after, equal } = stringChange(oldValue, newValue);
  if (!isNullOrEmpty(before) && isNullOrEmpty(after)) return false;
  return !equal;
}
