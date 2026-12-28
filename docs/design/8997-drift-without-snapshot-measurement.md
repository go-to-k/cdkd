---
title: "Issue #8997 — drift without a snapshot, measured per resource type"
unlisted: true
---

# Issue #8997 — drift without a snapshot, measured per resource type

[#8997](https://github.com/go-to-k/cdkd/issues/8997) asked which types `cdkd drift` compares have been checked against AWS when no snapshot was recorded.

**Method.** Deploy the integ fixtures' templates with `--no-capture-observed-state`, run `cdkd drift` once on the untouched stack, then delete it. Every report is false drift unless AWS really holds another value. Date: 2026-12-23. Regions: us-east-2 and us-west-2 (`drift-no-snapshot-spellings`: us-east-1).

**What a result covers.** The properties the fixtures declare, with the values they declare. A property no fixture sets is not measured, even on a type listed here.

**Members a list element leaves out** ([#9183](https://github.com/go-to-k/cdkd/issues/9183), us-east-1, 2026-12-25). A second run declared only the required members of 30 types' list elements. 13 types read back a member the template omits; each has a row now. `tests/fixtures/drift-omitted-list-members-9183.json` lists, per type with an SDK provider, the outcome for every other member.

A third run ([#9186](https://github.com/go-to-k/cdkd/issues/9186), 2026-12-25, us-east-1, us-east-2 and us-west-2) deployed the 62 types with an SDK provider the first two left. Each member ended as one of:

- a row in `src`: AWS fills it in, and drift reported it;
- `clean`: an untouched stack reads as no drift, because AWS leaves the member out, or because cdkd's read completes or skips it;
- `refused`: AWS, or cdkd before it, does not take the element without the member;
- `reported`: AWS drops the element, such as an ECS environment entry without a `Value`, or picks a value that depends on the element's own key, such as an ELBv2 attribute without one. Drift reports it;
- `unmeasured`: AWS needs a third-party credential to take the element.

**Where the knowledge lives.** `src/analyzer/drift-aws-spellings.ts`, `src/analyzer/drift-array-element-members.ts`, `src/provisioning/positional-list-classification.ts` and `src/provisioning/never-read-properties.ts`. `src/analyzer/drift-verbatim-paths.ts` holds the policy texts. Add a row from a measurement, never from a guess. Each holds the exact value AWS fills in, except what AWS picks per resource: the members of `FILLED_ON_READ` with `ANY_VALUE`, such as the start time of a DLM schedule or the volumes of an EMR instance fleet. Those compare only against a snapshot. The measured values are in `tests/fixtures/drift-measured-pairs-8997.json`.

## Measured: false drift found, now fixed (61 types)

- **Batch**: `JobDefinition`
- **Bedrock**: `Flow`
- **CertificateManager**: `AcmeEndpoint`
- **CloudFormation**: `WaitCondition`
- **CloudFront**: `Distribution`, `PublicKey`
- **CloudTrail**: `Trail`
- **CloudWatch**: `MetricStream`
- **CodePipeline**: `CustomActionType`, `Pipeline`
- **Cognito**: `IdentityPool`
- **Connect**: `IntegrationAssociation`, `RoutingProfile`
- **CustomerProfiles**: `SegmentDefinition`
- **DLM**: `LifecyclePolicy`
- **DocDB**: `DBCluster`
- **EC2**: `Instance`
- **EMR**: `InstanceFleetConfig`
- **ElastiCache**: `SubnetGroup`
- **ElasticLoadBalancing**: `LoadBalancer`
- **FSx**: `FileSystem`
- **GlobalAccelerator**: `CrossAccountAttachment`
- **Glue**: `Connection`, `Crawler`, `Database`, `Job`, `Table`, `Trigger`, `Workflow`
- **GuardDuty**: `Detector`
- **IAM**: `VirtualMFADevice`
- **ImageBuilder**: `DistributionConfiguration`, `ImageRecipe`
- **ElasticLoadBalancingV2**: `TargetGroup`
- **Lambda**: `EventSourceMapping`, `Url`
- **Lightsail**: `Instance`
- **Logs**: `ResourcePolicy`
- **MediaPackage**: `PackagingConfiguration`
- **MediaPackageV2**: `OriginEndpoint`
- **Neptune**: `DBClusterParameterGroup`, `DBParameterGroup`
- **NetworkFirewall**: `Firewall`
- **RDS**: `DBCluster`, `DBInstance`, `DBParameterGroup`, `DBProxy`, `DBProxyEndpoint`, `OptionGroup`
- **ResilienceHub**: `App`
- **Route53**: `HostedZone`, `RecordSet`
- **Route53Resolver**: `ResolverRule`
- **SSM**: `Parameter`
- **SageMaker**: `ModelPackage`
- **SecurityAgent**: `AgentSpace`
- **ServiceCatalog**: `CloudFormationProduct`
- **WAFv2**: `IPSet`, `RuleGroup`, `WebACL`
- **Wisdom**: `AIGuardrail`

## Measured: drift reported and kept (2 types)

- `AWS::ElastiCache::CacheCluster`: in us-west-2 AWS dropped the declared `NotificationTopicArn` at create; setting it again works, so the report is right.
- `AWS::Redshift::Cluster`: the declared snapshot copy is not enabled at create, as in CloudFormation, so the report is right.

`AWS::StepFunctions::StateMachine` is clean, except that a declared `DefinitionS3Location` is reported: no read returns it ([docs](../cli-drift.md)).

## Measured: no drift (379 types)

- **AccessAnalyzer**: `Analyzer`, `ArchiveRule`
- **Amplify**: `App`
- **ApiGateway**: `Account`, `ApiKey`, `Authorizer`, `ClientCertificate`, `Deployment`, `GatewayResponse`, `Method`, `Model`, `RequestValidator`, `Resource`, `RestApi`, `Stage`, `UsagePlan`, `UsagePlanKey`
- **ApiGatewayV2**: `Api`, `Authorizer`, `Integration`, `Route`, `Stage`, `VpcLink`
- **AppConfig**: `Application`, `ConfigurationProfile`, `Deployment`, `DeploymentStrategy`, `Environment`, `HostedConfigurationVersion`
- **AppSync**: `ApiKey`, `DataSource`, `FunctionConfiguration`, `GraphQLApi`, `GraphQLSchema`, `Resolver`
- **ApplicationAutoScaling**: `ScalableTarget`, `ScalingPolicy`
- **Assurance**: `Environment`
- **Athena**: `NamedQuery`, `WorkGroup`
- **AutoScaling**: `AutoScalingGroup`, `LifecycleHook`, `ScalingPolicy`, `ScheduledAction`
- **B2BI**: `Capability`, `Partnership`, `Profile`, `Transformer`
- **Backup**: `BackupPlan`, `BackupSelection`, `BackupVault`, `ReportPlan`
- **Batch**: `ComputeEnvironment`, `ConsumableResource`, `JobQueue`
- **Bedrock**: `AutomatedReasoningPolicy`, `DataAutomationLibrary`, `DataAutomationProject`
- **BedrockAgentCore**: `Browser`, `CodeInterpreter`, `Evaluator`, `Gateway`, `Harness`, `Runtime`, `RuntimeEndpoint`
- **Budgets**: `Budget`, `BudgetsAction`
- **CDK**: `Metadata`
- **Cassandra**: `Keyspace`, `Table`
- **CloudFormation**: `StackSet`, `WaitConditionHandle`
- **CloudFront**: `CachePolicy`, `CloudFrontOriginAccessIdentity`, `Function`, `KeyGroup`, `KeyValueStore`, `OriginAccessControl`, `OriginRequestPolicy`, `ResponseHeadersPolicy`
- **CloudWatch**: `Alarm`, `AnomalyDetector`, `CompositeAlarm`, `Dashboard`
- **CodeBuild**: `Project`, `ReportGroup`
- **CodeCommit**: `Repository`
- **CodeDeploy**: `Application`, `DeploymentGroup`
- **CodeStarConnections**: `Connection`
- **CodeStarNotifications**: `NotificationRule`
- **Cognito**: `ManagedLoginBranding`, `UserPool`, `UserPoolClient`, `UserPoolDomain`, `UserPoolGroup`, `UserPoolResourceServer`, `UserPoolUser`, `UserPoolUserToGroupAttachment`
- **Connect**: `ContactFlow`, `HoursOfOperation`, `Instance`, `InstanceStorageConfig`, `Queue`, `SecurityProfile`, `User`
- **ConnectCampaignsV2**: `InstanceOnboarding`
- **CredentialBroker**: `CredentialProvider`, `CredentialProviderPool`
- **CustomerProfiles**: `Domain`, `ObjectType`
- **DAX**: `ParameterGroup`, `SubnetGroup`
- **DMS**: `Endpoint`, `EventSubscription`
- **DSQL**: `Cluster`
- **DataSync**: `LocationObjectStorage`, `LocationS3`, `Task`
- **DataZone**: `Domain`, `Project`
- **DocDB**: `DBClusterParameterGroup`, `DBInstance`, `DBSubnetGroup`, `EventSubscription`, `GlobalCluster`
- **DynamoDB**: `GlobalTable`, `Table`
- **EC2**: `CapacityReservation`, `DHCPOptions`, `EIP`, `EIPAssociation`, `EgressOnlyInternetGateway`, `FlowLog`, `IPAM`, `IPAMPool`, `IPAMPoolCidr`, `InstanceEventWindow`, `InternetGateway`, `LaunchTemplate`, `NatGateway`, `NetworkAcl`, `NetworkAclEntry`, `NetworkInterface`, `PlacementGroup`, `PrefixList`, `Route`, `RouteTable`, `SecurityGroup`, `SecurityGroupEgress`, `SecurityGroupIngress`, `Subnet`, `SubnetCidrBlock`, `SubnetCidrReservation`, `SubnetNetworkAclAssociation`, `SubnetRouteTableAssociation`, `TransitGateway`, `TransitGatewayAttachment`, `TransitGatewayMeteringPolicy`, `TransitGatewayMeteringPolicyEntry`, `TransitGatewayVpcAttachment`, `VPC`, `VPCCidrBlock`, `VPCDHCPOptionsAssociation`, `VPCEndpoint`, `VPCGatewayAttachment`, `VPCPeeringConnection`, `VPNGateway`, `VPNGatewayRoutePropagation`, `VerifiedAccessEndpoint`, `VerifiedAccessGroup`, `VerifiedAccessInstance`, `VerifiedAccessTrustProvider`, `Volume`, `VolumeAttachment`
- **ECR**: `Repository`, `RepositoryCreationTemplate`
- **ECS**: `Cluster`, `ClusterCapacityProviderAssociations`, `Gateway`, `GatewayClusterAssociations`, `Service`, `TaskDefinition`
- **EFS**: `AccessPoint`, `FileSystem`, `MountTarget`
- **EKS**: `Addon`, `Cluster`, `Nodegroup`
- **EMR**: `Cluster`, `InstanceGroupConfig`
- **ElastiCache**: `ParameterGroup`, `ReplicationGroup`, `ServerlessCache`, `User`
- **ElasticBeanstalk**: `Application`, `ApplicationVersion`
- **ElasticLoadBalancingV2**: `Listener`, `ListenerRule`, `LoadBalancer`
- **Elasticsearch**: `Domain`
- **EventSchemas**: `Discoverer`, `Registry`, `Schema`
- **Events**: `ApiDestination`, `Archive`, `Connection`, `EventBus`, `EventBusPolicy`, `Rule`
- **Glue**: `DataCatalogEncryptionSettings`, `DataQualityRuleset`, `Registry`, `Schema`, `SecurityConfiguration`
- **GroundStation**: `Config`
- **HealthImaging**: `Datastore`
- **IAM**: `AccessKey`, `Group`, `GroupPolicy`, `InstanceProfile`, `ManagedPolicy`, `Policy`, `Role`, `RolePolicy`, `User`, `UserPolicy`, `UserToGroupAddition`
- **IVSChat**: `LoggingConfiguration`, `Room`
- **ImageBuilder**: `ImagePipeline`, `InfrastructureConfiguration`
- **IoT**: `ThingType`, `TopicRule`
- **IoTTwinMaker**: `ComponentType`, `Workspace`
- **KMS**: `Alias`, `Key`
- **Kinesis**: `Stream`, `StreamConsumer`
- **KinesisFirehose**: `DeliveryStream`
- **KinesisVideo**: `SignalingChannel`, `Stream`
- **LakeFormation**: `Resource`
- **Lambda**: `Alias`, `CapacityProvider`, `CodeSigningConfig`, `EventInvokeConfig`, `Function`, `LayerVersion`, `Permission`, `Version`, `WebFunction`
- **Lightsail**: `Alarm`, `Disk`
- **Location**: `APIKey`, `GeofenceCollection`, `Tracker`, `TrackerConsumer`
- **Logs**: `Delivery`, `DeliveryDestination`, `DeliverySource`, `Integration`, `LogAnomalyDetector`, `LogGroup`, `LogStream`, `MetricFilter`, `SubscriptionFilter`
- **MSK**: `Cluster`, `ClusterPolicy`, `Configuration`, `ServerlessCluster`
- **MediaLive**: `CloudWatchAlarmTemplate`, `CloudWatchAlarmTemplateGroup`
- **MediaPackage**: `PackagingGroup`
- **MediaPackageV2**: `Channel`, `ChannelGroup`
- **MediaTailor**: `PlaybackConfiguration`
- **MemoryDB**: `Cluster`, `SubnetGroup`, `User`
- **Neptune**: `DBCluster`, `DBInstance`, `DBSubnetGroup`
- **NeptuneGraph**: `Graph`
- **NetworkFirewall**: `FirewallPolicy`
- **NetworkManager**: `Device`, `GlobalNetwork`, `Site`
- **Omics**: `Workflow`, `WorkflowVersion`
- **OpenSearchServerless**: `AccessPolicy`, `Collection`, `Index`, `SecurityPolicy`
- **OpenSearchService**: `Application`, `Domain`
- **Pipes**: `Pipe`
- **RDS**: `DBClusterEndpoint`, `DBClusterParameterGroup`, `DBProxyTargetGroup`, `DBSubnetGroup`, `GlobalCluster`
- **Redshift**: `ClusterSubnetGroup`
- **RedshiftServerless**: `Namespace`, `Workgroup`
- **ResilienceHub**: `ResiliencyPolicy`
- **ResourceGroups**: `Group`
- **Route53**: `CidrCollection`, `HealthCheck`, `RecordSetGroup`
- **Route53Resolver**: `FirewallDomainList`, `FirewallRuleGroup`, `FirewallRuleGroupAssociation`
- **S3**: `AccessPoint`, `Bucket`, `BucketPolicy`, `StorageLens`
- **S3Express**: `DirectoryBucket`
- **S3Files**: `FileSystem`
- **S3Tables**: `Namespace`, `Table`, `TableBucket`
- **S3Vectors**: `Index`, `VectorBucket`
- **SES**: `ConfigurationSet`, `ConfigurationSetEventDestination`, `EmailIdentity`, `ReceiptRule`, `ReceiptRuleSet`
- **SMSVOICE**: `OptOutList`, `ProtectConfiguration`, `RcsAgent`
- **SNS**: `Subscription`, `Topic`, `TopicPolicy`
- **SQS**: `Queue`, `QueuePolicy`
- **SSM**: `Association`, `Document`, `MaintenanceWindow`, `MaintenanceWindowTarget`, `MaintenanceWindowTask`, `PatchBaseline`
- **SageMaker**: `FeatureGroup`, `Image`, `ModelPackageGroup`
- **Scheduler**: `Schedule`, `ScheduleGroup`
- **SecretsManager**: `ResourcePolicy`, `RotationSchedule`, `Secret`, `SecretTargetAttachment`
- **SecurityAgent**: `TargetDomain`
- **ServiceCatalog**: `Portfolio`, `PortfolioPrincipalAssociation`, `PortfolioProductAssociation`
- **ServiceDiscovery**: `HttpNamespace`, `PrivateDnsNamespace`, `PublicDnsNamespace`
- **StepFunctions**: `Activity`, `StateMachine`, `StateMachineVersion`
- **StorageGateway**: `NFSFileShare`, `SMBFileShare`
- **Synthetics**: `Canary`
- **VerifiedPermissions**: `PolicyStore`
- **VpcLattice**: `Listener`, `ResourceConfiguration`, `ResourceGateway`, `Rule`, `Service`, `ServiceNetwork`, `ServiceNetworkVpcAssociation`, `TargetGroup`
- **WAFv2**: `RegexPatternSet`, `WebACLAssociation`
- **Wisdom**: `Assistant`
- **XRay**: `SamplingRule`

## Measured: listed as not compared

- `AWS::ServiceDiscovery::Service`, and an `AWS::SSM::Parameter` whose value is a secret.

`AWS::CloudFormation::Stack` and custom resources are skipped by design. `AWS::Serverless::*` never reaches a deploy: the transform replaces it.

## Not measurable here (4 types)

- `AWS::CertificateManager::Certificate`: needs a domain this account owns.
- `AWS::WorkspacesInstances::Volume`: needs a service-linked role of an enrolled account.
- `AWS::WorkspacesInstances::VolumeAssociation`: needs a service-linked role of an enrolled account.
- `AWS::WorkspacesInstances::WorkspaceInstance`: needs a service-linked role of an enrolled account.

## Not measured, though a fixture declares the type (24 types)

- `AWS::CloudFormation::HookTypeConfig`: needs a registered hook type.
- `AWS::Connect::ContactFlowVersion`: its fixture was not part of the run.
- `AWS::ConnectCampaignsV2::Campaign`: its fixture was not part of the run.
- `AWS::ConnectCampaignsV2::InstanceIntegration`: its fixture was not part of the run.
- `AWS::EC2::Host`: its fixture was not part of the run.
- `AWS::ECR::ReplicationConfiguration`: needs a second registry or Region; it sets the whole registry.
- `AWS::ElasticBeanstalk::Environment`: the solution stack the fixture names is retired.
- `AWS::ElasticLoadBalancingV2::ListenerCertificate`: needs an imported certificate.
- `AWS::ElasticLoadBalancingV2::TrustStore`: needs a CA bundle in a bucket.
- `AWS::FSx::Volume`: its fixture was not part of the run.
- `AWS::GameLift::GameServerGroup`: its fixture was not part of the run.
- `AWS::KMS::ReplicaKey`: needs a multi-Region primary key in another Region.
- `AWS::Lambda::LayerVersionPermission`: its fixture was not part of the run.
- `AWS::Lambda::MicrovmImage`: the image build failed.
- `AWS::Lambda::NetworkConnector`: its fixture was not part of the run.
- `AWS::Lambda::WebFunctionEndpoint`: CREATE refused the revision.
- `AWS::Lambda::WebFunctionRevision`: CREATE refused the revision.
- `AWS::Route53::QueryLoggingConfig`: takes a log group in us-east-1 only.
- `AWS::SCN::Dataset`: exists in us-east-1 only, where the audit deployed one fixture.
- `AWS::SCN::Instance`: exists in us-east-1 only, where the audit deployed one fixture.
- `AWS::SCN::Namespace`: exists in us-east-1 only, where the audit deployed one fixture.
- `AWS::SageMaker::Domain`: its fixture was not part of the run.
- `AWS::ServiceCatalog::CloudFormationProvisionedProduct`: its fixture was not part of the run.
- `AWS::ServiceCatalog::ResourceUpdateConstraint`: its fixture was not part of the run.

## Not measured

Every other type: no integ fixture was found to declare it.
