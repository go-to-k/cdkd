import type { DestinationConfig } from '@aws-sdk/client-lambda';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';

/**
 * Update merges omitted fields (empty Destination clears a member, {} does not); Put unsets every
 * field it does not carry.
 */

export const CONFIG_KEYS = [
  'DestinationConfig',
  'MaximumEventAgeInSeconds',
  'MaximumRetryAttempts',
] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

export interface ConfigFields {
  DestinationConfig?: DestinationConfig;
  MaximumEventAgeInSeconds?: number;
  MaximumRetryAttempts?: number;
}

const MEMBERS = ['OnSuccess', 'OnFailure'] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function destinationMembers(raw: unknown): DestinationConfig | undefined {
  const cfg = asRecord(raw);
  if (cfg === undefined) return undefined;
  const out: DestinationConfig = {};
  for (const member of MEMBERS) {
    const destination = asRecord(cfg[member])?.['Destination'];
    if (typeof destination === 'string' && destination !== '') {
      out[member] = { Destination: destination };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function declaredFields(properties: Readonly<Record<string, unknown>>): ConfigFields {
  const out: ConfigFields = {};
  if (properties['MaximumEventAgeInSeconds'] !== undefined) {
    out.MaximumEventAgeInSeconds = Number(properties['MaximumEventAgeInSeconds']);
  }
  if (properties['MaximumRetryAttempts'] !== undefined) {
    out.MaximumRetryAttempts = Number(properties['MaximumRetryAttempts']);
  }
  const dest = destinationMembers(properties['DestinationConfig']);
  if (dest !== undefined) out.DestinationConfig = dest;
  return out;
}

export function updateFields(
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>
): ConfigFields {
  const out = declaredFields(properties);
  if (asRecord(properties['DestinationConfig']) === undefined) return out;
  const previous = destinationMembers(previousProperties['DestinationConfig']);
  if (previous === undefined) return out;
  for (const member of MEMBERS) {
    if (previous[member] !== undefined && out.DestinationConfig?.[member] === undefined) {
      out.DestinationConfig = { ...out.DestinationConfig, [member]: { Destination: '' } };
    }
  }
  return out;
}

export function hasFields(fields: ConfigFields): boolean {
  return CONFIG_KEYS.some((key) => fields[key] !== undefined);
}

/** null = unusable, undefined = unset. */
function restorable(key: ConfigKey, observed: unknown): unknown {
  if (observed === undefined) return undefined;
  if (isRedactedRecordedValue(observed)) return null;
  if (key === 'DestinationConfig') return destinationMembers(observed) ?? null;
  return typeof observed === 'number' && Number.isInteger(observed) && observed >= 0
    ? observed
    : null;
}

interface Replay {
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
  warn: (message: string) => void;
  physicalId: string;
}

function snapshotPutFields(
  declared: ConfigFields,
  snapshot: Readonly<Record<string, unknown>> | undefined
): { fields: ConfigFields; unusable: ConfigKey[] } {
  const fields: ConfigFields = { ...declared };
  const unusable: ConfigKey[] = [];
  for (const key of CONFIG_KEYS) {
    if (declared[key] !== undefined) continue;
    const value = snapshot === undefined ? null : restorable(key, snapshot[key]);
    if (value === null) unusable.push(key);
    else if (value !== undefined) (fields as Record<string, unknown>)[key] = value;
  }
  return { fields, unusable };
}

function warnUnusable(replay: Replay, unusable: readonly ConfigKey[], stays: string): void {
  replay.warn(
    `Lambda EventInvokeConfig ${replay.physicalId}: cdkd recorded no usable pre-deploy reading ` +
      `of ${unusable.length > 0 ? unusable.join(', ') : 'any of its fields'}, so it cannot write ` +
      `the restored configuration whole and ${stays}. ` +
      `Declare the fields to set them.`
  );
}

export function restoredPutFields(
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  replay: Replay | undefined
): ConfigFields | undefined {
  if (replay === undefined) return undefined;
  const declared = declaredFields(properties);
  const previous = declaredFields(previousProperties);
  const toRestore = CONFIG_KEYS.filter(
    (key) => declared[key] === undefined && previous[key] !== undefined
  );
  if (toRestore.length === 0) return undefined;
  const { fields, unusable } = snapshotPutFields(declared, replay.restoredObservedProperties);
  if (unusable.length === 0 && hasFields(fields)) return fields;
  warnUnusable(
    replay,
    unusable,
    `the live ${toRestore.join(', ')} the failed deploy applied ${toRestore.length === 1 ? 'stays' : 'stay'}`
  );
  return undefined;
}

/**
 * Write the whole snapshot or nothing: recorded fields alone would clear values kept live by
 * earlier removals.
 */
export function movedRevertPutFields(
  properties: Readonly<Record<string, unknown>>,
  replay: Replay
): ConfigFields | undefined {
  const { fields, unusable } = snapshotPutFields(
    declaredFields(properties),
    replay.restoredObservedProperties
  );
  if (unusable.length === 0 && hasFields(fields)) return fields;
  warnUnusable(replay, unusable, 'the restored function keeps its live configuration');
  return undefined;
}
