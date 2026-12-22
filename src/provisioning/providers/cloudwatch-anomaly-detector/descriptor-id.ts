import type {
  AnomalyDetector,
  Dimension,
  SingleMetricAnomalyDetector,
} from '@aws-sdk/client-cloudwatch';
import { createHash } from 'node:crypto';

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
    // AccountId is part of the identity: without it, detectors differing only in source account
    // collide.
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
 * `own-account`: AWS may list with or without `AccountId`, so the caller must check the account.
 * Metric-math ids never match.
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
