/**
 * The AWS-assigned id of an `AWS::CloudWatch::AnomalyDetector` (go-to-k/cdkd#8604).
 *
 * CloudFormation's `Ref` and `Fn::GetAtt AnomalyDetectorId` return the id
 * `PutAnomalyDetector` answers (`<hash>-<Stat>-<period>-<...>`). cdkd's physical
 * id stays the metric descriptor its SDK provider addresses the detector by,
 * so the AWS id is recorded as the `AnomalyDetectorId` attribute (and `Id`, the
 * name the registry published it under for a while, kept for templates that
 * read it).
 *
 * A record written before #8604 holds the DESCRIPTOR under both names. Such a
 * value is never the AWS id (the descriptor is a cdkd spelling), so it is
 * read as absent: the resolver's stale-attribute heal re-reads the detector
 * (one `DescribeAnomalyDetectors`, only for a record something references)
 * and records the AWS id.
 *
 * Import-free, so the resolver, the export guard and the deploy healer all read it.
 */

export const ANOMALY_DETECTOR_TYPE = 'AWS::CloudWatch::AnomalyDetector';

/** The attribute names that answer the AWS id: `AnomalyDetectorId`, and `Id` for compatibility. */
export const ANOMALY_DETECTOR_ID_ATTRIBUTES: readonly string[] = ['AnomalyDetectorId', 'Id'];

/**
 * The shape of the id AWS assigns (measured, #8604): 32 upper-case hex digits,
 * then `-<Stat>-<period>-<...>`. A cdkd descriptor never has it.
 */
const AWS_ASSIGNED_ID = /^[0-9A-F]{32}-/;

/**
 * Is `storedValue` a pre-#8604 record's descriptor copy under an id attribute
 * of an AnomalyDetector, so it must be read as ABSENT? Such a record's physical
 * id is the descriptor, and it recorded that under both names. A record whose
 * physical id IS the AWS id (`cdkd import --migrate-from-cloudformation`
 * records CloudFormation's) holds the right value and is not one.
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
