import type { PropertyChange, ResourceState } from '../types/state.js';
import { eachAttributeRead } from './nested-output-reads.js';
import { maskedPropertyInputFingerprintsOf } from './masked-property-fingerprints.js';
import { splitInputFingerprint } from './masked-property-fingerprints/core.js';
import { intrinsicKey, isPlainObject } from './masked-property-fingerprints/input-walk.js';
import { propertyNamedBy } from './secret-redaction/repeated-property.js';
import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';
import { maskedLeafCoordinatesOf, valueAtCoordinate } from './secret-redaction/noecho-leaves.js';
import { SECRET_MASK } from './secret-redaction/pairs.js';

/** Rows a plan lists only for a mark: nothing public in the property differs from the record. */
const owedRows = new WeakSet<PropertyChange>();

export const isOwedRow = (pc: PropertyChange): boolean => owedRows.has(pc);
export const noteOwedRow = (pc: PropertyChange): void => void owedRows.add(pc);
/** A public value the property reads may move in this deploy. */
export const dropOwedRow = (pc: PropertyChange): void => void owedRows.delete(pc);

/**
 * Whether everything in a masked property that is no secret is what the record holds. False where
 * that cannot be told: a text joined of a secret and an attribute that is none.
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
    recordedAttributesOf: (logicalId: string) => Readonly<Record<string, unknown>> | undefined;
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
  if (
    was === undefined ||
    read.inputFingerprint === undefined ||
    splitInputFingerprint(was).input !== splitInputFingerprint(read.inputFingerprint).input
  ) {
    return false;
  }
  let secretsOnly = true;
  eachAttributeRead(composed, (target, attribute) => {
    const attributes = read.recordedAttributesOf(target);
    const held =
      attribute !== undefined && attributes && Object.hasOwn(attributes, attribute)
        ? attributes[attribute]
        : attribute && propertyNamedBy(attributes, attribute)?.value;
    if (!holdsMaskLeaf(held)) secretsOnly = false;
  });
  return secretsOnly;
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
