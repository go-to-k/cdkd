import type { PipeSourceParameters, PipeTargetParameters } from '@aws-sdk/client-pipes';
import { parseCfnTimestamp } from '../../../utils/cfn-timestamp.js';
import { UPDATABLE_SOURCE_MEMBERS, asRecord } from './shared.js';

/**
 * go-to-k/cdkd#8448: the drift read-back of a pipe's `SourceParameters` and
 * `TargetParameters`. The CFn schema makes both write-only (Cloud Control's
 * read handler returns neither), but `DescribePipe` returns each in the
 * `CreatePipe` shape, AWS defaults filled (measured us-east-1 2026-12-17: an
 * SQS source declaring nothing read `{ SqsQueueParameters: { BatchSize: 10 } }`,
 * an SQS target `{}`; a declared filter pattern and `InputTemplate` read back
 * verbatim; a Kinesis source its `StartingPosition` and timestamp). A default
 * the template does not declare is compared only on an observed baseline,
 * which holds it too: a template baseline compares the declared members alone.
 * A baseline captured before #8448 lacks both top-level keys, and drift
 * compares only the top-level keys a baseline holds, so it reports neither
 * until the next capture, and a revert's desired side keeps what AWS holds.
 */

const TIMESTAMP_PATH = ['SourceParameters', 'KinesisStreamParameters', 'StartingPositionTimestamp'];

/** A deep copy in JSON's shape: a `Date` becomes its ISO string, an `undefined` member drops. */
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

/**
 * `DescribePipe`'s `SourceParameters` in the CFn shape. The only divergence
 * from the create shape is Kinesis `StartingPositionTimestamp`, a `Date` the
 * read renders as its ISO string ({@link canonicalPipeTimestamps} compares it).
 */
export function sourceParametersFromSdk(
  value: PipeSourceParameters | undefined
): Record<string, unknown> | undefined {
  return plain(value);
}

/** The camelCase SDK members of `EcsTaskParameters` -> CFn's PascalCase (the reverse of `toSdkTargetParameters`). */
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

/** `DescribePipe`'s `TargetParameters` in the CFn shape: only `EcsTaskParameters` is spelled differently. */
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

/**
 * `bag` with a Kinesis `StartingPositionTimestamp` that parses rendered as
 * its ISO string, for both drift sides and the unsettled proof: a template's
 * `2026-12-01T00:00:00Z` and the read's `2026-12-01T00:00:00.000Z` are one
 * instant. An unparseable value is left as it is. Returns `bag` by identity
 * when nothing changes; never mutates it.
 */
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
 * go-to-k/cdkd#8448: the create-only `SourceParameters` members (each block's
 * members `UpdatePipe` cannot take, `StartingPosition`, `TopicName`,
 * `QueueName`, ...) whose `desired` value differs from `previous`, as
 * `SourceParameters.<block>.<member>`. A member `desired` leaves out asks for
 * no change. Drift reports such a member now that the read returns it, and
 * `toUpdateSourceParameters` would drop it from the update, so a revert
 * refuses it rather than send an update that cannot apply it. Timestamps
 * compare as instants, string lists as sets.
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

/** go-to-k/cdkd#8448: lists drift compares as sets (AWS keeps the order sent, measured; the order means nothing). */
export const PIPE_UNORDERED_PATHS: readonly string[] = [
  'SourceParameters.SelfManagedKafkaParameters.AdditionalBootstrapServers',
  'SourceParameters.SelfManagedKafkaParameters.Vpc.SecurityGroup',
  'SourceParameters.SelfManagedKafkaParameters.Vpc.Subnets',
  'TargetParameters.EcsTaskParameters.NetworkConfiguration.AwsvpcConfiguration.SecurityGroups',
  'TargetParameters.EcsTaskParameters.NetworkConfiguration.AwsvpcConfiguration.Subnets',
];
