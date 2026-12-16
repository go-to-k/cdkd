/**
 * For each SDK-provider type: does its delete leave the resource holding its
 * NAME after the delete call returns, and if so, where `delete()` waits
 * (go-to-k/cdkd#7424).
 *
 * Some services accept a delete and keep the resource, and its name, in a
 * `DELETING` / `DRAINING` state for a while. A same-name create in that window
 * (a redeploy right after `cdkd destroy`, a removal and re-add, a delete-first
 * replacement) is refused with the text a LIVE resource gets, so no retry
 * classifier can tell the two apart. CloudFormation's handlers wait until the
 * resource is gone (#2116, #3872, #7420).
 *
 * Every type in `DELETE_BLOCKER_INVENTORY` (which is bound to the registered
 * SDK providers) has an entry here or is on {@link UNAUDITED_NAME_HOLD_TYPES};
 * `tests/unit/provisioning/delete-name-hold-inventory-7424.test.ts` enforces
 * it, and checks each `held` entry's wait site and unit test exist. Adding a
 * provider means answering for its type.
 *
 * Evidence: an https URL (the API reference or handler source, then detail),
 * or a live measurement saying what was measured. A wait limited to the case
 * that holds the name (a Step Functions state machine with a running
 * execution) is still `held`: the test names that case.
 *
 * Data only; nothing on the deploy or destroy path imports it.
 */

export type NameHoldEntry =
  | {
      /** The delete returns while the name is held; `delete()` waits it out. */
      readonly kind: 'held';
      readonly wait: {
        /** The repo-relative file whose delete path calls the wait. */
        readonly site: string;
        /** An identifier `site` calls outside comments and imports. */
        readonly call: string;
        readonly test: {
          readonly file: string;
          readonly title: string;
          readonly caseLabel?: string;
        };
      };
      readonly evidence: string;
    }
  | {
      /** The name is free when the delete returns. */
      readonly kind: 'released';
      readonly evidence: string;
    }
  | {
      /**
       * The delete leaves the name held briefly, but no reachable path
       * collides with it: `by` names the mechanism that absorbs the window.
       */
      readonly kind: 'covered';
      readonly by: string;
      readonly evidence: string;
    }
  | {
      /** No user-chosen unique name a create could collide on. */
      readonly kind: 'unnamed';
      readonly evidence: string;
    };

const P = 'src/provisioning/providers/';
const T = 'tests/unit/provisioning/';
const API = 'https://docs.aws.amazon.com/';
const MEASURED =
  'measured, us-east-1 (#7424): same-name create right after the delete returned succeeded 3 times in a row';
const NOT_UNIQUE = 'the name is not unique; AWS identifies it by a generated id';

function held(
  evidence: string,
  site: string,
  call: string,
  file: string,
  title: string,
  caseLabel?: string
): NameHoldEntry {
  const test = caseLabel ? { file, title, caseLabel } : { file, title };
  return { kind: 'held', wait: { site, call, test }, evidence };
}
const released = (evidence: string): NameHoldEntry => ({ kind: 'released', evidence });
const unnamed = (evidence: string): NameHoldEntry => ({ kind: 'unnamed', evidence });
const covered = (by: string, evidence: string): NameHoldEntry => ({
  kind: 'covered',
  by,
  evidence,
});
const COOLDOWN_RETRY =
  'NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS (src/deployment/retryable-errors/patterns.ts), retried on an ordinary create and at the delete-then-re-create sites (#2116)';

/** IAM deletes are synchronous; the name is free on return. */
const IAM = released(
  `${API}IAM/latest/APIReference/API_Operations.html (Delete* calls are synchronous)`
);
const FINAL_SNAPSHOT = `${T}final-snapshot-delete-log-4111.test.ts`;
const FINAL_SNAPSHOT_TITLE = 'names the logical id when the wait for the delete times out';
const WEB_FN = `${T}lambda-web-function-providers.test.ts`;
const HOLD_WAITS = `${T}delete-name-hold-waits-7424.test.ts`;
const CLOUD_MAP = held(
  `${API}cloud-map/latest/api/API_DeleteNamespace.html (asynchronous: returns an OperationId; the namespace name stays taken until the operation ends)`,
  `${P}servicediscovery/namespace.ts`,
  'pollOperation',
  HOLD_WAITS,
  'Cloud Map namespace delete resolves only after its DeleteNamespace operation does: %s'
);

export const DELETE_NAME_HOLD: Readonly<Record<string, NameHoldEntry>> = {
  // --- held: delete() waits until gone ---
  'AWS::Lambda::EventSourceMapping': held(
    'measured, us-east-1 (#7424): after DeleteEventSourceMapping returned (state Deleting), the same function and SQS queue were refused ResourceConflictException "already exists" for 7 s and 10 s; the delete waits until GetEventSourceMapping answers not-found, as CloudFormation does, since a mapping in a VPC keeps its network interfaces until then (#7934)',
    `${P}lambda-eventsource/delete.ts`,
    'waitForGoneAfterDelete',
    `${T}lambda-eventsource-delete-gone-wait-7934.test.ts`,
    '$label: resolves only once GetEventSourceMapping answers not-found'
  ),
  'AWS::ECS::Service': held(
    `${API}AmazonECS/latest/APIReference/API_DeleteService.html (the service is DRAINING, then INACTIVE; a same-name create while DRAINING is refused)`,
    `${P}ecs/service-delete.ts`,
    'waitForServiceInactive',
    `${T}ecs-service-delete-inactive-wait-5664.test.ts`,
    'polls DescribeServices after DeleteService until the service is INACTIVE'
  ),
  'AWS::RDS::DBInstance': held(
    `${API}AmazonRDS/latest/APIReference/API_DeleteDBInstance.html (status deleting; the identifier is held until gone)`,
    `${P}rds/instance-delete.ts`,
    'waitForInstanceDeleted',
    FINAL_SNAPSHOT,
    FINAL_SNAPSHOT_TITLE,
    'RDS DBInstance'
  ),
  'AWS::RDS::DBCluster': held(
    `${API}AmazonRDS/latest/APIReference/API_DeleteDBCluster.html (status deleting; the identifier is held until gone)`,
    `${P}rds/cluster-delete.ts`,
    'waitForClusterDeleted',
    FINAL_SNAPSHOT,
    FINAL_SNAPSHOT_TITLE,
    'RDS DBCluster'
  ),
  'AWS::RDS::DBProxy': held(
    `${API}AmazonRDS/latest/APIReference/API_DeleteDBProxy.html (returns the proxy in status deleting; the name is held until gone)`,
    `${P}rds-dbproxy/delete.ts`,
    'waitForDBProxyDeleteGone',
    `${T}rds-dbproxy-delete-wait-6522.test.ts`,
    'returns once the read reports the resource gone',
    'DBProxy delete'
  ),
  'AWS::RDS::DBProxyEndpoint': held(
    `${API}AmazonRDS/latest/APIReference/API_DeleteDBProxyEndpoint.html (returns the endpoint in status deleting; the name is held until gone)`,
    `${P}rds-dbproxy-endpoint-provider.ts`,
    'waitForDBProxyDeleteGone',
    `${T}rds-dbproxy-delete-wait-6522.test.ts`,
    'returns once the read reports the resource gone',
    'DBProxyEndpoint delete'
  ),
  'AWS::DocDB::DBCluster': held(
    `${API}documentdb/latest/developerguide/API_DeleteDBCluster.html (status deleting; the identifier is held until gone)`,
    `${P}docdb/cluster-delete.ts`,
    'waitForClusterDeleted',
    FINAL_SNAPSHOT,
    FINAL_SNAPSHOT_TITLE,
    'DocDB DBCluster'
  ),
  'AWS::DocDB::DBInstance': held(
    `${API}documentdb/latest/developerguide/API_DeleteDBInstance.html (status deleting; the identifier is held until gone)`,
    `${P}docdb/instance.ts`,
    'waitForInstanceDeleted',
    HOLD_WAITS,
    'DocDB DBInstance delete resolves only after waitForInstanceDeleted does'
  ),
  'AWS::Neptune::DBCluster': held(
    `${API}neptune/latest/apiref/API_DeleteDBCluster.html (status deleting; the identifier is held until gone)`,
    `${P}neptune/cluster-delete.ts`,
    'waitForClusterDeleted',
    FINAL_SNAPSHOT,
    FINAL_SNAPSHOT_TITLE,
    'Neptune DBCluster'
  ),
  'AWS::Neptune::DBInstance': held(
    `${API}neptune/latest/apiref/API_DeleteDBInstance.html (status deleting; the identifier is held until gone)`,
    `${P}neptune/instance.ts`,
    'waitForInstanceDeleted',
    HOLD_WAITS,
    'Neptune DBInstance delete resolves only after waitForInstanceDeleted does'
  ),
  'AWS::ElastiCache::CacheCluster': held(
    `${API}AmazonElastiCache/latest/APIReference/API_DeleteCacheCluster.html (status deleting; the cluster id is held until gone)`,
    `${P}elasticache/cache-cluster.ts`,
    'waitForClusterDeleted',
    `${T}elasticache-provider-delete-wait-4029.test.ts`,
    'waits the Cloud Control DELETE floor, not ten minutes'
  ),
  'AWS::AutoScaling::AutoScalingGroup': held(
    `${API}autoscaling/ec2/APIReference/API_DeleteAutoScalingGroup.html (asynchronous: the group reads "Delete in progress" until gone, holding its name)`,
    `${P}asg/delete.ts`,
    'waitForGroupDeleted',
    HOLD_WAITS,
    'AutoScalingGroup delete resolves only after waitForGroupDeleted does'
  ),
  'AWS::Kinesis::Stream': held(
    `${API}kinesis/latest/APIReference/API_DeleteStream.html (DELETING holds the name; a same-name create gets ResourceInUseException, #3872)`,
    `${P}kinesis/delete.ts`,
    'waitForGoneAfterDelete',
    `${T}providers/kinesis-provider.test.ts`,
    'waits through DELETING until DescribeStreamSummary reports the stream gone'
  ),
  'AWS::Kinesis::StreamConsumer': held(
    `${API}kinesis/latest/APIReference/API_DeregisterStreamConsumer.html (DELETING holds the consumer name on its stream, #7420)`,
    `${P}kinesis-streamconsumer-provider.ts`,
    'waitForGoneAfterDelete',
    `${T}kinesis-streamconsumer-delete-wait-7420.test.ts`,
    'returns only after DescribeStreamConsumer reports it gone'
  ),
  'AWS::KinesisFirehose::DeliveryStream': held(
    `${API}firehose/latest/APIReference/API_DeleteDeliveryStream.html (DELETING holds the name, #3872)`,
    `${P}firehose/delete.ts`,
    'waitForGoneAfterDelete',
    `${T}providers/firehose-provider.test.ts`,
    'waits through DELETING until DescribeDeliveryStream reports the stream gone'
  ),
  'AWS::DynamoDB::Table': held(
    `${API}amazondynamodb/latest/APIReference/API_DeleteTable.html (DELETING holds the table name)`,
    `${P}dynamodb-table/delete.ts`,
    'waitForGoneAfterDelete',
    `${T}dynamodb-table-delete-gone-wait-5514.test.ts`,
    'resolves only once DescribeTable reports the table gone, so a same-name create finds the name free'
  ),
  'AWS::DynamoDB::GlobalTable': held(
    `${API}amazondynamodb/latest/APIReference/API_DeleteTable.html (DELETING holds the table name in every replica region)`,
    `${P}dynamodb-globaltable/delete.ts`,
    'waitForTableGone',
    `${T}dynamodb-globaltable-provider-roundtrip.test.ts`,
    'waits until the eu-west-1 copy reads ResourceNotFound, not only DELETING'
  ),
  'AWS::EC2::VPCEndpoint': held(
    `${API}vpc/latest/privatelink/interface-endpoints.html (with private DNS, one endpoint per VPC owns the service's DNS name; a deleting endpoint still holds it and its network interfaces)`,
    `${P}ec2-vpc-endpoint-provider.ts`,
    'waitForGoneAfterDelete',
    `${T}ec2-vpc-endpoint-provider.test.ts`,
    'deletes, then waits until the endpoint is gone'
  ),
  'AWS::Pipes::Pipe': held(
    `${API}eventbridge/latest/pipes-reference/API_DeletePipe.html (returns CurrentState DELETING; the name is held until gone)`,
    `${P}pipes/delete.ts`,
    'waitForGoneAfterDelete',
    `${T}providers/pipes-provider.test.ts`,
    'waits until the DELETING pipe is gone, since it still holds its name'
  ),
  'AWS::BedrockAgentCore::Runtime': held(
    `${API}bedrock-agentcore-control/latest/APIReference/API_DeleteAgentRuntime.html (returns status DELETING; the name is held until gone, #7132)`,
    `${P}agentcore-runtime-provider.ts`,
    'waitForRuntimeGoneAfterDelete',
    `${T}agentcore-runtime-wait.test.ts`,
    'waits after the delete until the runtime is gone, which holds its name while DELETING (go-to-k/cdkd#7132)'
  ),
  'AWS::S3Tables::Table': held(
    `${API}AmazonS3/latest/API/API_s3TableBuckets_DeleteTable.html (the table stays listed under its name after DeleteTable returns, #6749)`,
    `${P}s3-tables/table.ts`,
    'waitForGoneAfterDelete',
    `${T}s3-tables-vectors-refuse-nonempty-6749.test.ts`,
    'own children listed for several polls after their delete, then gone: the destroy order succeeds with no refusal'
  ),
  'AWS::S3Tables::Namespace': held(
    `${API}AmazonS3/latest/API/API_s3TableBuckets_DeleteNamespace.html (the namespace stays listed under its name after DeleteNamespace returns, #6749)`,
    `${P}s3-tables/namespace.ts`,
    'waitForGoneAfterDelete',
    `${T}s3-tables-vectors-refuse-nonempty-6749.test.ts`,
    'own children listed for several polls after their delete, then gone: the destroy order succeeds with no refusal'
  ),
  'AWS::Lambda::MicrovmImage': held(
    `${API}lambda/latest/api/API_Operations.html (DeleteMicrovmImage is asynchronous: DELETING, then DELETED)`,
    `${P}lambda-microvm-image-provider.ts`,
    'waitForDeleted',
    `${T}lambda-microvm-image-provider.test.ts`,
    'deletes then polls until the image is gone'
  ),
  'AWS::Lambda::NetworkConnector': held(
    `${API}lambda/latest/api/API_Operations.html (DeleteNetworkConnector is asynchronous: the connector reads DELETING until gone)`,
    `${P}lambda-network-connector-provider.ts`,
    'waitForGone',
    `${T}lambda-network-connector-provider.test.ts`,
    'delete waits until the connector reads as gone, and fails on DELETE_FAILED'
  ),
  'AWS::Lambda::WebFunctionEndpoint': held(
    `${API}lambda/latest/api/API_Operations.html (DeleteWebFunctionEndpoint is asynchronous: the endpoint name is held until gone)`,
    `${P}lambda-web-function-endpoint-provider.ts`,
    'waitForGone',
    WEB_FN,
    'delete addresses the endpoint by function ARN + name, then confirms it is gone'
  ),
  'AWS::Lambda::WebFunctionRevision': held(
    `${API}lambda/latest/api/API_Operations.html (DeleteWebFunctionRevision is asynchronous: the revision is held until gone)`,
    `${P}lambda-web-function-revision-provider.ts`,
    'waitForGone',
    WEB_FN,
    'delete keeps polling until the revision reads as gone'
  ),
  'AWS::Lambda::Function': held(
    `${API}lambda/latest/api/API_DeleteFunction.html (synchronous, except a Managed Instances function, CapacityProviderConfig, which stays Deleting about 69 s holding its name, #5637; only that case waits)`,
    `${P}lambda-function/delete.ts`,
    'waitForFunctionGone',
    `${T}lambda-function-managed-instances-5637.test.ts`,
    'waits until the function is gone: its capacity provider is deleted next'
  ),
  'AWS::ServiceDiscovery::PrivateDnsNamespace': CLOUD_MAP,
  'AWS::ServiceDiscovery::HttpNamespace': CLOUD_MAP,
  'AWS::ServiceDiscovery::PublicDnsNamespace': CLOUD_MAP,
  'AWS::StepFunctions::StateMachine': held(
    `${API}step-functions/latest/apireference/API_DeleteStateMachine.html (DELETING holds the name; with a running execution until it ends, #7420; an idle machine's short hold is the create-side StateMachineDeleting retry, #2116)`,
    `${P}stepfunctions-provider.ts`,
    'waitForGoneAfterDelete',
    `${T}stepfunctions-delete-wait-7420.test.ts`,
    'with a running execution, returns only once the state machine is gone'
  ),
  'AWS::FSx::FileSystem': held(
    `${API}fsx/latest/APIReference/API_DeleteFileSystem.html (asynchronous: the file system is DELETING, billed, and still holds its ClientRequestToken until gone)`,
    `${P}fsx-filesystem/delete.ts`,
    'waitForFileSystemDeleted',
    `${T}providers/fsx-filesystem-provider.test.ts`,
    'sends DeleteFileSystem and polls until the file system is gone'
  ),
  'AWS::EFS::MountTarget': held(
    `${API}efs/latest/ug/API_DeleteMountTarget.html (the mount target is deleting and still holds its file system's Availability Zone and its IP address until gone)`,
    `${P}efs/mount-target.ts`,
    'waitForMountTargetDeleted',
    `${T}providers/efs-provider.test.ts`,
    'should delete mount target and wait for deletion'
  ),

  // --- released: the name is free when the delete returns ---
  'AWS::IAM::Role': IAM,
  'AWS::IAM::User': IAM,
  'AWS::IAM::Group': IAM,
  'AWS::IAM::ManagedPolicy': IAM,
  'AWS::IAM::InstanceProfile': IAM,
  'AWS::IAM::Policy': IAM,
  'AWS::S3::Bucket': covered(
    COOLDOWN_RETRY,
    `${API}AmazonS3/latest/API/API_DeleteBucket.html (the name is released asynchronously; a re-create in that window gets OperationAborted "conflicting conditional operation")`
  ),
  'AWS::EFS::FileSystem': released(
    'measured, us-east-1 (#7424): CreateFileSystem with the creation token of a file system still "deleting" succeeded 1.8 s after DeleteFileSystem, twice; through cdkd, a rollback that deleted the file system followed at once by a deploy re-creating it (the stack-scoped token, efs/file-system-create.ts) succeeded'
  ),
  'AWS::S3Express::DirectoryBucket': released(MEASURED),
  'AWS::S3Tables::TableBucket': released(MEASURED),
  'AWS::S3Vectors::VectorBucket': released(MEASURED),
  'AWS::SQS::Queue': covered(
    COOLDOWN_RETRY,
    `${API}AWSSimpleQueueService/latest/APIReference/API_DeleteQueue.html (a same-name create must wait 60 s: QueueDeletedRecently)`
  ),
  'AWS::SNS::Topic': released(`${API}sns/latest/api/API_DeleteTopic.html (synchronous)`),
  'AWS::Lambda::Permission': released(
    `${API}lambda/latest/api/API_RemovePermission.html (synchronous; frees the statement id)`
  ),
  'AWS::Lambda::Url': released(
    `${API}lambda/latest/api/API_DeleteFunctionUrlConfig.html (synchronous)`
  ),
  'AWS::Lambda::Alias': released(
    `${API}lambda/latest/api/API_DeleteAlias.html (synchronous; SDK provider is emulator-only)`
  ),
  'AWS::Lambda::EventInvokeConfig': released(
    `${API}lambda/latest/api/API_DeleteFunctionEventInvokeConfig.html (synchronous)`
  ),
  'AWS::Logs::LogGroup': released(
    `${API}AmazonCloudWatchLogs/latest/APIReference/API_DeleteLogGroup.html (synchronous)`
  ),
  'AWS::Logs::DeliverySource': released(
    `${API}AmazonCloudWatchLogs/latest/APIReference/API_DeleteDeliverySource.html (synchronous)`
  ),
  'AWS::Logs::DeliveryDestination': released(
    `${API}AmazonCloudWatchLogs/latest/APIReference/API_DeleteDeliveryDestination.html (synchronous)`
  ),
  'AWS::CloudWatch::Alarm': released(
    `${API}AmazonCloudWatch/latest/APIReference/API_DeleteAlarms.html (synchronous)`
  ),
  'AWS::CloudWatch::AnomalyDetector': released(
    `${API}AmazonCloudWatch/latest/APIReference/API_DeleteAnomalyDetector.html (synchronous; keyed by its metric)`
  ),
  'AWS::Lightsail::Alarm': released(
    `${API}lightsail/2016-11-28/api-reference/API_DeleteAlarm.html (synchronous)`
  ),
  'AWS::SSM::Parameter': released(
    `${API}systems-manager/latest/APIReference/API_DeleteParameter.html (synchronous)`
  ),
  'AWS::SSM::Document': released(
    `${API}systems-manager/latest/APIReference/API_DeleteDocument.html (DescribeDocument reads InvalidDocument at once and CreateDocument takes the name right after the delete; measured in #8052)`
  ),
  'AWS::Events::Rule': released(
    `${API}eventbridge/latest/APIReference/API_DeleteRule.html (synchronous)`
  ),
  'AWS::Events::EventBus': released(
    `${API}eventbridge/latest/APIReference/API_DeleteEventBus.html (synchronous)`
  ),
  'AWS::Events::Archive': released(
    `${API}eventbridge/latest/APIReference/API_DeleteArchive.html (synchronous; ArchiveState has no deleting state)`
  ),
  'AWS::Connect::Instance': covered(
    "the create's alias release wait (aliasReleaseWaitMs in src/provisioning/providers/connect-instance-provider.ts, #6912)",
    `${API}connect/latest/APIReference/API_DeleteInstance.html (the alias stays reserved for seconds after the delete; measured in #6912)`
  ),
  'AWS::GameLift::GameServerGroup': held(
    `${API}gamelift/latest/apireference/API_DeleteGameServerGroup.html (DELETE_SCHEDULED, then DELETING while GameLift removes the Auto Scaling group; the name is held until the group is gone, about 90 s measured in #7549)`,
    `${P}gamelift-game-server-group-provider.ts`,
    'deleteThenWaitGone',
    `${T}providers/gamelift-game-server-group-provider.test.ts`,
    'delete waits until the group reads DELETED'
  ),
  'AWS::EC2::SecurityGroup': released(
    `${API}AWSEC2/latest/APIReference/API_DeleteSecurityGroup.html (synchronous)`
  ),
  'AWS::EC2::SecurityGroupIngress': released(
    `${API}AWSEC2/latest/APIReference/API_RevokeSecurityGroupIngress.html (synchronous)`
  ),
  'AWS::EC2::Route': released(
    `${API}AWSEC2/latest/APIReference/API_DeleteRoute.html (synchronous; frees the destination)`
  ),
  'AWS::EC2::NetworkAclEntry': released(
    `${API}AWSEC2/latest/APIReference/API_DeleteNetworkAclEntry.html (synchronous; frees the rule number)`
  ),
  'AWS::ApiGateway::Authorizer': released(
    `${API}apigateway/latest/api/API_DeleteAuthorizer.html (synchronous)`
  ),
  'AWS::ApiGateway::Resource': released(
    `${API}apigateway/latest/api/API_DeleteResource.html (synchronous)`
  ),
  'AWS::ApiGateway::Stage': released(
    `${API}apigateway/latest/api/API_DeleteStage.html (synchronous)`
  ),
  'AWS::ApiGateway::Method': released(
    `${API}apigateway/latest/api/API_DeleteMethod.html (synchronous)`
  ),
  'AWS::ApiGatewayV2::Stage': released(
    `${API}apigatewayv2/latest/api-reference/apis-apiid-stages-stagename.html (synchronous)`
  ),
  'AWS::ApiGatewayV2::Route': released(
    `${API}apigatewayv2/latest/api-reference/apis-apiid-routes-routeid.html (synchronous)`
  ),
  'AWS::ApiGatewayV2::Authorizer': released(
    `${API}apigatewayv2/latest/api-reference/apis-apiid-authorizers-authorizerid.html (synchronous)`
  ),
  'AWS::CloudFront::OriginAccessControl': released(
    `${API}cloudfront/latest/APIReference/API_DeleteOriginAccessControl.html (synchronous)`
  ),
  'AWS::CloudFront::Distribution': released(
    `${API}cloudfront/latest/APIReference/API_DeleteDistribution.html (synchronous once disabled and deployed, which delete() waits for first; frees its aliases)`
  ),
  'AWS::ECS::Cluster': released(
    `${API}AmazonECS/latest/APIReference/API_DeleteCluster.html (the cluster goes INACTIVE, and a same-name CreateCluster succeeds)`
  ),
  'AWS::ElasticLoadBalancingV2::LoadBalancer': released(MEASURED),
  'AWS::ElasticLoadBalancingV2::TargetGroup': released(MEASURED),
  'AWS::ElasticLoadBalancingV2::Listener': released(
    `${API}elasticloadbalancing/latest/APIReference/API_DeleteListener.html (synchronous; frees the port)`
  ),
  'AWS::RDS::DBSubnetGroup': released(
    `${API}AmazonRDS/latest/APIReference/API_DeleteDBSubnetGroup.html (synchronous)`
  ),
  'AWS::RDS::DBParameterGroup': released(
    `${API}AmazonRDS/latest/APIReference/API_DeleteDBParameterGroup.html (synchronous; SDK provider is emulator-only)`
  ),
  'AWS::RDS::DBClusterParameterGroup': released(
    `${API}AmazonRDS/latest/APIReference/API_DeleteDBClusterParameterGroup.html (synchronous; SDK provider is emulator-only)`
  ),
  'AWS::DocDB::DBSubnetGroup': released(
    `${API}documentdb/latest/developerguide/API_DeleteDBSubnetGroup.html (synchronous)`
  ),
  'AWS::Neptune::DBSubnetGroup': released(
    `${API}neptune/latest/apiref/API_DeleteDBSubnetGroup.html (synchronous)`
  ),
  'AWS::ElastiCache::SubnetGroup': released(
    `${API}AmazonElastiCache/latest/APIReference/API_DeleteCacheSubnetGroup.html (synchronous)`
  ),
  'AWS::AppConfig::Environment': released(
    `${API}appconfig/2019-10-09/APIReference/API_DeleteEnvironment.html (synchronous)`
  ),
  'AWS::Route53::RecordSet': released(
    `${API}Route53/latest/APIReference/API_ChangeResourceRecordSets.html (changes to a zone apply in order, so a later CREATE of the name follows the DELETE)`
  ),
  'AWS::Route53::RecordSetGroup': released(
    `${API}Route53/latest/APIReference/API_ChangeResourceRecordSets.html (changes to a zone apply in order, so a later CREATE of the name follows the DELETE)`
  ),
  'AWS::WAFv2::WebACL': released(MEASURED),
  'AWS::ServiceDiscovery::Service': released(
    `${API}cloud-map/latest/api/API_DeleteService.html (synchronous)`
  ),
  'AWS::BedrockAgentCore::Evaluator': released(
    'measured, us-east-1 (#7420): same-name CreateEvaluator right after DeleteEvaluator succeeded twice; its id carries a random suffix'
  ),
  'AWS::AppSync::DataSource': released(
    `${API}appsync/latest/APIReference/API_DeleteDataSource.html (synchronous)`
  ),
  'AWS::AppSync::Resolver': released(
    `${API}appsync/latest/APIReference/API_DeleteResolver.html (synchronous)`
  ),
  'AWS::Glue::Database': released(`${API}glue/latest/webapi/API_DeleteDatabase.html (synchronous)`),
  'AWS::Glue::Table': released(`${API}glue/latest/webapi/API_DeleteTable.html (synchronous)`),
  'AWS::Glue::Workflow': released(`${API}glue/latest/webapi/API_DeleteWorkflow.html (synchronous)`),
  'AWS::Glue::SecurityConfiguration': released(
    `${API}glue/latest/webapi/API_DeleteSecurityConfiguration.html (synchronous)`
  ),
  'AWS::Glue::Job': released(`${API}glue/latest/webapi/API_DeleteJob.html (synchronous)`),
  'AWS::Glue::Crawler': released(`${API}glue/latest/webapi/API_DeleteCrawler.html (synchronous)`),
  'AWS::Glue::Connection': released(
    `${API}glue/latest/webapi/API_DeleteConnection.html (synchronous)`
  ),
  'AWS::Glue::Trigger': released(MEASURED),
  'AWS::KMS::Alias': released(`${API}kms/latest/APIReference/API_DeleteAlias.html (synchronous)`),
  'AWS::Scheduler::Schedule': released(
    `${API}scheduler/latest/APIReference/API_DeleteSchedule.html (synchronous)`
  ),
  'AWS::CloudTrail::Trail': released(
    `${API}awscloudtrail/latest/APIReference/API_DeleteTrail.html (synchronous)`
  ),
  'AWS::CodeBuild::Project': released(
    `${API}codebuild/latest/APIReference/API_DeleteProject.html (synchronous)`
  ),
  'AWS::CodeCommit::Repository': released(
    `${API}codecommit/latest/APIReference/API_DeleteRepository.html (synchronous)`
  ),
  'AWS::ECR::Repository': released(
    `${API}AmazonECR/latest/APIReference/API_DeleteRepository.html (synchronous)`
  ),
  'AWS::Budgets::Budget': released(
    `${API}aws-cost-management/latest/APIReference/API_budgets_DeleteBudget.html (synchronous)`
  ),
  'AWS::CloudFormation::Stack': released(
    `${API}AWSCloudFormation/latest/UserGuide/aws-resource-cloudformation-stack.html (cdkd creates no CloudFormation stack; its delete destroys the child resources, each answering for itself here)`
  ),

  // --- unnamed: nothing a create could collide on ---
  'AWS::SecretsManager::ResourcePolicy': unnamed(
    `${API}secretsmanager/latest/apireference/API_PutResourcePolicy.html (one policy on the secret; SDK provider is emulator-only)`
  ),
  'AWS::SecretsManager::RotationSchedule': unnamed(
    `${API}secretsmanager/latest/apireference/API_RotateSecret.html (rotation settings on the secret; SDK provider is emulator-only)`
  ),
  'AWS::SecretsManager::SecretTargetAttachment': unnamed(
    `${API}secretsmanager/latest/apireference/API_PutSecretValue.html (keys in the secret's value; SDK provider is emulator-only)`
  ),
  'AWS::IAM::AccessKey': unnamed(
    `${API}IAM/latest/APIReference/API_CreateAccessKey.html (AWS generates the key id)`
  ),
  'AWS::IAM::UserToGroupAddition': unnamed(
    `${API}IAM/latest/APIReference/API_AddUserToGroup.html (a membership; re-adding is idempotent)`
  ),
  'AWS::S3::BucketPolicy': unnamed(
    `${API}AmazonS3/latest/API/API_PutBucketPolicy.html (a put overwrites the bucket's policy)`
  ),
  'AWS::SQS::QueuePolicy': unnamed(
    `${API}AWSSimpleQueueService/latest/APIReference/API_SetQueueAttributes.html (a queue attribute; a set overwrites it)`
  ),
  'AWS::SNS::Subscription': unnamed(
    `${API}sns/latest/api/API_Subscribe.html (AWS generates the subscription ARN)`
  ),
  'AWS::SNS::TopicPolicy': unnamed(
    `${API}sns/latest/api/API_SetTopicAttributes.html (a topic attribute; a set overwrites it)`
  ),
  'AWS::Lambda::Version': unnamed(
    `${API}lambda/latest/api/API_PublishVersion.html (each publish gets a new version number; SDK provider is emulator-only)`
  ),
  'AWS::Lambda::LayerVersion': unnamed(
    `${API}lambda/latest/api/API_PublishLayerVersion.html (each publish gets a new version number)`
  ),
  'AWS::Logs::Delivery': unnamed(
    `${API}AmazonCloudWatchLogs/latest/APIReference/API_CreateDelivery.html (AWS generates the id)`
  ),
  'AWS::EC2::VPC': unnamed(
    `${API}AWSEC2/latest/APIReference/API_CreateVpc.html (AWS generates the id; its delete waits only for an IPAM allocation to be released)`
  ),
  'AWS::EC2::Subnet': unnamed(
    `${API}AWSEC2/latest/APIReference/API_CreateSubnet.html (AWS generates the id)`
  ),
  'AWS::EC2::InternetGateway': unnamed(
    `${API}AWSEC2/latest/APIReference/API_CreateInternetGateway.html (AWS generates the id)`
  ),
  'AWS::EC2::EIP': unnamed(
    `${API}AWSEC2/latest/APIReference/API_AllocateAddress.html (AWS allocates the address)`
  ),
  'AWS::EC2::VPCGatewayAttachment': unnamed(
    `${API}AWSEC2/latest/APIReference/API_DetachInternetGateway.html (an attachment, detached synchronously)`
  ),
  'AWS::EC2::NatGateway': unnamed(
    `${API}AWSEC2/latest/APIReference/API_CreateNatGateway.html (AWS generates the id)`
  ),
  'AWS::EC2::RouteTable': unnamed(
    `${API}AWSEC2/latest/APIReference/API_CreateRouteTable.html (AWS generates the id)`
  ),
  'AWS::EC2::SubnetRouteTableAssociation': unnamed(
    `${API}AWSEC2/latest/APIReference/API_AssociateRouteTable.html (AWS generates the association id)`
  ),
  'AWS::EC2::Instance': unnamed(
    `${API}AWSEC2/latest/APIReference/API_RunInstances.html (AWS generates the id)`
  ),
  'AWS::EC2::NetworkAcl': unnamed(
    `${API}AWSEC2/latest/APIReference/API_CreateNetworkAcl.html (AWS generates the id)`
  ),
  'AWS::EC2::VPNGatewayRoutePropagation': unnamed(
    `${API}AWSEC2/latest/APIReference/API_DisableVgwRoutePropagation.html (a setting on a route table, removed synchronously)`
  ),
  'AWS::EC2::SubnetNetworkAclAssociation': unnamed(
    `${API}AWSEC2/latest/APIReference/API_ReplaceNetworkAclAssociation.html (AWS generates the association id)`
  ),
  'AWS::ApiGateway::Account': unnamed(
    `${API}apigateway/latest/api/API_UpdateAccount.html (a per-region account setting)`
  ),
  'AWS::ApiGateway::Deployment': unnamed(
    `${API}apigateway/latest/api/API_CreateDeployment.html (AWS generates the id)`
  ),
  'AWS::ApiGateway::RestApi': unnamed(
    `${API}apigateway/latest/api/API_CreateRestApi.html (${NOT_UNIQUE})`
  ),
  'AWS::ApiGatewayV2::Api': unnamed(
    `${API}apigatewayv2/latest/api-reference/apis.html (${NOT_UNIQUE})`
  ),
  'AWS::ApiGatewayV2::Integration': unnamed(
    `${API}apigatewayv2/latest/api-reference/apis-apiid-integrations.html (AWS generates the id)`
  ),
  'AWS::CloudFront::CloudFrontOriginAccessIdentity': unnamed(
    `${API}cloudfront/latest/APIReference/API_CreateCloudFrontOriginAccessIdentity.html (AWS generates the id)`
  ),
  'AWS::ECS::TaskDefinition': unnamed(
    `${API}AmazonECS/latest/APIReference/API_RegisterTaskDefinition.html (each registration gets a new revision of the family)`
  ),
  'AWS::ElasticLoadBalancingV2::ListenerRule': unnamed(
    `${API}elasticloadbalancing/latest/APIReference/API_DeleteRule.html (AWS generates the rule ARN; DeleteRule frees the priority synchronously; SDK provider is emulator-only)`
  ),
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': unnamed(
    `${API}elasticloadbalancing/latest/APIReference/API_RemoveListenerCertificates.html (a certificate list on a listener, removed synchronously)`
  ),
  'AWS::RDS::DBProxyTargetGroup': unnamed(
    `${API}AmazonRDS/latest/APIReference/API_DBProxyTargetGroup.html (the proxy's own "default" group; it goes with the proxy)`
  ),
  'AWS::Route53::HostedZone': unnamed(
    `${API}Route53/latest/APIReference/API_CreateHostedZone.html (zones of the same name may coexist; AWS generates the id)`
  ),
  'AWS::Cognito::UserPool': unnamed(
    `${API}cognito-user-identity-pools/latest/APIReference/API_CreateUserPool.html (${NOT_UNIQUE})`
  ),
  'AWS::CertificateManager::Certificate': unnamed(
    `${API}acm/latest/APIReference/API_RequestCertificate.html (AWS generates the ARN)`
  ),
  'AWS::BedrockAgentCore::Browser': unnamed(
    `${API}bedrock-agentcore-control/latest/APIReference/API_GetBrowser.html (the AWS-managed default browser; delete() is a no-op)`
  ),
  'AWS::BedrockAgentCore::CodeInterpreter': unnamed(
    `${API}bedrock-agentcore-control/latest/APIReference/API_GetCodeInterpreter.html (the AWS-managed default code interpreter; delete() is a no-op)`
  ),
  'AWS::AppSync::GraphQLApi': unnamed(
    `${API}appsync/latest/APIReference/API_CreateGraphqlApi.html (${NOT_UNIQUE})`
  ),
  'AWS::AppSync::GraphQLSchema': unnamed(
    `${API}appsync/latest/APIReference/API_StartSchemaCreation.html (the API's schema; a start overwrites it)`
  ),
  'AWS::AppSync::ApiKey': unnamed(
    `${API}appsync/latest/APIReference/API_CreateApiKey.html (AWS generates the key id)`
  ),
  'AWS::KMS::Key': unnamed(
    `${API}kms/latest/APIReference/API_CreateKey.html (AWS generates the key id; aliases are their own type)`
  ),
  'AWS::EFS::AccessPoint': unnamed(
    `${API}efs/latest/ug/API_CreateAccessPoint.html (AWS generates the id)`
  ),
  'AWS::EMR::Cluster': unnamed(`${API}emr/latest/APIReference/API_RunJobFlow.html (${NOT_UNIQUE})`),
  'AWS::EMR::InstanceGroupConfig': unnamed(
    `${API}emr/latest/APIReference/API_AddInstanceGroups.html (AWS generates the id)`
  ),
  'AWS::EMR::InstanceFleetConfig': unnamed(
    `${API}emr/latest/APIReference/API_AddInstanceFleet.html (AWS generates the id)`
  ),
  'AWS::DLM::LifecyclePolicy': unnamed(
    `${API}dlm/latest/APIReference/API_CreateLifecyclePolicy.html (AWS generates the id)`
  ),
  'AWS::CloudFormation::WaitCondition': unnamed(
    `${API}AWSCloudFormation/latest/UserGuide/aws-resource-cloudformation-waitcondition.html (nothing exists in AWS to remove)`
  ),
  'AWS::CloudFormation::WaitConditionHandle': unnamed(
    `${API}AWSCloudFormation/latest/UserGuide/aws-resource-cloudformation-waitconditionhandle.html (a presigned URL cdkd issues)`
  ),

  // --- covered: a brief hold no reachable path collides with ---
  'AWS::SecretsManager::Secret': covered(
    "the ordinary-create retry on 'scheduled for deletion' (the generic table in src/deployment/retryable-errors/patterns.ts). Name is the only create-only property, so no update replaces it under the same name; the delete-then-re-create paths (--recreate-via-cc-api / --recreate-via-sdk-provider, the --replace delete-first fallback) leave that text out of their retry on purpose (the exclusions in the same file), yet both recreate flags on a named secret, deleted then re-created under the same name, succeeded (--recreate-via-cc-api 18.6 s, --recreate-via-sdk-provider 12.4 s, us-east-1, measured for #7424: the provider's create runs past the window); --replace is not reachable, as no in-place update of a secret is refused",
    'measured, us-east-1 (#7424): after DeleteSecret with ForceDeleteWithoutRecovery, a same-name CreateSecret was refused "already scheduled for deletion" for about 1-3 s, until DescribeSecret read not-found'
  ),
};

/**
 * Types not yet settled. SHRINK-ONLY: the test pins its length. Never move
 * one to `released` without evidence.
 */
export const UNAUDITED_NAME_HOLD_TYPES: readonly string[] = [];
