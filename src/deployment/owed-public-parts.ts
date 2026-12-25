import type { PropertyChange, ResourceState } from '../types/state.js';
import { maskedPropertyInputFingerprintsOf } from './masked-property-fingerprints.js';
import { splitInputFingerprint } from './masked-property-fingerprints/core.js';
import { intrinsicKey, isPlainObject } from './masked-property-fingerprints/input-walk.js';
import { maskedLeafCoordinatesOf, valueAtCoordinate } from './secret-redaction/noecho-leaves.js';
import { SECRET_MASK } from './secret-redaction/pairs.js';

/** Rows a plan lists only for a mark: nothing public in the property differs from the record. */
const owedRows = new WeakSet<PropertyChange>();

export const isOwedRow = (pc: PropertyChange): boolean => owedRows.has(pc);
export const noteOwedRow = (pc: PropertyChange): void => void owedRows.add(pc);
/** A public value the property reads may move in this deploy. */
export const dropOwedRow = (pc: PropertyChange): void => void owedRows.delete(pc);

/**
 * Whether everything in a masked property that is no secret is what the record holds, as far as
 * the property alone tells: a producer this deploy sends may still move a part (`dropOwedRow`).
 */
export function publicPartsUnchanged(
  record: ResourceState,
  key: string,
  read: {
    recorded: unknown;
    value: unknown;
    /** The template value, with the arms not taken left out. */
    template: unknown;
    inputFingerprint: string | undefined;
  }
): boolean {
  const { recorded } = read;
  if (!sameOutsideMasks(recorded, read.value)) return false;
  const composed = maskedLeafCoordinatesOf(recorded)
    .map((at) => (at.length === 0 ? read.template : valueAtCoordinate(read.template, at)))
    .map((node) => (node === undefined ? read.template : node))
    .filter((node) => !isDirectRead(node));
  if (composed.length === 0) return true;
  const was = maskedPropertyInputFingerprintsOf(record).get(key);
  return (
    was !== undefined &&
    read.inputFingerprint !== undefined &&
    splitInputFingerprint(was).input === splitInputFingerprint(read.inputFingerprint).input
  );
}

function isDirectRead(node: unknown): boolean {
  const key = isPlainObject(node) ? intrinsicKey(node) : undefined;
  return key === 'Ref' || key === 'Fn::GetAtt';
}

function sameOutsideMasks(recorded: unknown, now: unknown): boolean {
  if (recorded === SECRET_MASK) return true;
  if (Array.isArray(recorded)) {
    return (
      Array.isArray(now) &&
      now.length === recorded.length &&
      recorded.every((item, at) => sameOutsideMasks(item, now[at]))
    );
  }
  if (isPlainObject(recorded)) {
    const keys = Object.keys(recorded);
    return (
      isPlainObject(now) &&
      keys.length === Object.keys(now).length &&
      keys.every((key) => Object.hasOwn(now, key) && sameOutsideMasks(recorded[key], now[key]))
    );
  }
  return Object.is(recorded, now);
}
