import type { InstanceAttributeType } from '@aws-sdk/client-connect';
import { coerceCfnBoolean } from '../config-shape.js';

/**
 * Every member of the CFn `Attributes` block (the schema's
 * `additionalProperties: false` definition) and the `InstanceAttributeType`
 * `UpdateInstanceAttribute` / `DescribeInstanceAttribute` take for it.
 */
export const CONNECT_INSTANCE_ATTRIBUTE_TYPES: Readonly<Record<string, InstanceAttributeType>> = {
  InboundCalls: 'INBOUND_CALLS',
  OutboundCalls: 'OUTBOUND_CALLS',
  ContactflowLogs: 'CONTACTFLOW_LOGS',
  ContactLens: 'CONTACT_LENS',
  AutoResolveBestVoices: 'AUTO_RESOLVE_BEST_VOICES',
  UseCustomTTSVoices: 'USE_CUSTOM_TTS_VOICES',
  EarlyMedia: 'EARLY_MEDIA',
  MultiPartyConference: 'MULTI_PARTY_CONFERENCE',
  HighVolumeOutBound: 'HIGH_VOLUME_OUTBOUND',
  EnhancedContactMonitoring: 'ENHANCED_CONTACT_MONITORING',
  EnhancedChatMonitoring: 'ENHANCED_CHAT_MONITORING',
  MultiPartyChatConference: 'MULTI_PARTY_CHAT_CONFERENCE',
  MessageStreaming: 'MESSAGE_STREAMING',
  AutoMuteAgentOnHold: 'AUTO_MUTE_AGENT_ON_HOLD',
};

/**
 * The attributes a new instance turns on by itself while it is still
 * CREATION_IN_PROGRESS, after it already accepts writes (measured, us-east-1,
 * go-to-k/cdkd#6912: readable about 16-20 s after `CreateInstance`, these in
 * two batches at about 33 s and 38 s, ACTIVE at about 56 s). A `false` written
 * before its default lands is overwritten, so a create that declares one of
 * these `false` writes the other `Attributes` members only once every one of
 * these reads `true`, or the instance is ACTIVE (a region or account whose
 * defaults differ falls back to that). A `true`, or a member outside this
 * list, written at readiness stays (measured: `ContactflowLogs`,
 * `ContactLens` and `EarlyMedia` `true` kept; `AutoResolveBestVoices` `false`
 * overwritten). Only a default-mode create reads the members back once
 * ACTIVE: under `--no-wait`, a region whose late defaults reach a member
 * outside this list would leave that member's `false` overwritten.
 */
export const CONNECT_INSTANCE_ASYNC_DEFAULTS: readonly InstanceAttributeType[] = [
  'MESSAGE_STREAMING',
  'MULTI_PARTY_CHAT_CONFERENCE',
  'MULTI_PARTY_CONFERENCE',
  'AUTO_RESOLVE_BEST_VOICES',
  'CONTACT_LENS',
  'EARLY_MEDIA',
  'ENHANCED_CHAT_MONITORING',
  'ENHANCED_CONTACT_MONITORING',
];

/** The two `Attributes` members `CreateInstance` itself takes; the rest go through `UpdateInstanceAttribute`. */
export const CREATE_CALL_ATTRIBUTES = new Set(['InboundCalls', 'OutboundCalls']);

/** One `Attributes` read: the usable members, and the names of any that are not booleans. */
export interface AttributesRead {
  values: Map<string, boolean>;
  malformed: string[];
  unknown: string[];
  container: 'absent' | 'object' | 'malformed';
}

/** Read an `Attributes` block into booleans, by member name. */
export function readAttributes(value: unknown): AttributesRead {
  const read: AttributesRead = {
    values: new Map(),
    malformed: [],
    unknown: [],
    container: 'object',
  };
  if (value === undefined || value === null) return { ...read, container: 'absent' };
  if (typeof value !== 'object' || Array.isArray(value)) return { ...read, container: 'malformed' };
  for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
    if (!Object.hasOwn(CONNECT_INSTANCE_ATTRIBUTE_TYPES, key)) {
      read.unknown.push(key);
      continue;
    }
    if (member === undefined || member === null) continue;
    const flag = coerceCfnBoolean(member);
    if (flag === undefined) read.malformed.push(key);
    else read.values.set(key, flag);
  }
  return read;
}

/** The CFn `Attributes` block of a `ListInstanceAttributes` answer. */
export function attributesFromList(
  list: ReadonlyArray<{ AttributeType?: string | undefined; Value?: string | undefined }>
): Record<string, boolean> {
  const byType = new Map(list.map((a) => [a.AttributeType, a.Value]));
  const out: Record<string, boolean> = {};
  for (const [key, type] of Object.entries(CONNECT_INSTANCE_ATTRIBUTE_TYPES)) {
    const flag = coerceCfnBoolean(byType.get(type));
    if (flag !== undefined) out[key] = flag;
  }
  return out;
}

/** What a rollback revert hands {@link removedAttributeResets}; `undefined` on every other caller. */
export interface AttributesReplay {
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
}

/**
 * The writes an update owes for every member the previous record declared
 * and the desired block no longer does (go-to-k/cdkd#7901).
 *
 * - A TEMPLATE update writes `false`: CloudFormation does (measured,
 *   us-east-1: `ContactflowLogs`, `UseCustomTTSVoices` and `ContactLens` each
 *   removed while the block stayed), whatever the instance's own default.
 * - A rollback revert (`replay` set) runs the diff BACKWARD: the member is one
 *   the FAILED deploy added, and the restored record never declared it, so
 *   `false` says nothing about what AWS held before. It puts back what the
 *   restored record's `observedProperties` read (`readCurrentState` emits
 *   every member AWS reports), unless that is the value the failed deploy
 *   declared. With no usable reading it sends nothing and names the members
 *   in `warn`: `replayingState` alone never licenses turning a feature off.
 */
export function removedAttributeResets(
  previous: ReadonlyMap<string, boolean>,
  desired: ReadonlyMap<string, boolean>,
  replay: AttributesReplay | undefined,
  warn: (keys: string[]) => void
): Array<[string, boolean]> {
  const removed = [...previous.keys()].filter((key) => !desired.has(key));
  if (replay === undefined) return removed.map((key) => [key, false]);
  const snapshot = replay.restoredObservedProperties?.['Attributes'];
  const observed =
    snapshot !== null && typeof snapshot === 'object' && !Array.isArray(snapshot)
      ? (snapshot as Record<string, unknown>)
      : {};
  const writes: Array<[string, boolean]> = [];
  const unknown: string[] = [];
  for (const key of removed) {
    const value = Object.hasOwn(observed, key) ? observed[key] : undefined;
    if (typeof value !== 'boolean') unknown.push(key);
    else if (value !== previous.get(key)) writes.push([key, value]);
  }
  if (unknown.length > 0) warn(unknown);
  return writes;
}

/**
 * On an update retrying `Attributes` an earlier failed update left unsettled
 * (go-to-k/cdkd#5380): the members that failed attempt WROTE
 * (`UpdateContext.unsettledItems`, recorded by `markAttempted` after each
 * resolved write, #5498) and that neither the record nor the template
 * declares, put back to the record's pre-deploy reading
 * (`UpdateContext.currentRecordObservedProperties`). Neither bag remembers
 * such a write (a member the failed template added, dropped again by this
 * one). A member the attempt never wrote is left alone, whatever the
 * snapshot says: it may have changed out of band since, and CloudFormation
 * never writes a member no template declares. One with no usable reading
 * sends nothing.
 */
export function unsettledUndeclaredRestores(
  previous: ReadonlyMap<string, boolean>,
  desired: ReadonlyMap<string, boolean>,
  attempted: ReadonlySet<string> | undefined,
  currentRecordObserved: Readonly<Record<string, unknown>> | undefined
): Array<[string, boolean]> {
  const snapshot = currentRecordObserved?.['Attributes'];
  if (attempted === undefined) return [];
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return [];
  const writes: Array<[string, boolean]> = [];
  for (const key of Object.keys(CONNECT_INSTANCE_ATTRIBUTE_TYPES)) {
    if (!attempted.has(key) || previous.has(key) || desired.has(key)) continue;
    if (!Object.hasOwn(snapshot, key)) continue;
    const value = (snapshot as Record<string, unknown>)[key];
    if (typeof value === 'boolean') writes.push([key, value]);
  }
  return writes;
}
