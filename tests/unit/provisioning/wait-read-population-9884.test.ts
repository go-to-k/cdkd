/**
 * go-to-k/cdkd#9884: a throttled status read ended the wait after an accepted create or update, so
 * the deploy failed although AWS was still working.
 *
 * Derived from the registered providers: every function `create()` or `update()` reaches that
 * sleeps, polls, or loops over one that does is classed here. A new one fails until it is classed;
 * a second wait inside a function already classed is not seen.
 */
import ts from 'typescript-v6';
import { beforeAll, describe, expect, it } from 'vite-plus/test';
import { reachedWaits, type Fn } from './_provider-wait-walk.js';

/** The read helpers of `status-read-again.ts`, or a helper built on the same predicates. */
const READS_AGAIN =
  /\b(reads\s*\.next|readsStatusAgain|isTransientReadFailure|isTransientServerError|isTransientRead|isTransientFsxError|\w+ForPoll)\(/;

const CLASSES = {
  /** Reads the status again on a transient failure, within its own limit. */
  rereads: [
    'cloud-control/connection-connectivity.ts#clearConnectionConnectivity',
    'cloud-control/ec2-instance-restart.ts#waitWhile',
    'cloud-control/lattice-draining-targets.ts#awaitTargetsDrained',
    'cloud-control/redshift-system-tables.ts#updatePublishing',
    'cloud-control/sc-provisioned-product-tags.ts#applyProvisionedProductTags',
    'cloud-control/service-api-update.ts#waitForEnd',
    'delete-gone-wait.ts#waitForGoneAfterDelete',
    'dynamodb-index-busy-delete.ts#waitForIndexesSettled',
    'final-snapshot/in-flight-delete.ts#statusShowsDelete',
    'providers/acm-certificate/wait.ts#waitForCertificateIssued',
    'providers/appsync/schema-wait.ts#waitForSchemaCreation',
    'providers/asg/delete.ts#waitForGroupDeleted',
    'providers/connect-instance-provider.ts#waitForInstance',
    'providers/db-instance-modify-retry.ts#modifyDbInstanceWhenAvailable',
    'providers/docdb/cluster-delete.ts#detachFromGlobalCluster',
    'providers/docdb/wait.ts#waitForClusterAvailable',
    'providers/docdb/wait.ts#waitForClusterPortApplied',
    'providers/docdb/wait.ts#waitForInstanceAvailable',
    'providers/docdb/wait.ts#waitForMemberAfterClusterChange',
    'providers/docdb/wait.ts#waitForSecurityGroupsApplied',
    'providers/dynamodb-globaltable/create-support.ts#waitForVectorIndexesSettled',
    'providers/dynamodb-globaltable/replica-ops.ts#waitForGlobalTableSettled',
    'providers/dynamodb-globaltable/replica-protection.ts#waitForReplicaProtectionSettled',
    'providers/dynamodb-globaltable/waits.ts#waitForReplicaActive',
    'providers/dynamodb-globaltable/waits.ts#waitForReplicaGone',
    'providers/dynamodb-globaltable/waits.ts#waitForTableActive',
    'providers/dynamodb-globaltable/waits.ts#waitForTableActiveAfterUpdate',
    'providers/dynamodb-settle-waits.ts#pollUntilSettled',
    'providers/dynamodb-table/kinesis.ts#waitForKinesisDestinationSettled',
    'providers/dynamodb-table/waits.ts#waitForTableActive',
    'providers/dynamodb-table/waits.ts#waitForTableActiveAfterUpdate',
    'providers/dynamodb-table/waits.ts#waitForTableAndIndexesActive',
    'providers/dynamodb-table/waits.ts#waitForTableSseSettled',
    'providers/ec2-transit-gateway-metering-policy-provider.ts#waitForAvailable',
    'providers/ec2-vpc-endpoint-provider.ts#waitForSettled',
    'providers/ec2/gateway-attachment.ts#waitForVpnGatewayAttachment',
    'providers/ec2/instance-apply.ts#waitForInstanceState',
    'providers/ec2/instance-lifecycle.ts#applyInstanceProfileChange',
    'providers/ec2/instance-lifecycle.ts#waitForVolumeAttachment',
    'providers/ec2/instance-settle-wait.ts#pollUntilSettled',
    'providers/ec2/nat-gateway.ts#pollNatGateway',
    'providers/ec2/sg-max-rules.ts#waitForSecurityGroupMaxRules',
    'providers/ec2/subnet-attributes.ts#waitForSubnetIpv6Association',
    'providers/ec2/subnet.ts#createSubnet',
    'providers/ecs/cluster-attachments.ts#waitForClusterAttachments',
    'providers/ecs/cluster-attachments.ts#waitForClusterSettled',
    'providers/ecs/cluster-attachments.ts#waitForOwnCapacityProviderPut',
    'providers/ecs/service-create.ts#settleService',
    'providers/ecs/service-create.ts#waitSteady',
    'providers/efs/file-system-create.ts#waitForFileSystemAvailable',
    'providers/efs/mount-target.ts#waitForMountTargetAvailable',
    'providers/efs/settle-waits.ts#pollUntilSettled',
    'providers/elasticache/cache-cluster.ts#waitForClusterAvailable',
    'providers/emr-cluster/delete.ts#waitForClusterReady',
    'providers/emr-cluster/delete.ts#waitForClusterTerminated',
    'providers/emr-instance-fleet-config/wait.ts#waitForFleetReady',
    'providers/emr-instance-group-config-provider.ts#waitForGroupReady',
    'providers/emr-instance-group-config/scaling-policy-wait.ts#waitForAutoScalingPolicySettled',
    'providers/eventbridge-archive-provider.ts#pollUntilSettled',
    'providers/firehose/core.ts#waitForActive',
    'providers/firehose/encryption.ts#waitForEncryption',
    'providers/fsx-filesystem/aliases.ts#waitForAliases',
    'providers/fsx-filesystem/aliases.ts#waitForNoAdministrativeAction',
    'providers/fsx-filesystem/lifecycle.ts#waitForFileSystemAvailable',
    'providers/fsx-filesystem/lifecycle.ts#waitForUpdateActionComplete',
    'providers/gamelift-game-server-group-provider.ts#waitForActive',
    'providers/kinesis-streamconsumer-provider.ts#waitForConsumerActive',
    'providers/kinesis/client.ts#waitForStreamActive',
    'providers/lakeformation-data-lake-settings-provider.ts#converge',
    'providers/lakeformation-data-lake-settings-provider.ts#undo',
    'providers/lambda-eventsource/settle-wait.ts#waitForMappingSettled',
    'providers/lambda-function/create.ts#waitForLatestPublishedSettled',
    'providers/lambda-function/delete.ts#waitForFunctionGone',
    'providers/lambda-microvm-image-provider.ts#waitForTerminalState',
    'providers/lambda-network-connector-provider.ts#waitForSettled',
    'providers/lambda-web-function-endpoint-provider.ts#waitForSettled',
    'providers/lambda-web-function-revision-provider.ts#waitForActive',
    'providers/lambda-web-function-revision-provider.ts#waitForGone',
    'providers/neptune/waits.ts#pollUntilSettled',
    'providers/neptune/waits.ts#waitForClusterAvailable',
    'providers/neptune/waits.ts#waitForInstanceAvailable',
    'providers/neptune/waits.ts#waitForMemberAfterSecurityGroupChange',
    'providers/neptune/waits.ts#waitForSecurityGroupsApplied',
    'providers/pipes/settle.ts#waitForSettled',
    'providers/rds-dbproxy-endpoint-provider.ts#create',
    'providers/rds-dbproxy-endpoint-provider.ts#waitForAvailableAfterModify',
    'providers/rds-dbproxy-targetgroup/settle-wait.ts#waitForProxyTargetsAvailable',
    'providers/rds-dbproxy/create.ts#create',
    'providers/rds-dbproxy/update.ts#waitForAvailableAfterModify',
    'providers/rds/cluster-delete.ts#detachFromGlobalCluster',
    'providers/rds/waits.ts#waitForClusterAvailable',
    'providers/rds/waits.ts#waitForClusterPortApplied',
    'providers/rds/waits.ts#waitForClusterState',
    'providers/rds/waits.ts#waitForInstanceAvailable',
    'providers/rds/waits.ts#waitForInstanceState',
    'providers/rds/waits.ts#waitForMemberAfterClusterChange',
    'providers/rds/waits.ts#waitForSecurityGroupsApplied',
    'providers/route53/change-wait.ts#waitForRoute53ChangeInsync',
    'providers/route53/hosted-zone-delete.ts#waitForAcceleratedRecoveryMutable',
    'providers/s3-bucket/apply-core.ts#waitForMetadataTables',
    'providers/servicediscovery/core.ts#pollOperation',
    'providers/ssm-document-provider.ts#waitForActive',
    'providers/wait-condition-provider.ts#waitForSignals',
  ],
  /** The SDK waiter polls again on any read error. */
  sdkWaiter: [
    'providers/custom-resource/dispatch.ts#waitForBackingLambdaReady',
    'providers/custom-resource/lambda-waiter.ts#waitForLambdaFunctionActive',
    'providers/custom-resource/recycle.ts#waitForBackingFunctionUpdated',
    'providers/ec2/instance-create.ts#createInstance',
    'providers/ec2/nat-gateway.ts#createNatGateway',
    'providers/elbv2/load-balancer.ts#createLoadBalancer',
    'providers/lambda-function/create.ts#create',
    'providers/lambda-function/update.ts#waitForFunctionActive',
    'providers/lambda-function/update.ts#waitForFunctionUpdated',
  ],
  /**
   * Reads under another rule: its own handling keeps a throttled read from failing the accepted
   * write, or the read comes before the write or decides about a refused one.
   */
  ownRule: [
    'cloud-control/canary-remnant.ts#deleteWhileItIsOurs',
    'cloud-control/canary-remnant.ts#pollForFreeName',
    'cloud-control/codedeploy-alias-update.ts#settleGroup',
    'cloud-control/codedeploy-alias-update.ts#waitForDeployment',
    'cloud-control/create-slot.ts#untilNoneCreating',
    'cloud-control/eni-secondary-addresses.ts#applyUnappliedSecondaryAddresses',
    'cloud-control/failed-create-recovery.ts#recoverFailedCreateIdentifier',
    'cloud-control/feature-group-second-call.ts#settleSecondCallRefusal',
    'cloud-control/late-apply-settle.ts#confirmLateApplyRevert',
    'cloud-control/managed-stack-settle.ts#confirmManagedStackAfterCreate',
    'cloud-control/nat-clear.ts#confirmNatClear',
    'cloud-control/service-api-update.ts#sendOneByOne',
    'cloud-control/wait.ts#waitForOperation',
    'ec2-volume-delete.ts#deleteEc2VolumeDirect',
    'ipam-pool-cidr-release.ts#waitForLingeringIpamAllocations',
    'providers/agentcore-runtime/wait.ts#waitForRuntimeReady',
    'providers/asg-provider.ts#waitForTargetGroupArnsConvergence',
    'providers/asg/instance-refresh.ts#runInstanceRefresh',
    'providers/asg/instance-refresh.ts#settleActiveRefresh',
    'providers/asg/instance-refresh.ts#waitForInService',
    'providers/cloudfront-distribution/delete.ts#waitForDistributionStable',
    'providers/connect-instance-provider.ts#deleteInstanceConfirmed',
    'providers/custom-resource/dispatch.ts#waitForReferencedLambdasActive',
    'providers/custom-resource/response.ts#pollS3Response',
    'providers/dynamodb-globaltable/autoscaling.ts#deregisterRemovedReplicaScalableTargets',
    'providers/dynamodb-globaltable/replica-ops.ts#waitForKinesisDisableSettled',
    'providers/dynamodb-globaltable/replica-ops.ts#waitForRegionalCopyReleased',
    'providers/dynamodb-globaltable/replica-settings.ts#applyReplicaIndexInsights',
    'providers/dynamodb-globaltable/scalable-target-regions.ts#registeredTargets',
    'providers/dynamodb-globaltable/scalable-target-regions.ts#settleRegionalTargets',
    'providers/dynamodb-globaltable/waits.ts#readReplicaTableRetired',
    'providers/dynamodb-table/kinesis.ts#waitForKinesisDisableSettled',
    'providers/ec2/instance-create.ts#ensureIamInstanceProfileAssociated',
    'providers/ec2/instance-lifecycle.ts#waitForFailedLaunchTerminated',
    'providers/ec2/security-group.ts#describeSecurityGroupBestEffort',
    'providers/ec2/subnet-attributes.ts#updateSubnetIpv6CidrBlock',
    'providers/ec2/subnet-attributes.ts#waitForSubnetAttribute',
    'providers/ecs/service-create.ts#drainingNameWait',
    'providers/ecs/unassumed-roles.ts#unassumedRolesOf',
    'providers/elbv2/load-balancer.ts#waitForCapacityReservationProvisioned',
    'providers/glue/crawler.ts#stopCrawlerAndWait',
    'providers/glue/trigger.ts#waitForTriggerDeactivated',
    'providers/iam-role/delete.ts#settledInstanceProfiles',
    'providers/rds/instance-revert-wait.ts#waitForRevertReadback',
    'providers/s3-bucket/adopt.ts#listOwnedBucket',
    'providers/scheduler-schedule/shared.ts#creationDateBestEffort',
  ],
  /** No status read in its loop: it paces, sends a refused call again, or leaves the wait to a function classed above. */
  noStatusRead: [
    '../deployment/retry.ts#withResourcePolicyPrincipalRetry',
    '../utils/apigateway-pacing.ts#withApiGatewayPacing',
    'cloud-control/codedeploy-alias-update.ts#createDeployment',
    'cloud-control/companion-read-deadline.ts#withReadDeadline',
    'cloud-control/copied-nested-tags.ts#reconcileCopiedNestedTagsAfterCcCreate',
    'cloud-control/create-slot.ts#withCreateInterval',
    'cloud-control/create-slot.ts#withCreateSlot',
    'cloud-control/create.ts#create',
    'cloud-control/create.ts#createInIdLogScope',
    'cloud-control/create.ts#deleteRemnantOnceSettled',
    'cloud-control/create.ts#removeFailedCanary',
    'cloud-control/datasync-secret-move.ts#resendWhileSecretNameHeld',
    'cloud-control/datasync-secret-move.ts#waitOrStop',
    'cloud-control/delete-companions.ts#captureDeleteCompanions',
    'cloud-control/delete-false-not-found.ts#confirmDeleteNotFound',
    'cloud-control/delete-ipam-release.ts#awaitIpamPoolCidrRelease',
    'cloud-control/delete.ts#deleteThroughCloudControl',
    'cloud-control/ec2-instance-arming.ts#gatedUpdateInIdLogScope',
    'cloud-control/handler-settle.ts#waitUnlessInterrupted',
    'cloud-control/handler-token-retry.ts#retryHandlerToken',
    'cloud-control/late-apply-settle.ts#confirmedUpdate',
    'cloud-control/read.ts#sendRetryingThrottles',
    'cloud-control/service-api-update.ts#applyServiceUpdate',
    'cloud-control/staging-propagation-resend.ts#stagingPropagationWait',
    'cloud-control/update-conflict-resend.ts#resendUpdateOnConflict',
    'cloud-control/update-conflict-resend.ts#updateWithConflictResend',
    'cloud-control/update.ts#applyUpdateInIdLogScope',
    'cloud-control/update.ts#sendOps',
    'cloud-control/update.ts#submit',
    'cloud-control/update.ts#submitHeld',
    'cloud-control/update.ts#submitOnce',
    'cloud-control/wait.ts#pause',
    'describe-type.ts#scheduleDescribeType',
    'dynamodb-index-busy-delete.ts#deleteTableWithIndexBusyRetry',
    'dynamodb-tag-conflict.ts#sendAfterTableTags',
    'dynamodb-ttl.ts#sendTtlWaitingOutRateLimit',
    'iam-propagation-settle.ts#deferIamPropagationSettle',
    'keyed-line.ts#untilSettled',
    'lambda-policy-turn.ts#inLambdaPolicyTurn',
    'lambda-policy-turn.ts#sendPolicyChange',
    'lambda-policy-turn.ts#waitBehind',
    'providers/agentcore-runtime-provider.ts#sendCreateTagCall',
    'providers/agentcore-runtime-provider.ts#settledStatus',
    'providers/agentcore-runtime-provider.ts#waitDeps',
    'providers/agentcore-runtime/create-tags.ts#sendCreateTagCallWithRetry',
    'providers/apigateway/account.ts#updateAccountWithRetry',
    'providers/apigateway/rest-api-endpoint-change.ts#sendRestApiPatch',
    'providers/apigateway/rest-api.ts#updateRestApi',
    'providers/asg/instance-refresh.ts#start',
    'providers/cloudwatch-alarm-provider.ts#sendWithThrottleRetry',
    'providers/codebuild/create.ts#createWebhookOnNewProject',
    'providers/connect-instance-provider.ts#createInstance',
    'providers/connect-instance-provider.ts#retryWait',
    'providers/connect-instance-provider.ts#updateAttribute',
    'providers/custom-resource/create-update.ts#resolveSyntheticStackId',
    'providers/custom-resource/invoke-retry.ts#generateResponseURL',
    'providers/custom-resource/invoke-retry.ts#invokeCustomResourceWithRetry',
    'providers/docdb/cluster-create.ts#send',
    'providers/docdb/cluster-create.ts#sendRestoreFollowUp',
    'providers/docdb/cluster-delete.ts#backOff',
    'providers/docdb/cluster-update.ts#updateDBCluster',
    'providers/docdb/instance.ts#updateDBInstance',
    'providers/dynamodb-globaltable/autoscaling.ts#applyAutoScalingDiff',
    'providers/dynamodb-globaltable/replica-ops.ts#retrySettlingRefusal',
    'providers/dynamodb-globaltable/replica-protection.ts#addReplica',
    'providers/ec2-vpn-gateway-route-propagation-provider.ts#create',
    'providers/ec2-vpn-gateway-route-propagation-provider.ts#enable',
    'providers/ec2-vpn-gateway-route-propagation-provider.ts#update',
    'providers/ec2/gateway-attachment.ts#detachVpcGateway',
    'providers/ec2/igw-eip.ts#createEip',
    'providers/ec2/instance-apply.ts#pause',
    'providers/ec2/instance-create.ts#pause',
    'providers/ec2/instance-lifecycle.ts#pause',
    'providers/ec2/instance-ssm.ts#createInstanceSsmAssociation',
    'providers/ec2/sg-ingress-create.ts#sendAuthorizeIngress',
    'providers/ec2/subnet-attributes.ts#applySubnetPrivateDnsOptions',
    'providers/ec2/tags-errors.ts#whileLaunchedInstanceNotVisible',
    'providers/ecs/cluster-attachments.ts#sendWhenAttachmentsSettle',
    'providers/ecs/service-update.ts#liveControllerIsCodeDeploy',
    'providers/efs/access-point.ts#createOrAdoptAccessPoint',
    'providers/efs/core.ts#retryOnTransientControlPlane',
    'providers/elbv2/core.ts#waitForLambdaTargetsActive',
    'providers/elbv2/listener.ts#createListener',
    'providers/elbv2/listener.ts#updateListener',
    'providers/firehose/core.ts#describeBeforeDeadline',
    'providers/fsx-filesystem/aliases.ts#sendAliasCall',
    'providers/lambda-function/create.ts#applyPostCreateConfig',
    'providers/lightsail-alarm-provider.ts#send',
    'providers/lightsail-alarm-provider.ts#take',
    'providers/neptune/cluster-create.ts#send',
    'providers/neptune/cluster-create.ts#sendRestoreFollowUp',
    'providers/neptune/cluster-update.ts#applyClusterRoles',
    'providers/neptune/cluster-update.ts#updateDBCluster',
    'providers/neptune/cluster-update.ts#whenAvailable',
    'providers/neptune/instance.ts#updateDBInstance',
    'providers/rds-dbproxy/shared.ts#pauseBeforeNextPoll',
    'providers/rds/associated-roles.ts#applyAssociatedRoles',
    'providers/rds/associated-roles.ts#whenAvailable',
    'providers/rds/calls.ts#sendHttpEndpointChange',
    'providers/rds/calls.ts#sendReplicationCall',
    'providers/rds/cluster-delete.ts#backOff',
    'providers/rds/cluster-restore.ts#sendRestoreFollowUp',
    'providers/rds/cluster-update.ts#updateDBCluster',
    'providers/rds/instance-create.ts#createReadReplicaWhenSourceAvailable',
    'providers/rds/instance-create.ts#modifyReplicaAfterCreate',
    'providers/rds/instance-update.ts#updateDBInstance',
    'providers/rds/waits.ts#rebootForPendingParameterGroup',
    'providers/route53/hosted-zone.ts#createHostedZone',
    'providers/route53/zone-config.ts#syncVPCAssociations',
    'providers/s3-bucket-policy-provider.ts#decideOnExistingPolicy',
    'providers/s3-bucket/adopt.ts#boundedIdentity',
    'providers/s3-bucket/adopt.ts#probeBucketRegion',
    'providers/s3-bucket/update-delete.ts#resourceIdentity',
    'providers/servicediscovery/service.ts#createService',
    'providers/servicediscovery/service.ts#updateService',
    'providers/sns-topic/unsubscribe-before-delete.ts#unsubscribeTopicSubscriptions',
    'recorded-identity.ts#assertRecordedIdentity',
  ],
} as const;

/** Runs a nested deploy with its own engine, not one AWS write. */
const OWN_DEPLOY = new Set(['AWS::CloudFormation::Stack']);
const UNREGISTERED = {
  CloudControlProvider: 'cloud-control-provider.ts',
  CustomResourceProvider: 'providers/custom-resource-provider.ts',
};

/** `new DescribeX/GetX/ListXCommand` sent from a loop of `fn` itself. */
function readsInLoop(fn: Fn): string[] {
  const found: string[] = [];
  const visit = (n: ts.Node, looped: boolean): void => {
    if (looped && ts.isNewExpression(n) && /^(Describe|Get|List)\w+Command$/.test(n.expression.getText())) {
      found.push(n.expression.getText());
    }
    const inner = looped || ts.isIterationStatement(n, false);
    ts.forEachChild(n, (child) => visit(child, inner));
  };
  visit(fn.body, false);
  return found;
}

describe('waits of a create or an update (go-to-k/cdkd#9884)', () => {
  const reached = new Map<string, Fn>();

  beforeAll(() => {
    for (const r of reachedWaits(['create', 'update'], OWN_DEPLOY, UNREGISTERED).values()) {
      for (const [key, fn] of [...r.waits, ...r.loops]) reached.set(key, fn);
    }
  }, 180_000);

  it('classes every wait once, and lists no wait that is gone', () => {
    expect(reached.size).toBeGreaterThan(250);
    expect(Object.values(CLASSES).flat().sort()).toEqual([...reached.keys()].sort());
  });

  it('a wait classed as reading again does so', () => {
    const bare = CLASSES.rereads.filter((key) => !READS_AGAIN.test(reached.get(key)!.getText()));
    expect(bare).toEqual([]);
  });

  it('a wait classed as an SDK waiter calls one', () => {
    const bare = CLASSES.sdkWaiter.filter(
      (key) => !/\bwaitUntil[A-Z]\w+\(/.test(reached.get(key)!.getText())
    );
    expect(bare).toEqual([]);
  });

  it('a function classed as reading no status sends no read from its loop', () => {
    const reading = CLASSES.noStatusRead
      .map((key) => [key, ...readsInLoop(reached.get(key)!)])
      .filter((row) => row.length > 1);
    expect(reading).toEqual([]);
  });
});
