import type { DBInstance, DBInstanceStatusInfo } from '@aws-sdk/client-rds';
import { definedAttributes, stringifyIfAssigned } from '../../attribute-map.js';

export interface DbInstanceAttributeRead {
  readonly settled: boolean;
}

/**
 * Attributes replace the record on update. Absent values stay absent; transient ones need a
 * settled read of an available instance.
 */
export function dbInstanceAttributes(
  instance: DBInstance | undefined,
  read: DbInstanceAttributeRead
): Record<string, unknown> {
  const transient = read.settled && instance?.DBInstanceStatus === 'available';
  const described = instance !== undefined;
  return definedAttributes({
    'Endpoint.Address': instance?.Endpoint?.Address,
    'Endpoint.Port': stringifyIfAssigned(instance?.Endpoint?.Port),
    'Endpoint.HostedZoneId': instance?.Endpoint?.HostedZoneId,
    Arn: instance?.DBInstanceArn,
    DbiResourceId: instance?.DbiResourceId,
    'MasterUserSecret.SecretArn': instance?.MasterUserSecret?.SecretArn,
    'ListenerEndpoint.Address': instance?.ListenerEndpoint?.Address,
    'ListenerEndpoint.Port': stringifyIfAssigned(instance?.ListenerEndpoint?.Port),
    'ListenerEndpoint.HostedZoneId': instance?.ListenerEndpoint?.HostedZoneId,
    'CertificateDetails.CAIdentifier': instance?.CertificateDetails?.CAIdentifier,
    'CertificateDetails.ValidTill': javaInstantText(instance?.CertificateDetails?.ValidTill),
    InstanceCreateTime: javaInstantText(instance?.InstanceCreateTime),
    LatestRestorableTime: javaInstantText(instance?.LatestRestorableTime),
    AutomaticRestartTime: javaInstantText(instance?.AutomaticRestartTime),
    ResumeFullAutomationModeTime: javaInstantText(instance?.ResumeFullAutomationModeTime),
    SecondaryAvailabilityZone: instance?.SecondaryAvailabilityZone,
    IsStorageConfigUpgradeAvailable: instance?.IsStorageConfigUpgradeAvailable,
    ReadReplicaDBInstanceIdentifiers: described
      ? [...(instance.ReadReplicaDBInstanceIdentifiers ?? [])]
      : undefined,
    ReadReplicaDBClusterIdentifiers: described
      ? [...(instance.ReadReplicaDBClusterIdentifiers ?? [])]
      : undefined,
    StatusInfos: described ? (instance.StatusInfos ?? []).map(statusInfo) : undefined,
    DBInstanceStatus: transient ? instance?.DBInstanceStatus : undefined,
    PercentProgress: transient ? instance?.PercentProgress : undefined,
    StorageOperationStatus: transient ? instance?.StorageOperationStatus : undefined,
    StorageOperationPercentProgress: transient
      ? instance?.StorageOperationPercentProgress
      : undefined,
  });
}

function statusInfo(info: DBInstanceStatusInfo): Record<string, unknown> {
  return definedAttributes({
    StatusType: info.StatusType,
    Normal: info.Normal,
    Status: info.Status,
    Message: info.Message,
  });
}

/** Matches CloudFormation's Java Instant.toString(): the fraction appears only when non-zero. */
function javaInstantText(value: Date | undefined): string | undefined {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return undefined;
  return value.toISOString().replace('.000Z', 'Z');
}
