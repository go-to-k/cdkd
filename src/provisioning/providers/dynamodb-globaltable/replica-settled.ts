import { coerceCfnBoolean } from '../../config-shape.js';
import { asRecord } from './capacity.js';
import { isReplicaDriftDefault } from './replica-shape.js';

const DEFAULT_RECOVERY_PERIOD_DAYS = 35;

/**
 * `Replicas` without what the read adds or never reports, for the sent-value check: AWS fills in
 * defaults the template leaves out, and a per-replica index entry carrying only its `IndexName`
 * is never read back. Applied to both sides; any other member still decides.
 */
export function canonicalizeReplicasForUnsettled(
  properties: Record<string, unknown>
): Record<string, unknown> {
  const replicas = properties['Replicas'];
  if (!Array.isArray(replicas)) return properties;
  return { ...properties, Replicas: replicas.map(withoutReadArtifacts) };
}

function withoutReadArtifacts(entry: unknown): unknown {
  const replica = asRecord(entry);
  if (replica === undefined) return entry;
  const out: Record<string, unknown> = { ...replica };
  const pitr = asRecord(out['PointInTimeRecoverySpecification']);
  if (pitr?.['RecoveryPeriodInDays'] === DEFAULT_RECOVERY_PERIOD_DAYS) {
    const { RecoveryPeriodInDays: _default, ...rest } = pitr;
    out['PointInTimeRecoverySpecification'] = rest;
  }
  for (const member of Object.keys(out)) {
    if (isReplicaDriftDefault(member, withBooleans(out[member]))) delete out[member];
  }
  const indexes = out['GlobalSecondaryIndexes'];
  if (Array.isArray(indexes)) {
    const kept = indexes.filter((index) => {
      const record = asRecord(index);
      return !(
        record !== undefined &&
        typeof record['IndexName'] === 'string' &&
        Object.keys(record).every((key) => key === 'IndexName' || record[key] === undefined)
      );
    });
    if (kept.length > 0) out['GlobalSecondaryIndexes'] = kept;
    else delete out['GlobalSecondaryIndexes'];
  }
  return out;
}

/** A String parameter sends a boolean as text, which AWS applies as the boolean. */
function withBooleans(value: unknown): unknown {
  const record = asRecord(value);
  if (record === undefined) return coerceCfnBoolean(value) ?? value;
  return Object.fromEntries(
    Object.entries(record).map(([key, member]) => [key, coerceCfnBoolean(member) ?? member])
  );
}
