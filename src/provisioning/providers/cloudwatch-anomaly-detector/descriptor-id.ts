import type {
  AnomalyDetector,
  Dimension,
  SingleMetricAnomalyDetector,
} from '@aws-sdk/client-cloudwatch';
import { createHash } from 'node:crypto';

/**
 * Derive the deterministic physical id from the metric descriptor.
 *
 * Single-metric detectors get a readable composite
 * (`<Namespace>:<MetricName>:<Stat>[:<Name=Value,...>]`, dimensions sorted by
 * name so template ordering does not change the id); metric-math detectors
 * get a content hash of their query set (`math:<sha256-16>`). Descriptor
 * fields are all createOnly, so the id never changes across in-place updates.
 */
export function derivePhysicalId(properties: Record<string, unknown>): string {
  const single = properties['SingleMetricAnomalyDetector'] as
    | SingleMetricAnomalyDetector
    | undefined;
  const namespace = (single?.Namespace ?? properties['Namespace']) as string | undefined;
  const metricName = (single?.MetricName ?? properties['MetricName']) as string | undefined;
  const stat = (single?.Stat ?? properties['Stat']) as string | undefined;
  const dimensions = (single?.Dimensions ?? properties['Dimensions']) as Dimension[] | undefined;

  if (namespace !== undefined || metricName !== undefined) {
    const dims = (dimensions ?? [])
      .map((d) => `${d.Name}=${d.Value}`)
      .sort()
      .join(',');
    // AccountId (cross-account single-metric detectors) is part of the AWS
    // identity — without it two detectors differing only in source account
    // would collide on physical id, and an AccountId-only replacement would
    // trip the deploy engine's same-id create-first guard.
    const account = single?.AccountId !== undefined ? `${single.AccountId}:` : '';
    const base = `${account}${namespace ?? ''}:${metricName ?? ''}:${stat ?? ''}`;
    return dims.length > 0 ? `${base}:${dims}` : base;
  }

  const math = properties['MetricMathAnomalyDetector'];
  const digest = createHash('sha256')
    .update(JSON.stringify(math ?? {}))
    .digest('hex')
    .slice(0, 16);
  return `math:${digest}`;
}

/** A live detector's single-metric descriptor, from either of the shapes AWS reports. */
export function liveSingle(d: AnomalyDetector): SingleMetricAnomalyDetector {
  return (
    d.SingleMetricAnomalyDetector ?? {
      Namespace: d.Namespace,
      MetricName: d.MetricName,
      Stat: d.Stat,
      Dimensions: d.Dimensions,
    }
  );
}

/**
 * How a live detector matches a cdkd physical id (go-to-k/cdkd#8604):
 * `exact` when the id re-derived from the live descriptor is the id;
 * `own-account` when they differ only by a leading 12-digit account segment
 * one side lacks (AWS may list an own-account detector with or without
 * `AccountId`, and a record may declare its own account or not). That is the
 * record's detector only when the account is the caller's, which the caller
 * checks: a monitoring account's cross-account detector on the same metric is
 * another detector. A metric-math id (a hash of the TEMPLATE's query set,
 * which the live read does not reproduce) never matches.
 */
export type LiveIdMatch = { kind: 'exact' } | { kind: 'own-account'; account: string };

export function liveDetectorIdMatch(
  d: AnomalyDetector,
  physicalId: string
): LiveIdMatch | undefined {
  if (d.MetricMathAnomalyDetector !== undefined) return undefined;
  const single = liveSingle(d);
  if (single.Namespace === undefined && single.MetricName === undefined) return undefined;
  if (derivePhysicalId({ SingleMetricAnomalyDetector: single }) === physicalId) {
    return { kind: 'exact' };
  }
  const { AccountId: liveAccount, ...withoutAccount } = single;
  const bare = derivePhysicalId({ SingleMetricAnomalyDetector: withoutAccount });
  if (liveAccount === undefined) {
    return /^\d{12}:/.test(physicalId) && physicalId.slice(13) === bare
      ? { kind: 'own-account', account: physicalId.slice(0, 12) }
      : undefined;
  }
  return bare === physicalId ? { kind: 'own-account', account: liveAccount } : undefined;
}
