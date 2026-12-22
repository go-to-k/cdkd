import type { DeleteOrderingResource, ImplicitDeleteEdge } from './implicit-delete-deps.js';

const BAND_FUNCTION = /\bANOMALY_DETECTION_BAND\s*\(/i;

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
 * Band alarms are deleted before any detector: CloudWatch re-creates a deleted model when a band
 * alarm is evaluated without one.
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
