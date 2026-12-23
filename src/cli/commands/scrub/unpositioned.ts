import { SECRET_MASK } from '../../../deployment/secret-redaction/pairs.js';
import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import {
  canonicalCoordinates,
  isSingleDynamicReferenceToken,
  observedMaskedLeavesOf,
  type NoEchoCoordinate,
} from '../../../deployment/secret-redaction.js';
import {
  noEchoAttributeNamesOf,
  withAttemptedItemsMasked,
} from '../../../deployment/deploy-engine/noecho.js';
import { DELETE_IDENTITY_ATTRIBUTES } from '../../../deployment/recorded-identity-attributes.js';
import type { ResourceState } from '../../../types/state.js';
import {
  unpositionedMaskDoneNote,
  unpositionedMaskPlanNote,
  unverifiableNoEchoRecordWarning,
  type StoredNoEchoRow,
  type UnverifiableNoEchoRecord,
} from './noecho-stored.js';

export function isUnpositionedStringLeaf(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    !holdsMaskLeaf(value) &&
    !isSingleDynamicReferenceToken(value)
  );
}

function maskStringLeaves(
  value: unknown,
  at: NoEchoCoordinate,
  out: NoEchoCoordinate[],
  values?: string[]
): unknown {
  if (isUnpositionedStringLeaf(value)) {
    out.push([...at]);
    values?.push(value);
    return SECRET_MASK;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => maskStringLeaves(item, [...at, index], out, values));
  }
  if (value !== null && typeof value === 'object') {
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      next[key] = maskStringLeaves(item, [...at, key], out, values);
    }
    return next;
  }
  return value;
}

export interface UnpositionedMaskCounts {
  readonly properties: number;
  readonly observed: number;
  readonly attributes: number;
}

export function maskUnpositionedRecord(record: ResourceState): {
  record: ResourceState;
  counts: UnpositionedMaskCounts;
} {
  const propertyLeaves: NoEchoCoordinate[] = [];
  const observedLeaves: NoEchoCoordinate[] = [];
  const attributeLeaves: NoEchoCoordinate[] = [];
  const readback = record.observedProperties;
  const next: ResourceState = {
    ...record,
    ...(readback !== undefined && {
      observedProperties: maskStringLeaves(readback, [], observedLeaves) as typeof readback,
    }),
  };
  const maskedValues: string[] = [];
  if (record.properties !== undefined) {
    next.properties = maskStringLeaves(
      record.properties,
      [],
      propertyLeaves,
      maskedValues
    ) as Record<string, unknown>;
  }
  if (record.attributes !== undefined) {
    // Keep the identity attribute: a delete checks it before acting by name. The most it can hold
    // of a NoEcho value is the resource's name, which the record's physical id shows anyway.
    const identity = DELETE_IDENTITY_ATTRIBUTES[record.resourceType];
    const kept =
      identity !== undefined && Object.hasOwn(record.attributes, identity)
        ? record.attributes[identity]
        : undefined;
    next.attributes = maskStringLeaves(
      record.attributes,
      [],
      attributeLeaves
    ) as typeof record.attributes;
    if (identity !== undefined && kept !== undefined && next.attributes !== undefined) {
      next.attributes[identity] = kept;
      for (let i = attributeLeaves.length - 1; i >= 0; i--) {
        if (attributeLeaves[i]![0] === identity) attributeLeaves.splice(i, 1);
      }
    }
  }
  next.noEchoLeaves = canonicalCoordinates(propertyLeaves).map((coordinate) => [...coordinate]);
  const marked = new Set(next.noEchoLeaves.map((coordinate) => JSON.stringify(coordinate)));
  const observedOnly = [
    ...(observedMaskedLeavesOf(record) ?? []),
    ...observedLeaves.filter((coordinate) => !marked.has(JSON.stringify(coordinate))),
  ];
  if (observedOnly.length > 0) {
    next.observedMaskedLeaves = canonicalCoordinates(observedOnly).map((coordinate) => [
      ...coordinate,
    ]);
  }
  const names = new Set(noEchoAttributeNamesOf(record) ?? []);
  for (const coordinate of attributeLeaves) {
    if (coordinate.length === 1 && typeof coordinate[0] === 'string') names.add(coordinate[0]);
  }
  if (names.size > 0) next.noEchoAttributeNames = [...names].sort();
  return {
    record: withAttemptedItemsMasked(next, maskedValues),
    counts: {
      properties: propertyLeaves.length,
      observed: observedLeaves.length,
      attributes: attributeLeaves.length,
    },
  };
}

export function planUnpositionedMasks(
  rows: readonly StoredNoEchoRow[],
  unverifiable: readonly UnverifiableNoEchoRecord[],
  opts: { readonly dryRun: boolean; readonly maskUnpositioned?: boolean | undefined },
  logger: { warn(message: string): void; info(message: string): void },
  shownStack: string
): { masked: Set<string>; unverifiable: number } {
  const masked = new Set<string>();
  if (opts.maskUnpositioned !== true) {
    for (const record of unverifiable) {
      logger.warn(unverifiableNoEchoRecordWarning(shownStack, record));
    }
    return { masked, unverifiable: unverifiable.length };
  }
  const byKey = new Map(rows.map((row) => [row.key, row]));
  for (const record of unverifiable) {
    const row = byKey.get(record.key);
    if (row === undefined) continue;
    const plan = maskUnpositionedRecord(row.state);
    masked.add(record.key);
    if (opts.dryRun) logger.info(unpositionedMaskPlanNote(shownStack, record, plan.counts));
    else logger.info(unpositionedMaskDoneNote(shownStack, record, plan.counts));
  }
  return {
    masked,
    unverifiable: opts.dryRun ? unverifiable.length : unverifiable.length - masked.size,
  };
}
