import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { CreateContext } from '../../../types/resource.js';
import type { RDSProvider } from '../rds-provider.js';
import { desiredLogExports } from './instance-members.js';
import {
  clusterSizeValue,
  malformedInstanceClass,
  backtrackWindowValue,
  localWriteForwardingFlag,
  globalWriteForwardingFlag,
  httpEndpointFlag,
  retentionPeriodValue,
  usableAvailabilityZones,
} from './cluster-members.js';
import { refuseUnknownSourceRegion } from './read-replica.js';
import {
  readableGlobalClusterId,
  recordedGlobalClusterIdentifier,
  replicationSourceOf,
} from './shared.js';
import { expressConfigurationFlag } from './express-writer.js';
import { clusterNetworkingCombinationRefusal, networkingFlag } from './cluster-networking.js';
import { readClusterRestore } from './cluster-restore.js';
import { generatedNameFor } from '../../resource-name.js';
import { storedName } from '../../stored-name.js';
import { refuseRestoreFromItself } from '../../restore-source-guard.js';

/**
 * Must make no AWS call: a destroy-then-create replacement runs it before deleting the old
 * cluster.
 */
export function clusterCreatePreflight(
  this: RDSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
) {
  const replaying = context?.replayingState === true;
  const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  let httpEndpoint = httpEndpointFlag(properties['EnableHttpEndpoint']);
  if (httpEndpoint === 'malformed') {
    if (!replaying) {
      throw markNonRetryable(
        new ProvisioningError(
          `${resourceType} ${logicalId}: EnableHttpEndpoint must be true or false`,
          resourceType,
          logicalId
        )
      );
    }
    this.logger.warn(
      safeMsg`DBCluster ${logicalId}: the replayed EnableHttpEndpoint is not true or false; the cluster is created with the Data API off`
    );
    httpEndpoint = undefined;
  }
  const retentionSkipped =
    retentionPeriodValue(properties['PerformanceInsightsRetentionPeriod']) === 'malformed';
  if (retentionSkipped) {
    if (!replaying) {
      throw markNonRetryable(
        new ProvisioningError(
          `${resourceType} ${logicalId}: PerformanceInsightsRetentionPeriod must be a whole number of days`,
          resourceType,
          logicalId
        )
      );
    }
    this.logger.warn(
      safeMsg`DBCluster ${logicalId}: the replayed PerformanceInsightsRetentionPeriod is not a whole number of days; the cluster is created with AWS's default retention`
    );
  }
  const backtrackSkipped = backtrackWindowValue(properties['BacktrackWindow']) === 'malformed';
  const forwardingSkipped =
    localWriteForwardingFlag(properties['EnableLocalWriteForwarding']) === 'malformed';
  const globalForwardingSkipped =
    globalWriteForwardingFlag(properties['EnableGlobalWriteForwarding']) === 'malformed';
  const vpcNetworkingSkipped = networkingFlag(properties['EnableVPCNetworking']) === 'malformed';
  const gatewaySkipped = networkingFlag(properties['EnableInternetAccessGateway']) === 'malformed';
  const networkingSkipped = vpcNetworkingSkipped || gatewaySkipped;
  const rawAvailabilityZones = properties['AvailabilityZones'];
  const availabilityZonesSkipped = !usableAvailabilityZones(rawAvailabilityZones);
  const availabilityZones =
    rawAvailabilityZones != null && !availabilityZonesSkipped
      ? (rawAvailabilityZones as string[])
      : undefined;
  const globalClusterSkipped = !readableGlobalClusterId(properties['GlobalClusterIdentifier']);
  const globalClusterId = globalClusterSkipped
    ? undefined
    : recordedGlobalClusterIdentifier(properties);
  // SourceRegion is validated but never sent: CloudFormation's handler also keeps it off the wire,
  // using it only to presign the URL.
  refuseUnknownSourceRegion(properties, resourceType, logicalId, replaying, (message) =>
    this.logger.warn(message)
  );
  const expressFlag = expressConfigurationFlag(properties['WithExpressConfiguration']);
  const expressSkipped = expressFlag === 'malformed';
  const networkingRefusal = replaying
    ? undefined
    : clusterNetworkingCombinationRefusal(properties, logicalId);
  if (networkingRefusal !== undefined) {
    throw markNonRetryable(new ProvisioningError(networkingRefusal, resourceType, logicalId));
  }
  const restore = readClusterRestore(properties, resourceType, logicalId);
  const express = expressFlag === true && restore === undefined;
  const replicationSourceSkipped =
    restore === undefined && !readableGlobalClusterId(properties['ReplicationSourceIdentifier']);
  const replicationSource =
    restore === undefined && !replicationSourceSkipped
      ? replicationSourceOf(properties)
      : undefined;
  const classSkipped = malformedInstanceClass(properties['DBClusterInstanceClass']);
  const allocatedSkipped = clusterSizeValue(properties['AllocatedStorage']) === 'malformed';
  const iopsSkipped = clusterSizeValue(properties['Iops']) === 'malformed';
  const instanceParamsSkipped = malformedInstanceClass(properties['DBInstanceParameterGroupName']);
  for (const [skipped, key, expected, created] of [
    [backtrackSkipped, 'BacktrackWindow', 'a whole number of seconds', 'backtracking off'],
    [forwardingSkipped, 'EnableLocalWriteForwarding', 'true or false', 'write forwarding off'],
    [
      globalForwardingSkipped,
      'EnableGlobalWriteForwarding',
      'true or false',
      'global write forwarding off',
    ],
    [
      replicationSourceSkipped,
      'ReplicationSourceIdentifier',
      'a string',
      'no replication source (not a read replica)',
    ],
    [globalClusterSkipped, 'GlobalClusterIdentifier', 'a string', 'no global cluster'],
    [expressSkipped, 'WithExpressConfiguration', 'true or false', 'no express configuration'],
    [vpcNetworkingSkipped, 'EnableVPCNetworking', 'true or false', "RDS's default networking"],
    [gatewaySkipped, 'EnableInternetAccessGateway', 'true or false', "RDS's default gateway"],
    [classSkipped, 'DBClusterInstanceClass', 'a string', 'no instance class sent'],
    [allocatedSkipped, 'AllocatedStorage', 'a whole number of GiB', 'no storage size sent'],
    [iopsSkipped, 'Iops', 'a whole number', 'no IOPS sent'],
    [
      instanceParamsSkipped,
      'DBInstanceParameterGroupName',
      'a string',
      'none (CreateDBCluster takes none), and the record drops it',
    ],
    [
      availabilityZonesSkipped,
      'AvailabilityZones',
      'a list of Availability Zone names',
      'the Availability Zones RDS picks',
    ],
  ] as const) {
    if (!skipped) continue;
    if (!replaying) {
      throw markNonRetryable(
        new ProvisioningError(
          `${resourceType} ${logicalId}: ${key} must be ${expected}`,
          resourceType,
          logicalId
        )
      );
    }
    this.logger.warn(
      safeMsg`DBCluster ${logicalId}: the replayed ${key} is not ${expected}; the cluster is created with ${created}`
    );
  }
  const roles = this.desiredAssociatedRoles(
    properties,
    resourceType,
    logicalId,
    undefined,
    replaying
  );
  const skippedKeys = [
    ...(roles === 'skipped' ? ['AssociatedRoles'] : []),
    ...(properties['EnableHttpEndpoint'] != null && httpEndpoint === undefined
      ? ['EnableHttpEndpoint']
      : []),
    ...(retentionSkipped ? ['PerformanceInsightsRetentionPeriod'] : []),
    ...(backtrackSkipped ? ['BacktrackWindow'] : []),
    ...(forwardingSkipped ? ['EnableLocalWriteForwarding'] : []),
    ...(globalForwardingSkipped ? ['EnableGlobalWriteForwarding'] : []),
    ...(replicationSourceSkipped ? ['ReplicationSourceIdentifier'] : []),
    ...(availabilityZonesSkipped ? ['AvailabilityZones'] : []),
    ...(globalClusterSkipped ? ['GlobalClusterIdentifier'] : []),
    ...(expressSkipped ? ['WithExpressConfiguration'] : []),
    ...(networkingSkipped ? ['EnableVPCNetworking', 'EnableInternetAccessGateway'] : []),
    ...(classSkipped ? ['DBClusterInstanceClass'] : []),
    ...(allocatedSkipped ? ['AllocatedStorage'] : []),
    ...(iopsSkipped ? ['Iops'] : []),
    ...(instanceParamsSkipped ? ['DBInstanceParameterGroupName'] : []),
  ];
  const effectiveProperties =
    skippedKeys.length > 0
      ? Object.fromEntries(Object.entries(properties).filter(([key]) => !skippedKeys.includes(key)))
      : undefined;
  const logExports = desiredLogExports(properties, resourceType, logicalId);
  const dbClusterIdentifier = storedName(
    'AWS::RDS::DBCluster',
    (properties['DBClusterIdentifier'] as string | undefined) ||
      generatedNameFor('AWS::RDS::DBCluster', logicalId, { properties })
  );
  if (
    restore !== undefined &&
    !(
      restore.kind === 'point-in-time' &&
      restore.source.by === 'identifier' &&
      /^arn:/i.test(restore.source.value)
    )
  ) {
    refuseRestoreFromItself(resourceType, properties, dbClusterIdentifier, logicalId, {});
  }
  return {
    tags,
    httpEndpoint,
    availabilityZones,
    globalClusterId,
    expressFlag,
    expressSkipped,
    restore,
    express,
    replicationSource,
    roles,
    effectiveProperties,
    logExports,
    dbClusterIdentifier,
  };
}
