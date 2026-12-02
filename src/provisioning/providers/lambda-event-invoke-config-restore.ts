import type { DestinationConfig } from '@aws-sdk/client-lambda';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';

/**
 * go-to-k/cdkd#7538: what an `AWS::Lambda::EventInvokeConfig` update writes.
 *
 * CloudFormation keeps the live `DestinationConfig`, `MaximumEventAgeInSeconds`
 * and `MaximumRetryAttempts` when the template removes one of them (real
 * CloudFormation A/B, each removed alone), which is what
 * `UpdateFunctionEventInvokeConfig` does with an omitted field (measured: it
 * merges, top level and `DestinationConfig` members alike; an empty
 * `Destination` clears a member, `{}` leaves it). `PutFunctionEventInvokeConfig`
 * is a full replace that unsets every field it does not carry, so an update
 * writes through Update, and Put only where Update cannot:
 *
 * - the function moved (go-to-k/cdkd#4118: the config was classified in
 *   place against a function replaced in this deploy) — the new function has
 *   no configuration to merge into, and Update refuses with
 *   `ResourceNotFoundException`, as it does for one deleted out of band;
 * - a rollback revert (`replayingState`) whose restored record omits a field
 *   the failed record declared: the failed deploy's value is live, and only a
 *   full write can put back what AWS held after the restored record's deploy
 *   (`UpdateContext.restoredObservedProperties`, where `readCurrentState`
 *   emits each field AWS holds and omits each it does not, so an absent field
 *   in a snapshot is an unset one).
 *
 * With no usable snapshot (none recorded, a redacted or malformed field) the
 * revert writes through Update and warns: `replayingState` alone never licenses
 * changing the live value.
 */

export const CONFIG_KEYS = [
  'DestinationConfig',
  'MaximumEventAgeInSeconds',
  'MaximumRetryAttempts',
] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

/** The SDK fields both writes share. */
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

/** The members of a CFn `DestinationConfig` that name a destination. */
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

/**
 * The fields a bag declares, as the Put / Update input carries them. A number
 * goes through `Number()` as before (an unquoted or quoted template value).
 */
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

/**
 * The Update fields: what the desired bag declares, plus an empty
 * `Destination` for each `DestinationConfig` member the previous side named
 * and the desired `DestinationConfig` drops while it still declares one —
 * the clear a full-replace Put applied before, and what `cdkd drift --revert`
 * needs for a member added out of band. A `DestinationConfig` removed whole
 * sends nothing, so AWS keeps it, as CloudFormation does.
 */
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

/** Whether `fields` carries anything for AWS to write. */
export function hasFields(fields: ConfigFields): boolean {
  return CONFIG_KEYS.some((key) => fields[key] !== undefined);
}

/** A snapshot field as Put sends it; `null` = unusable, `undefined` = unset. */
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

/**
 * The declared fields plus, for each field the desired bag omits, the
 * snapshot's value (a field the snapshot lacks stays unset), or the fields no
 * usable reading covers: every one with no snapshot, else each redacted or
 * malformed one.
 */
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

/**
 * On a rollback revert: the full Put input fields that put back what AWS held
 * after the restored record's deploy, or `undefined` to write through Update.
 *
 * `undefined` when this is no revert, when the failed record declared nothing
 * the restored one omits (the failed deploy left those fields as they were),
 * and — with a warning — when there is no snapshot or a field's snapshot
 * value is unusable.
 */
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
 * A rollback revert onto a MOVED function (the forward update Put the config
 * onto a function replaced in the same deploy, go-to-k/cdkd#4118): the
 * restored function's configuration is the one the failed deploy never
 * touched, and it can hold fields earlier removals kept live, which the
 * record does not name. So the write is the whole snapshot, or nothing (with
 * a warning) when no usable snapshot covers it — never the record's declared
 * fields alone, which would clear the kept ones.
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
