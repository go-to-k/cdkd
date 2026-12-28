/**
 * A record only, not read at runtime; a test pins one entry per line of
 * scripts/sibling-owned-unreviewed-baseline.txt.
 */
export const KEPT_REFUSALS_8593: Readonly<
  Record<string, { readonly verdict: 'writer' | 'unsettled'; readonly why: string }>
> = {
  'AWS::AmplifyGen3::Environment AWS::AmplifyGen3::App': {
    verdict: 'unsettled',
    why: 'The custom Environment carries its own Backend/SourceConfig/Web, but whether creating one with a Backend adds or changes the app-level Backend (and app SourceConfig) is undocumented for this new service; no SDK provider; Cloud Control: App schema only',
  },
  'AWS::ApiGateway::Deployment AWS::ApiGateway::Stage': {
    verdict: 'writer',
    why: "CreateDeployment with a StageName naming an existing stage repoints that stage to the new deployment, changing the Stage's deploymentId; apigateway read-state emits Stage DeploymentId (GetStage); Cloud Control: the Stage schema reads DeploymentId live",
  },
  'AWS::ApiGatewayV2::Deployment AWS::ApiGatewayV2::Stage': {
    verdict: 'writer',
    why: 'ApiGatewayV2 CreateDeployment with a StageName naming an existing stage repoints that stage to the new deployment (Stage deploymentId); apigatewayv2 stage read emits DeploymentId when declared (GetStage); Cloud Control: the Stage schema reads DeploymentId live',
  },
  'AWS::APIPortal::ProductPage AWS::APIPortal::ProductDisplayOrder': {
    verdict: 'unsettled',
    why: "ProductDisplayOrder is the product's singleton display layout listing ProductPage ARNs; whether CreateProductPage/DeleteProductPage appends or prunes the page in the product's display order is undocumented; no SDK provider; Cloud Control: ProductPageArns reflects the product's layout",
  },
  'AWS::ARCRegionSwitch::Plan AWS::AutoScaling::AutoScalingGroup': {
    verdict: 'writer',
    why: "A plan's EC2 Auto Scaling execution block (Ec2AsgCapacityIncrease), run by StartPlanExecution, scales the target group's MinSize/DesiredCapacity via the Auto Scaling API; asg read-state (DescribeAutoScalingGroups) reports those sizes",
  },
  'AWS::AutoScaling::AutoScalingGroup AWS::ElasticLoadBalancing::LoadBalancer': {
    verdict: 'unsettled',
    why: "Likely never writes it, but only documentation supports that, so it stays refused: An ASG attaches a Classic LB by RegisterInstancesWithLoadBalancer only, which never enables zones (instances in a disabled zone stay OutOfService; EnableAvailabilityZonesForLoadBalancer is separate); no SDK provider; Cloud Control: AvailabilityZones is the LB's own (DescribeLoadBalancers)",
  },
  'AWS::BcmPricingCalculator::BillEstimate AWS::BcmPricingCalculator::BillScenario': {
    verdict: 'unsettled',
    why: "CreateBillEstimate consumes a bill scenario; whether the service extends or resets the scenario's expiresAt when an estimate is created is undocumented; no SDK provider; Cloud Control: GetBillScenario expiresAt",
  },
  'AWS::CloudWatch::Alarm AWS::CloudWatch::LogAlarm': {
    verdict: 'unsettled',
    why: "LogAlarm is a new CloudWatch alarm type sharing the alarm-name namespace; whether PutMetricAlarm with a LogAlarm's AlarmName fails or upserts over it cannot be established here; no SDK provider; Cloud Control: the LogAlarm schema's fields look like its own",
  },
  'AWS::CloudWatch::CompositeAlarm AWS::CloudWatch::LogAlarm': {
    verdict: 'unsettled',
    why: "Likely never writes it, but only documentation supports that, so it stays refused: PutCompositeAlarm writes the composite only and reads its children's states, never their actions or description; no SDK provider for LogAlarm; Cloud Control: the LogAlarm schema's action/description fields are that log alarm's own",
  },
  'AWS::CloudWatch::LogAlarm AWS::CloudWatch::Alarm': {
    verdict: 'unsettled',
    why: "Likely never writes it, but only documentation supports that, so it stays refused: a log alarm's create/update writes that log alarm (its own name, scheduled query, actions) and no other alarm; cloudwatch-alarm read-state emits the metric alarm's own fields (DescribeAlarms); Cloud Control: the Alarm schema's fields are that alarm's",
  },
  'AWS::CloudWatch::LogAlarm AWS::CloudWatch::CompositeAlarm': {
    verdict: 'unsettled',
    why: "Likely never writes it, but only documentation supports that, so it stays refused: a log alarm's create/update writes that log alarm only; a composite's AlarmRule names its children and nothing a child writes changes the composite's actions; no SDK provider; Cloud Control: the CompositeAlarm schema's fields are the composite's own",
  },
  'AWS::CodeDeploy::DeploymentGroup AWS::AutoScaling::AutoScalingGroup': {
    verdict: 'writer',
    why: 'CreateDeploymentGroup/UpdateDeploymentGroup with AutoScalingGroups installs a CodeDeploy-managed launch (and termination) lifecycle hook on each group via PutLifecycleHook; asg read emits every live hook under LifecycleHookSpecificationList (DescribeLifecycleHooks)',
  },
  'AWS::Cognito::UserPoolRegionalConfigurationAttachment AWS::Cognito::UserPool': {
    verdict: 'unsettled',
    why: "the attachment sets per-region (replica) EmailConfiguration/LambdaConfig/SmsConfiguration/UserPoolTags on the same UserPoolId; whether DescribeUserPool (cognito read-state) or the CC UserPool read surfaces the replica's values cannot be established from the spec",
  },
  'AWS::DataZone::Environment AWS::DataZone::Project': {
    verdict: 'unsettled',
    why: "GlossaryTerms is the project's own, but the Project schema's UserParameters items carry EnvironmentId (EnvironmentConfigurationUserParameter), so CreateEnvironment with EnvironmentConfigurationId may record itself in GetProject's per-configuration parameters; no SDK provider; not established",
  },
  'AWS::EC2::Instance AWS::EC2::NetworkInterface': {
    verdict: 'writer',
    why: "an Instance attaching an existing ENI as device 0 writes it: ModifyInstanceAttribute SourceDestCheck (ec2 instance-create/update) sets the primary ENI's SourceDestCheck, which DescribeNetworkInterfaces / the CC NetworkInterface read reports",
  },
  'AWS::EC2::TransitGatewayNetworkFunctionAttachment AWS::EC2::ClientVpnEndpoint': {
    verdict: 'unsettled',
    why: "the network-function attachment and Client VPN's TransitGatewayConfiguration both bind to a TGW and are new APIs; could not establish whether the endpoint's DescribeClientVpnEndpoints TransitGatewayConfiguration reflects an attachment created separately; no SDK provider for ClientVpnEndpoint",
  },
  'AWS::EC2::VerifiedAccessTrustProvider AWS::EC2::VerifiedAccessInstance': {
    verdict: 'unsettled',
    why: "attach is the instance's own AttachVerifiedAccessTrustProvider, but DescribeVerifiedAccessInstances returns a summary of each attached provider (Description, types) that ModifyVerifiedAccessTrustProvider changes; no SDK provider; Cloud Control: VerifiedAccessTrustProviders may mirror it",
  },
  'AWS::ECS::CapacityProvider AWS::ECS::Cluster': {
    verdict: 'writer',
    why: 'ecs:CreateCapacityProvider with cluster (the CapacityProvider ClusterName, ECS Managed Instances) makes the provider cluster-scoped, which DescribeClusters lists in capacityProviders; ecs read-state emits CapacityProviders and Cloud Control reads it too',
  },
  'AWS::ECS::TaskSet AWS::ECS::Service': {
    verdict: 'unsettled',
    why: 'for an EXTERNAL deployment controller, DescribeServices reports taskDefinition/loadBalancers/networkConfiguration etc. taken from the primary task set (ecs:CreateTaskSet / UpdateServicePrimaryTaskSet); ecs read-state emits all six keys; Cloud Control reads them too',
  },
  'AWS::EKS::CertificateAuthority AWS::EKS::Cluster': {
    verdict: 'writer',
    why: "Creating an EKS CertificateAuthority for ClusterName adds it to the cluster's trust bundle (DescribeCluster certificateAuthority.data, 'all trusted CAs'), and its ScheduledEvents auto-activation makes EKS switch the cluster's active CA (CertificateAuthority.Active.Id / ActiveCertificateAuthorityId)",
  },
  'AWS::ElastiCache::ReplicationGroup AWS::ElastiCache::GlobalReplicationGroup': {
    verdict: 'unsettled',
    why: "A Global Datastore's node type/engine/version/parameter group/failover derive from its primary replication group; CreateReplicationGroup(GlobalReplicationGroupId)/ModifyReplicationGroup on a member may move what DescribeGlobalReplicationGroups reports; no SDK provider",
  },
  'AWS::EMR::Step AWS::EMR::Cluster': {
    verdict: 'unsettled',
    why: 'Likely never writes it, but only documentation supports that, so it stays refused: AddJobFlowSteps appends to the step history, but emr-cluster read (readDeclaredLists) reads ListSteps only for declared Steps, oldest first by Name, dropping the key on a history cut; Cloud Control: EMR::Cluster has no CC handlers (SDK route only)',
  },
  'AWS::Glue::TableOptimizer AWS::Glue::Table': {
    verdict: 'writer',
    why: "CreateTableOptimizer enables service-run Iceberg compaction/snapshot-retention/orphan-file jobs that commit new snapshots and update the table's TableInput.Parameters (metadata_location/previous_metadata_location), which GetTable (cdkd table-read.ts) and Cloud Control report.",
  },
  'AWS::LakeFormation::PrincipalPermissions AWS::LakeFormation::DataLakeSettings': {
    verdict: 'unsettled',
    why: "Likely never writes it, but only documentation supports that, so it stays refused: GrantPermissions/RevokePermissions change grants only and never call PutDataLakeSettings; the default-permission lists are DataLakeSettings' own fields. No SDK provider; Cloud Control: GetDataLakeSettings reports the settings' own lists.",
  },
  'AWS::Lambda::RuntimeAlias AWS::Lambda::Runtime': {
    verdict: 'unsettled',
    why: "Both types are new (OCI-backed Lambda runtimes) and the schema documents ReleaseLifecycle on each as its own declaration, but no API reference confirms the alias's create/update never stores onto the runtime; no SDK provider; Cloud Control behavior unverified.",
  },
  'AWS::Lambda::Version AWS::Lambda::Function': {
    verdict: 'unsettled',
    why: "The function SDK read calls GetFunctionScalingConfig with Qualifier=$LATEST.PUBLISHED; if that qualifier resolves to the newest published version, a Version's own PutFunctionScalingConfig would surface in the function's read; unverified on both routes.",
  },
  'AWS::Lambda::WebFunctionRevision AWS::Lambda::Function': {
    verdict: 'unsettled',
    why: "New web-function revision type: unclear whether a web function is an AWS::Lambda::Function and whether GetFunction reports the latest revision's KmsKeyArn; no API reference to establish that the revision's KmsKeyArn stays revision-scoped on either route.",
  },
  'AWS::MediaConnect::BridgeOutput AWS::MediaConnect::Bridge': {
    verdict: 'writer',
    why: "BridgeOutput create calls MediaConnect AddBridgeOutputs, adding its output to the bridge's Outputs list, which DescribeBridge (the Bridge read; no SDK provider, Cloud Control: DescribeBridge) reports.",
  },
  'AWS::MediaConnect::BridgeSource AWS::MediaConnect::Bridge': {
    verdict: 'writer',
    why: "BridgeSource create calls MediaConnect AddBridgeSources, adding its source to the bridge's Sources list, which DescribeBridge (the Bridge read; no SDK provider, Cloud Control: DescribeBridge) reports.",
  },
  'AWS::MediaConnect::FlowMediaStream AWS::MediaConnect::Flow': {
    verdict: 'writer',
    why: "FlowMediaStream create calls MediaConnect AddFlowMediaStreams, adding its stream to the flow's MediaStreams, which DescribeFlow (the Flow read; no SDK provider, Cloud Control: DescribeFlow) reports.",
  },
  'AWS::MediaConnect::FlowSource AWS::MediaConnect::Flow': {
    verdict: 'unsettled',
    why: "FlowSource create calls AddFlowSources on the flow (requires failover enabled); DescribeFlow (no SDK provider, Cloud Control: DescribeFlow) then lists it among the flow's sources and it is not established whether the Flow read's Source/SourceFailoverConfig/SourceMonitoringConfig reflect it.",
  },
  'AWS::MediaConnect::FlowVpcInterface AWS::MediaConnect::Flow': {
    verdict: 'writer',
    why: "FlowVpcInterface create calls MediaConnect AddFlowVpcInterfaces, adding its interface to the flow's VpcInterfaces, which DescribeFlow (the Flow read; no SDK provider, Cloud Control: DescribeFlow) reports.",
  },
  'AWS::MemoryDB::Cluster AWS::MemoryDB::MultiRegionCluster': {
    verdict: 'unsettled',
    why: "A regional MemoryDB CreateCluster with MultiRegionClusterName joins a multi-Region cluster sharing Engine/NodeType/NumShards; whether a member's UpdateCluster scaling changes DescribeMultiRegionClusters values is not established; no SDK provider; Cloud Control: DescribeMultiRegionClusters.",
  },
  'AWS::QuickSight::KnowledgeBase AWS::QuickSight::DataSource': {
    verdict: 'unsettled',
    why: 'KnowledgeBase (new Quick Suite type, DataSourceArn + its own Permissions/AccessControlConfiguration) has no documented statement whether creating it grants principals on the referenced data source (UpdateDataSourcePermissions); no SDK provider; keep refused',
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster AssociatedRoles': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster AutoMinorVersionUpgrade': {
    verdict: 'writer',
    why: "Measured on an Aurora PostgreSQL member: ModifyDBInstance accepts it and the cluster's AutoMinorVersionUpgrade follows, on and off.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster CopyTagsToSnapshot': {
    verdict: 'unsettled',
    why: "Measured on an Aurora PostgreSQL member: ModifyDBInstance accepts it and the cluster's value had not moved 5 seconds later, which is too short to settle it.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster DBInstanceParameterGroupName': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster DatabaseInsightsMode': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster DeleteAutomatedBackups': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster DomainIAMRoleName': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster Engine': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster EngineLifecycleSupport': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster ManageMasterUserPassword': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster MasterUserAuthenticationType': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster MasterUserSecret': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster MasterUsername': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster MonitoringInterval': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster MonitoringRoleArn': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster PerformanceInsightsRetentionPeriod': {
    verdict: 'unsettled',
    why: 'Measured on an Aurora PostgreSQL member: turning on Performance Insights with 7 days left the cluster as it was after 25 seconds; other retention periods are not measured.',
  },
  'AWS::RDS::DBInstance AWS::RDS::DBCluster PreferredMaintenanceWindow': {
    verdict: 'unsettled',
    why: "Not measured on a live member: whether an instance call moves the cluster's value is not established.",
  },
  'AWS::RDS::GlobalCluster AWS::RDS::DBCluster': {
    verdict: 'writer',
    why: "CreateGlobalCluster SourceDBClusterIdentifier joins the cluster, changing its GlobalClusterIdentifier (rds SDK read-state.ts:623 reports it from DescribeDBClusters), and ModifyGlobalCluster EngineVersion upgrades member clusters' EngineVersion.",
  },
  'AWS::RoboMaker::RobotApplicationVersion AWS::RoboMaker::RobotApplication': {
    verdict: 'unsettled',
    why: "CreateRobotApplicationVersion takes the app's currentRevisionId and snapshots $LATEST; docs do not state whether the app's revision id (DescribeRobotApplication revisionId) changes on version creation; no SDK provider; keep refused",
  },
  'AWS::RoboMaker::SimulationApplicationVersion AWS::RoboMaker::SimulationApplication': {
    verdict: 'unsettled',
    why: "CreateSimulationApplicationVersion takes the app's currentRevisionId and snapshots $LATEST; docs do not state whether the app's revision id (DescribeSimulationApplication revisionId) changes on version creation; no SDK provider; keep refused",
  },
  'AWS::RTBFabric::ResponderGateway AWS::AutoScaling::AutoScalingGroup': {
    verdict: 'unsettled',
    why: 'CreateResponderGateway with ManagedEndpointConfiguration.AutoScalingGroupsConfiguration hands RTB Fabric a role over the named ASGs; no documented statement that the service never mutates the ASG (hooks, target registration); ASGProvider reads the group; keep refused',
  },
  'AWS::SageMaker::ModelPackage AWS::SageMaker::ModelCard': {
    verdict: 'unsettled',
    why: 'Likely never writes it, but only documentation supports that, so it stays refused: CreateModelPackage/UpdateModelPackage store an embedded ModelCard and own SecurityConfig inside the package, never a standalone card; only CreateModelCard/UpdateModelCard write it; no SDK provider; Cloud Control: ModelCard reports its own DescribeModelCard values',
  },
  'AWS::SecurityHub::SecurityControl AWS::SecurityHub::ConfigurationPolicy': {
    verdict: 'unsettled',
    why: "Likely never writes it, but only documentation supports that, so it stays refused: UpdateSecurityControl changes the account's control parameters, not any configuration policy (never calls UpdateConfigurationPolicy); no SDK provider; Cloud Control: GetConfigurationPolicy reports the policy's own ConfigurationPolicy document.",
  },
  'AWS::SMSVOICE::NotifyConfiguration AWS::SMSVOICE::Pool': {
    verdict: 'unsettled',
    why: "Likely never writes it, but only documentation supports that, so it stays refused: CreateNotifyConfiguration/UpdateNotifyConfiguration set the config's own DeletionProtectionEnabled (PoolId only references the pool); the pool's flag changes only via CreatePool/UpdatePool; no SDK provider; Cloud Control: Pool reports its own DescribePools value",
  },
  'AWS::VpcLattice::ResourceConfiguration AWS::VpcLattice::ResourceGateway': {
    verdict: 'unsettled',
    why: "Likely never writes it, but only documentation supports that, so it stays refused: CreateResourceConfiguration/UpdateResourceConfiguration only reference the gateway id and never call UpdateResourceGateway; no SDK provider; Cloud Control: GetResourceGateway reports the gateway's own ResourceConfigDnsResolution.",
  },
};
