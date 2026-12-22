import type { InstanceAttributeType } from '@aws-sdk/client-connect';
import { coerceCfnBoolean } from '../config-shape.js';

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
 * A new instance turns these on while still creating, overwriting an earlier `false`; write
 * `false`s only once all read true or it is ACTIVE.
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

export const CREATE_CALL_ATTRIBUTES = new Set(['InboundCalls', 'OutboundCalls']);

export interface AttributesRead {
  values: Map<string, boolean>;
  malformed: string[];
  unknown: string[];
  container: 'absent' | 'object' | 'malformed';
}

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

export interface AttributesReplay {
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
}

/**
 * Template updates write false for removed members, as CloudFormation does; a rollback restores
 * the observed value and never assumes false.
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
 * A member that no record, template or attempted write names must stay out, or the update would
 * turn that feature off.
 */
export function projectUnsettledAttributes(
  live: unknown,
  recorded: unknown,
  desired: unknown,
  attempted: ReadonlySet<string> | undefined
): Record<string, unknown> {
  if (live === null || typeof live !== 'object' || Array.isArray(live)) return {};
  const declared = (block: unknown): Set<string> =>
    block !== null && typeof block === 'object' && !Array.isArray(block)
      ? new Set(Object.keys(block))
      : new Set();
  const keep = new Set([...declared(recorded), ...declared(desired), ...(attempted ?? [])]);
  return Object.fromEntries(
    Object.entries(live as Record<string, unknown>).filter(([key]) => keep.has(key))
  );
}

export const INSTANCE_READBACK_KEYS = [
  'Attributes',
  'IdentityManagementType',
  'InstanceAlias',
  'Tags',
] as const;
