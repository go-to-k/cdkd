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
import { refuseRestoreFromItself } from '../../restore-source-guard.js';

/**
 * `createDBCluster()`'s pre-flight: every check it makes on the bag before
 * any AWS call, and the reads the create then uses. It makes no call, so a
 * destroy-then-create replacement runs it BEFORE deleting the old cluster
 * (`refuseCreate`, go-to-k/cdkd#7627). A state replay
 * (`context.replayingState`) leaves a malformed value out with a warning
 * instead, exactly as the create does. The self-restore check
 * (`refuseRestoreFromItself`) runs here, last; only the restore-source read,
 * which calls AWS, stays in the create.
 */
export function clusterCreatePreflight(
  this: RDSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
) {
  const replaying = context?.replayingState === true;
  // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
  const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  // go-to-k/cdkd#5639: the Data API flag, refused before any call when it is
  // not a boolean, as an update refuses it. A rollback re-create from a state
  // record warns and leaves it out (AWS's default: off) instead.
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
  // go-to-k/cdkd#5639: likewise the retention period, which would go out as
  // NaN; a rollback re-create sends none (AWS's default, 7 days).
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
  // go-to-k/cdkd#5639: likewise the backtrack window and the write-forwarding
  // flag; a rollback re-create sends neither (AWS's defaults: both off).
  const backtrackSkipped = backtrackWindowValue(properties['BacktrackWindow']) === 'malformed';
  const forwardingSkipped =
    localWriteForwardingFlag(properties['EnableLocalWriteForwarding']) === 'malformed';
  const globalForwardingSkipped =
    globalWriteForwardingFlag(properties['EnableGlobalWriteForwarding']) === 'malformed';
  // go-to-k/cdkd#8475: likewise the network mode flags; a rollback re-create
  // skips a malformed one, and with it the other (the pair is never split).
  const vpcNetworkingSkipped = networkingFlag(properties['EnableVPCNetworking']) === 'malformed';
  const gatewaySkipped = networkingFlag(properties['EnableInternetAccessGateway']) === 'malformed';
  const networkingSkipped = vpcNetworkingSkipped || gatewaySkipped;
  // go-to-k/cdkd#5639: likewise the Availability Zones, which must be a list
  // of names; a rollback re-create sends none (RDS picks the zones).
  const rawAvailabilityZones = properties['AvailabilityZones'];
  const availabilityZonesSkipped = !usableAvailabilityZones(rawAvailabilityZones);
  const availabilityZones =
    rawAvailabilityZones != null && !availabilityZonesSkipped
      ? (rawAvailabilityZones as string[])
      : undefined;
  // go-to-k/cdkd#5639: likewise a global cluster to join that is not a
  // string; a rollback re-create leaves that one out (a string joins, as on
  // a template create).
  const globalClusterSkipped = !readableGlobalClusterId(properties['GlobalClusterIdentifier']);
  const globalClusterId = globalClusterSkipped
    ? undefined
    : recordedGlobalClusterIdentifier(properties);
  // go-to-k/cdkd#5639: `SourceRegion` is never sent, as for a DB instance
  // (`refuseUnknownSourceRegion`): CloudFormation's handler validates it on
  // every request and otherwise only hands it to the Java SDK, which presigns
  // the same URL from it and keeps it off the wire.
  refuseUnknownSourceRegion(properties, resourceType, logicalId, replaying, (message) =>
    this.logger.warn(message)
  );
  // go-to-k/cdkd#5984: create-only; likewise refused when not a boolean, and
  // a rollback re-create leaves it out (a cluster without express configuration).
  const expressFlag = expressConfigurationFlag(properties['WithExpressConfiguration']);
  const expressSkipped = expressFlag === 'malformed';
  // go-to-k/cdkd#5639: a point-in-time or snapshot restore (`readClusterRestore`),
  // refused before any call where CloudFormation refuses its keys. It creates
  // no express writer: neither restore call has such a member.
  // go-to-k/cdkd#8475: a combination RDS refuses, on a template create only.
  const networkingRefusal = replaying
    ? undefined
    : clusterNetworkingCombinationRefusal(properties, logicalId);
  if (networkingRefusal !== undefined) {
    throw markNonRetryable(new ProvisioningError(networkingRefusal, resourceType, logicalId));
  }
  const restore = readClusterRestore(properties, resourceType, logicalId);
  const express = expressFlag === true && restore === undefined;
  // go-to-k/cdkd#5639: likewise a replication source that is not a string,
  // on a plain create only: neither restore uses the key (`unusedRestoreKeys`
  // warns instead). A string makes the cluster a read replica of that DB
  // instance or cluster (`Translator.createDbClusterRequest`); a cross-region
  // source ARN gets its `PreSignedUrl` from the AWS SDK for JavaScript's RDS
  // middleware, from the ARN's region.
  const replicationSourceSkipped =
    restore === undefined && !readableGlobalClusterId(properties['ReplicationSourceIdentifier']);
  const replicationSource =
    restore === undefined && !replicationSourceSkipped
      ? replicationSourceOf(properties)
      : undefined;
  const classSkipped = malformedInstanceClass(properties['DBClusterInstanceClass']);
  const allocatedSkipped = clusterSizeValue(properties['AllocatedStorage']) === 'malformed';
  const iopsSkipped = clusterSizeValue(properties['Iops']) === 'malformed';
  // go-to-k/cdkd#5639: CreateDBCluster has no DBInstanceParameterGroupName
  // member, so it is never sent; a malformed one is still refused here, as an
  // update refuses it, rather than recorded.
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
    // go-to-k/cdkd#5639: a Multi-AZ DB cluster's instance class, storage
    // size and IOPS.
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
  // go-to-k/cdkd#5639: refused before any call when malformed.
  const roles = this.desiredAssociatedRoles(
    properties,
    resourceType,
    logicalId,
    undefined,
    replaying
  );
  // What the call sent: a record without a skipped key
  // (provider-property-fidelity: a replay-create that skipped drops the key).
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
  const dbClusterIdentifier =
    (properties['DBClusterIdentifier'] as string | undefined) ||
    // go-to-k/cdkd#5984: an express cluster's name leaves room for its writer's.
    generatedNameFor('AWS::RDS::DBCluster', logicalId, { properties });
  // go-to-k/cdkd#5639: a replacement's generated name may be the source's, or
  // its automated snapshot's. Names only, as for DocDB: no account is known
  // here, so a source cluster ARN is left to the engine's guard.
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
