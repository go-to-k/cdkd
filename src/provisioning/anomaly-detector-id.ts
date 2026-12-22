export const ANOMALY_DETECTOR_TYPE = 'AWS::CloudWatch::AnomalyDetector';

export const ANOMALY_DETECTOR_ID_ATTRIBUTES: readonly string[] = ['AnomalyDetectorId', 'Id'];

const AWS_ASSIGNED_ID = /^[0-9A-F]{32}-/;

/**
 * Old records hold the metric descriptor under these attributes; read it as absent, unless the
 * physical id is the AWS id.
 */
export function isLegacyAnomalyDetectorIdAttribute(
  resourceType: string,
  attributeName: string,
  storedValue: unknown,
  physicalId: unknown
): boolean {
  return (
    resourceType === ANOMALY_DETECTOR_TYPE &&
    ANOMALY_DETECTOR_ID_ATTRIBUTES.includes(attributeName) &&
    typeof storedValue === 'string' &&
    storedValue === physicalId &&
    !AWS_ASSIGNED_ID.test(storedValue)
  );
}
