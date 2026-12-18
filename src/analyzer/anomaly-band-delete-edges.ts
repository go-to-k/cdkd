import type { DeleteOrderingResource, ImplicitDeleteEdge } from './implicit-delete-deps.js';

const BAND_FUNCTION = /\bANOMALY_DETECTION_BAND\s*\(/i;

/**
 * Whether an `AWS::CloudWatch::Alarm` bag alarms on an anomaly detection
 * band: a `ThresholdMetricId` (CloudWatch accepts it only for a band
 * threshold), or a `Metrics` entry whose `Expression` calls
 * `ANOMALY_DETECTION_BAND`. The `Expression` arm backs `ThresholdMetricId`
 * up; an expression that is still an intrinsic object is not matched.
 */
function alarmsOnBand(bag: Record<string, unknown> | undefined): boolean {
  if (!bag) return false;
  const threshold: unknown = bag['ThresholdMetricId'];
  if (typeof threshold === 'string' && threshold !== '') return true;
  const metrics: unknown = bag['Metrics'];
  if (!Array.isArray(metrics)) return false;
  return metrics.some((metric: unknown) => {
    if (typeof metric !== 'object' || metric === null) return false;
    const expression: unknown = (metric as Record<string, unknown>)['Expression'];
    return typeof expression === 'string' && BAND_FUNCTION.test(expression);
  });
}

/**
 * An alarm on an anomaly detection band is deleted BEFORE every
 * `AWS::CloudWatch::AnomalyDetector` deleted with it (go-to-k/cdkd#8608).
 * CloudWatch creates the model a band alarm needs when the alarm is
 * evaluated while no detector exists, so a detector deleted first comes
 * back minutes later, untracked, after the destroy reported it gone. The
 * alarm names the detector by metric, never by `Ref`, so no recorded edge
 * orders the two.
 *
 * Every band alarm goes before every detector, without matching the metric:
 * a detector's delete never needs an alarm, so the over-approximation costs
 * only parallelism, and a metric-math detector or a resolved dimension
 * cannot be missed.
 */
export function anomalyBandDeleteEdges(
  resources: Record<string, DeleteOrderingResource>,
  adder: { add(first: string, then: string): void; edges: ImplicitDeleteEdge[] }
): ImplicitDeleteEdge[] {
  const alarms: string[] = [];
  const detectors: string[] = [];
  for (const [id, resource] of Object.entries(resources)) {
    if (typeof resource !== 'object' || resource === null) continue;
    if (resource.resourceType === 'AWS::CloudWatch::AnomalyDetector') {
      detectors.push(id);
    } else if (
      resource.resourceType === 'AWS::CloudWatch::Alarm' &&
      (alarmsOnBand(resource.properties) || alarmsOnBand(resource.observedProperties))
    ) {
      alarms.push(id);
    }
  }
  for (const alarm of alarms) {
    for (const detector of detectors) adder.add(alarm, detector);
  }
  return adder.edges;
}
