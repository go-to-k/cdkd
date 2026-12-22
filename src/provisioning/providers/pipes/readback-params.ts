import type { PipeSourceParameters, PipeTargetParameters } from '@aws-sdk/client-pipes';
import { parseCfnTimestamp } from '../../../utils/cfn-timestamp.js';
import { UPDATABLE_SOURCE_MEMBERS, asRecord } from './shared.js';

const TIMESTAMP_PATH = ['SourceParameters', 'KinesisStreamParameters', 'StartingPositionTimestamp'];

function copied(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : copied(item)));
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) {
    if (member !== undefined) out[key] = copied(member);
  }
  return out;
}

function plain(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  return asRecord(copied(value));
}

export function sourceParametersFromSdk(
  value: PipeSourceParameters | undefined
): Record<string, unknown> | undefined {
  return plain(value);
}

function pascal(item: unknown, keys: readonly string[]): unknown {
  const r = asRecord(item);
  if (!r) return item;
  const out: Record<string, unknown> = { ...r };
  for (const key of keys) {
    if (out[key] === undefined) continue;
    out[key.charAt(0).toUpperCase() + key.slice(1)] = out[key];
    delete out[key];
  }
  return out;
}

function pascalList(
  holder: Record<string, unknown>,
  listKey: string,
  keys: readonly string[]
): void {
  const list = holder[listKey];
  if (Array.isArray(list)) holder[listKey] = list.map((item) => pascal(item, keys));
}

export function targetParametersFromSdk(
  value: PipeTargetParameters | undefined
): Record<string, unknown> | undefined {
  const target = plain(value);
  const ecs = asRecord(target?.['EcsTaskParameters']);
  if (!target || !ecs) return target;
  const out: Record<string, unknown> = { ...ecs };
  const network = asRecord(out['NetworkConfiguration']);
  if (network) out['NetworkConfiguration'] = pascal(network, ['awsvpcConfiguration']);
  pascalList(out, 'CapacityProviderStrategy', ['capacityProvider', 'weight', 'base']);
  pascalList(out, 'PlacementConstraints', ['type', 'expression']);
  pascalList(out, 'PlacementStrategy', ['type', 'field']);
  const overrides = asRecord(out['Overrides']);
  if (overrides) {
    const o: Record<string, unknown> = { ...overrides };
    if (Array.isArray(o['ContainerOverrides'])) {
      o['ContainerOverrides'] = (o['ContainerOverrides'] as unknown[]).map((item) => {
        const c = asRecord(item);
        if (!c) return item;
        const container: Record<string, unknown> = { ...c };
        pascalList(container, 'Environment', ['name', 'value']);
        pascalList(container, 'EnvironmentFiles', ['type', 'value']);
        pascalList(container, 'ResourceRequirements', ['type', 'value']);
        return container;
      });
    }
    if (asRecord(o['EphemeralStorage']))
      o['EphemeralStorage'] = pascal(o['EphemeralStorage'], ['sizeInGiB']);
    pascalList(o, 'InferenceAcceleratorOverrides', ['deviceName', 'deviceType']);
    out['Overrides'] = o;
  }
  return { ...target, EcsTaskParameters: out };
}

export function canonicalPipeTimestamps(bag: Record<string, unknown>): Record<string, unknown> {
  const source = asRecord(bag[TIMESTAMP_PATH[0]!]);
  const kinesis = asRecord(source?.[TIMESTAMP_PATH[1]!]);
  const value = kinesis?.[TIMESTAMP_PATH[2]!];
  if (typeof value !== 'string') return bag;
  const parsed = parseCfnTimestamp(value);
  if (Number.isNaN(parsed.getTime())) return bag;
  const iso = parsed.toISOString();
  if (iso === value) return bag;
  return {
    ...bag,
    SourceParameters: {
      ...source,
      KinesisStreamParameters: { ...kinesis, StartingPositionTimestamp: iso },
    },
  };
}

/**
 * UpdatePipe cannot take create-only source members and the update conversion drops them, so a
 * revert must refuse them.
 */
export function createOnlySourceChanges(desired: unknown, previous: unknown): string[] {
  const side = (bag: unknown) =>
    asRecord(
      canonicalPipeTimestamps({ SourceParameters: asRecord(bag) ?? {} })['SourceParameters']
    ) ?? {};
  const next = side(desired);
  const prev = side(previous);
  const same = (a: unknown, b: unknown) => {
    const norm = (v: unknown) =>
      Array.isArray(v) && v.every((x) => typeof x === 'string') ? [...v].sort() : v;
    return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
  };
  const changed: string[] = [];
  for (const [block, updatable] of UPDATABLE_SOURCE_MEMBERS) {
    const d = asRecord(next[block]);
    if (!d) continue;
    const p = asRecord(prev[block]) ?? {};
    for (const [member, value] of Object.entries(d)) {
      if (value === undefined || updatable.has(member)) continue;
      if (!same(value, p[member])) changed.push(`SourceParameters.${block}.${member}`);
    }
  }
  return changed;
}

export const PIPE_UNORDERED_PATHS: readonly string[] = [
  'SourceParameters.SelfManagedKafkaParameters.AdditionalBootstrapServers',
  'SourceParameters.SelfManagedKafkaParameters.Vpc.SecurityGroup',
  'SourceParameters.SelfManagedKafkaParameters.Vpc.Subnets',
  'TargetParameters.EcsTaskParameters.NetworkConfiguration.AwsvpcConfiguration.SecurityGroups',
  'TargetParameters.EcsTaskParameters.NetworkConfiguration.AwsvpcConfiguration.Subnets',
];
