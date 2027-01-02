import {
  none,
  noop,
  tested,
  handled,
  perms,
  SCHEMA,
  P,
  T,
  type DeleteBlockerRow,
} from './delete-blocker-inventory-shape.js';

export const SERVICE_ROWS: readonly DeleteBlockerRow[] = [
  {
    type: 'AWS::AutoScaling::AutoScalingGroup',
    source: perms(
      'autoscaling:UpdateAutoScalingGroup, autoscaling:DeleteAutoScalingGroup, autoscaling:Describe*'
    ),
    blockers: [
      handled(
        'running instances (scaled to 0 first)',
        `${P}asg/delete.ts`,
        'scaleInThenDelete',
        `${T}providers/asg-delete-scale-in-6466.test.ts`,
        'scales the group to 0, waits for its instances to terminate, then deletes it without ForceDelete'
      ),
      handled(
        'scale-in protection ECS left on idle instances (turned off after the scale to 0)',
        `${P}asg/ecs-managed-protection.ts`,
        'SetInstanceProtectionCommand',
        `${T}providers/asg-delete-ecs-protection-9123.test.ts`,
        'scales the group to 0, turns the protection of its idle instances off, then deletes it'
      ),
    ],
  },
  {
    type: 'AWS::ECS::Service',
    source:
      'https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_DeleteService.html (force deletes a service with running tasks; handler permissions: ecs:DeleteService, ecs:DescribeServices)',
    blockers: [
      handled(
        'running tasks (a forced delete)',
        `${P}ecs/service-delete.ts`,
        'force: true',
        `${T}ecs-provider.test.ts`,
        'should scale down to 0 then delete with force'
      ),
    ],
    beyondCfn: [
      'scales the service to desiredCount 0 before the forced delete, which stops the same tasks',
    ],
  },
  {
    type: 'AWS::ECS::Cluster',
    source: perms('ecs:DeleteCluster, ecs:DescribeClusters'),
    blockers: [
      handled(
        'tasks of a deleted service that are still stopping (waited for)',
        `${P}ecs/cluster-task-definition.ts`,
        'ClusterContainsTasksException',
        `${T}ecs-provider.test.ts`,
        'waits while they are stopping, then deletes it'
      ),
    ],
  },
  none(
    'AWS::ECS::TaskDefinition',
    'DeregisterTaskDefinitionCommand',
    perms('ecs:DeregisterTaskDefinition (the delete itself)')
  ),
  none(
    'AWS::EC2::Instance',
    'TerminateInstancesCommand',
    perms('ec2:TerminateInstances, ec2:Describe*, ssm:DescribeAssociation, ssm:ListAssociations'),
    [
      "deletes the instance's own declared SSM associations, which CloudFormation leaves on the terminated instance",
    ]
  ),
  {
    type: 'AWS::EC2::EIP',
    source:
      'https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ReleaseAddress.html (a non-default VPC address must be disassociated first; handler permissions include ec2:DisassociateAddress)',
    blockers: [
      handled(
        'any association: its own InstanceId, an EIPAssociation, or one made outside cdkd',
        `${P}ec2/igw-eip.ts`,
        'disassociateBeforeRelease',
        `${T}ec2-eip-delete-disassociate-6715.test.ts`,
        'disassociates its own instance association after an InUse refusal, then releases'
      ),
      handled(
        'the association a deleted load balancer still holds',
        `${P}ec2/igw-eip.ts`,
        'releaseOnceLetGo',
        `${T}ec2-eip-service-hold-9305.test.ts`,
        'waits until AWS shows no association, then releases'
      ),
    ],
  },
  none('AWS::EC2::VPC', 'DeleteVpcCommand', perms('ec2:DeleteVpc, ec2:DescribeVpcs')),
  none('AWS::EC2::Subnet', 'DeleteSubnetCommand', perms('ec2:DescribeSubnets, ec2:DeleteSubnet'), [
    'deletes Lambda-managed ENIs still in the subnet while DeleteSubnet reports a dependency',
  ]),
  none(
    'AWS::EC2::SecurityGroup',
    'DeleteSecurityGroupCommand',
    perms('ec2:DescribeSecurityGroups, ec2:DeleteSecurityGroup, ec2:DescribeInstances'),
    [
      'deletes Lambda-managed ENIs still on the group while DeleteSecurityGroup reports a dependency',
    ]
  ),
  none(
    'AWS::EC2::InternetGateway',
    'DeleteInternetGatewayCommand',
    perms('ec2:DeleteInternetGateway (the attachment is its own resource)')
  ),
  none(
    'AWS::EC2::VPCGatewayAttachment',
    'DetachInternetGatewayCommand',
    perms('ec2:DetachInternetGateway, ec2:DetachVpnGateway (the delete itself)')
  ),
  none(
    'AWS::EC2::NatGateway',
    'DeleteNatGatewayCommand',
    perms('ec2:DeleteNatGateway, ec2:DescribeNatGateways')
  ),
  none(
    'AWS::EC2::VPCEndpoint',
    'DeleteVpcEndpointsCommand',
    perms(
      'ec2:DeleteVpcEndpoints, ec2:DescribeVpcEndpoints, ec2:DeleteTags (the endpoint is deleted with its network interfaces and route-table entries; the handler, like delete(), waits until it is gone)'
    )
  ),
  none(
    'AWS::LakeFormation::DataLakeSettings',
    'PutDataLakeSettingsCommand',
    perms(
      'lakeformation:GetDataLakeSettings, lakeformation:PutDataLakeSettings (the delete itself)'
    )
  ),
  none(
    'AWS::EC2::TransitGatewayMeteringPolicy',
    'DeleteTransitGatewayMeteringPolicyCommand',
    perms(
      'ec2:DeleteTransitGatewayMeteringPolicy, ec2:DescribeTransitGatewayMeteringPolicies, ec2:DeleteTags (EC2 deletes the policy with any entry still on it, measured in #8878)'
    )
  ),
  none('AWS::EC2::RouteTable', 'DeleteRouteTableCommand', perms('ec2:DeleteRouteTable')),
  none('AWS::EC2::Route', 'DeleteRouteCommand', perms('ec2:DeleteRoute')),
  none(
    'AWS::EC2::SubnetRouteTableAssociation',
    'DisassociateRouteTableCommand',
    perms('ec2:DisassociateRouteTable (the delete itself)')
  ),
  none(
    'AWS::EC2::VPNGatewayRoutePropagation',
    'DisableVgwRoutePropagationCommand',
    perms('ec2:DisableVgwRoutePropagation (the delete itself), ec2:DescribeRouteTables')
  ),
  none(
    'AWS::EC2::SecurityGroupIngress',
    'RevokeSecurityGroupIngressCommand',
    perms('ec2:RevokeSecurityGroupIngress (the delete itself)')
  ),
  none(
    'AWS::EC2::NetworkAcl',
    'DeleteNetworkAclCommand',
    perms('ec2:DeleteNetworkAcl, ec2:DeleteTags')
  ),
  none(
    'AWS::EC2::NetworkAclEntry',
    'DeleteNetworkAclEntryCommand',
    perms('ec2:DeleteNetworkAclEntry')
  ),
  none(
    'AWS::EC2::SubnetNetworkAclAssociation',
    'ReplaceNetworkAclAssociationCommand',
    perms('ec2:ReplaceNetworkAclAssociation (the delete itself)')
  ),
  none(
    'AWS::EMR::Cluster',
    'TerminateJobFlowsCommand',
    perms('elasticmapreduce:TerminateJobFlows, elasticmapreduce:DescribeCluster')
  ),
  {
    type: 'AWS::EMR::InstanceGroupConfig',
    source: perms(
      "elasticmapreduce:ModifyInstanceGroups, elasticmapreduce:RemoveAutoScalingPolicy (#6751 probe: CloudTrail shows the handler sending RemoveAutoScalingPolicy, then ModifyInstanceGroups to 0. Without the removal the scale-in still succeeds, but the policy's alarm and scaling target outlive the group. cdkd removes only a declared AutoScalingPolicy; one attached out of band stays)"
    ),
    blockers: [
      handled(
        'an automatic scaling policy',
        `${P}emr-instance-group-config/remove-scaling-policy.ts`,
        'RemoveAutoScalingPolicyCommand',
        `${T}emr-instance-group-delete-scaling-policy-6751.test.ts`,
        'removes the automatic scaling policy before scaling the TASK group to 0'
      ),
    ],
  },
  none(
    'AWS::EMR::InstanceFleetConfig',
    'ModifyInstanceFleetCommand',
    perms('elasticmapreduce:ModifyInstanceFleet (the resize to 0 is the delete)')
  ),
  none(
    'AWS::BedrockAgentCore::Runtime',
    'DeleteAgentRuntimeCommand',
    perms(
      'bedrock-agentcore:DeleteAgentRuntime, bedrock-agentcore:DeleteAgentRuntimeEndpoint, bedrock-agentcore:DeleteWorkloadIdentity (#6751 probe: with an endpoint added out of band, the stack delete failed with "This agent has endpoints that must be deleted before the agent can be removed", as a plain DeleteAgentRuntime does; the service deleted the workload identity with the runtime)'
    )
  ),
  noop(
    'AWS::BedrockAgentCore::Browser',
    `${SCHEMA} (NON_PROVISIONABLE: a read-only schema of the AWS-owned default browser, with no delete handler)`
  ),
  noop(
    'AWS::BedrockAgentCore::CodeInterpreter',
    `${SCHEMA} (NON_PROVISIONABLE: a read-only schema of the AWS-owned default code interpreter, with no delete handler)`
  ),
  none(
    'AWS::BedrockAgentCore::Evaluator',
    'DeleteEvaluatorCommand',
    perms('bedrock-agentcore:DeleteEvaluator')
  ),
  none(
    'AWS::Lambda::Function',
    'DeleteFunctionCommand',
    perms(
      'lambda:DeleteFunction, lambda:GetFunction, ec2:DescribeNetworkInterfaces (#6751 probe: deleting a VPC function, the handler only polled DescribeNetworkInterfaces until Lambda itself deleted the ENI, then completed; CloudTrail shows no handler DeleteNetworkInterface)'
    ),
    [
      "detaches the VPC config, then deletes the function's ENIs Lambda leaves behind, where the handler waits for Lambda to release them",
    ]
  ),
  none(
    'AWS::Lambda::Permission',
    'RemovePermissionCommand',
    perms('lambda:RemovePermission (the delete itself)')
  ),
  none(
    'AWS::Lambda::Url',
    'DeleteFunctionUrlConfigCommand',
    perms('lambda:DeleteFunctionUrlConfig')
  ),
  none(
    'AWS::Lambda::EventSourceMapping',
    'DeleteEventSourceMappingCommand',
    perms('lambda:DeleteEventSourceMapping, lambda:GetEventSourceMapping')
  ),
  none(
    'AWS::Lambda::LayerVersion',
    'DeleteLayerVersionCommand',
    perms('lambda:DeleteLayerVersion')
  ),
  none(
    'AWS::Lambda::Version',
    'DeleteFunctionCommand',
    perms(
      'lambda:DeleteFunction, lambda:GetFunctionConfiguration (the version ARN; SDK provider is emulator-only)'
    )
  ),
  none(
    'AWS::Lambda::Alias',
    'DeleteAliasCommand',
    perms('lambda:DeleteAlias, lambda:GetAlias (SDK provider is emulator-only)')
  ),
  none(
    'AWS::Lambda::EventInvokeConfig',
    'DeleteFunctionEventInvokeConfigCommand',
    perms('lambda:DeleteFunctionEventInvokeConfig')
  ),
  none(
    'AWS::Lambda::MicrovmImage',
    'DeleteMicrovmImageCommand',
    perms('lambda:DeleteMicrovmImage')
  ),
  none(
    'AWS::Lambda::WebFunctionRevision',
    'DeleteWebFunctionRevisionCommand',
    perms('lambda:DeleteWebFunctionRevision')
  ),
  none(
    'AWS::Lambda::WebFunctionEndpoint',
    'DeleteWebFunctionEndpointCommand',
    perms('lambda:DeleteWebFunctionEndpoint')
  ),
  none(
    'AWS::Lambda::NetworkConnector',
    'DeleteNetworkConnectorCommand',
    perms('lambda:DeleteNetworkConnector')
  ),
  none(
    'AWS::StepFunctions::StateMachine',
    'DeleteStateMachineCommand',
    perms('states:DeleteStateMachine')
  ),
  none(
    'AWS::Pipes::Pipe',
    'DeletePipeCommand',
    perms('pipes:DeletePipe, pipes:DescribePipe, logs:DeleteLogDelivery (service-managed delivery)')
  ),
  none('AWS::Scheduler::Schedule', 'DeleteScheduleCommand', perms('scheduler:DeleteSchedule')),

  {
    type: 'AWS::Events::Rule',
    source: perms('events:ListTargetsByRule, events:RemoveTargets, events:DeleteRule'),
    blockers: [
      handled(
        'its targets',
        `${P}eventbridge-rule/delete.ts`,
        'RemoveTargetsCommand',
        `${T}eventbridge-rule-provider.test.ts`,
        'should remove targets and delete rule'
      ),
    ],
    beyondCfn: [
      'removes a target added outside the stack, which the handler refuses over ("Rule can\'t be deleted since it has targets", 2026-12-23 A/B); only the link goes, not what the target points to',
    ],
  },
  none(
    'AWS::Events::EventBus',
    'DeleteEventBusCommand',
    perms(
      'events:DeleteEventBus, events:RemovePermission, events:UpdateEventBus (a policy does not block the delete; rules do, and are refused)'
    )
  ),
  none('AWS::Events::Archive', 'DeleteArchiveCommand', perms('events:DeleteArchive')),
  none(
    'AWS::Connect::Instance',
    'DeleteInstanceCommand',
    perms(
      "connect:DeleteInstance, connect:DescribeInstance, connect:UntagResource, ds:DeleteDirectory, ds:UnauthorizeApplication, ds:DescribeDirectories (the ds:* grants serve DeleteInstance removing the Connect-managed directory itself; the instance's storage configs, flows and integrations are records of their own, deleted first)"
    )
  ),
  {
    type: 'AWS::FraudDetector::Detector',
    source: perms(
      'frauddetector:DeleteDetectorVersion, frauddetector:DeleteRule, frauddetector:DeleteDetector, frauddetector:DeleteEventType, frauddetector:DeleteVariable, frauddetector:DeleteLabel, frauddetector:DeleteEntityType, frauddetector:DeleteOutcome, frauddetector:Get*, frauddetector:DescribeDetector (Fraud Detector refuses to delete a detector with a version or a rule, measured in #9003)'
    ),
    blockers: [
      handled(
        'detector versions, an ACTIVE one included, and rule versions',
        `${P}frauddetector-detector/versions.ts`,
        'removeDetector',
        `${T}frauddetector-detector-provider.test.ts`,
        'deactivates the ACTIVE version, then deletes versions, rules, the detector and what it created'
      ),
    ],
    beyondCfn: [
      'deletes the inline outcomes it created, which CloudFormation leaves in AWS on every stack delete (measured in #9003)',
    ],
  },
  none(
    'AWS::GameLift::GameServerGroup',
    'DeleteGameServerGroupCommand',
    perms(
      "gamelift:DeleteGameServerGroup, gamelift:DescribeGameServerGroup, autoscaling:DeleteAutoScalingGroup, autoscaling:SetInstanceProtection, autoscaling:ResumeProcesses (the autoscaling:* grants serve DeleteGameServerGroup removing the group's own Auto Scaling group, which the recorded DeleteOption RETAIN keeps; active game servers are the user's DeleteOption FORCE_DELETE choice, forwarded)"
    )
  ),
  none(
    'AWS::Logs::LogGroup',
    'DeleteLogGroupCommand',
    perms(
      'logs:DeleteLogGroup, logs:DeleteDataProtectionPolicy (the group is deleted with its policy)'
    )
  ),
  none(
    'AWS::Logs::DeliverySource',
    'DeleteDeliverySourceCommand',
    perms('logs:DeleteDeliverySource')
  ),
  none('AWS::Logs::Delivery', 'DeleteDeliveryCommand', perms('logs:DeleteDelivery')),
  none(
    'AWS::Logs::DeliveryDestination',
    'DeleteDeliveryDestinationCommand',
    "https://docs.aws.amazon.com/AmazonCloudWatchLogs/latest/APIReference/API_DeleteDeliveryDestination.html (#6751 probe: DeleteDeliveryDestination succeeded with a delivery destination policy attached, and the policy went with it; the handler's logs:DeleteDeliveryDestinationPolicy clears nothing the delete needs)"
  ),
  none('AWS::CloudWatch::Alarm', 'DeleteAlarmsCommand', perms('cloudwatch:DeleteAlarms')),
  none('AWS::Lightsail::Alarm', 'DeleteAlarmCommand', perms('lightsail:DeleteAlarm')),
  none(
    'AWS::CloudWatch::AnomalyDetector',
    'DeleteAnomalyDetectorCommand',
    'https://docs.aws.amazon.com/AmazonCloudWatch/latest/APIReference/API_DeleteAnomalyDetector.html (no registry delete handler; no precondition)'
  ),
  none('AWS::CloudTrail::Trail', 'DeleteTrailCommand', perms('CloudTrail:DeleteTrail'), [
    'stops logging before DeleteTrail',
  ]),
  none(
    'AWS::DLM::LifecyclePolicy',
    'DeleteLifecyclePolicyCommand',
    perms('dlm:DeleteLifecyclePolicy')
  ),
  none('AWS::Budgets::Budget', 'DeleteBudgetCommand', perms('budgets:ModifyBudget')),

  {
    type: 'AWS::Route53::HostedZone',
    source: perms(
      'route53:ListQueryLoggingConfigs, route53:DeleteQueryLoggingConfig, route53:UpdateHostedZoneFeatures, route53:DeleteHostedZone (no record deletion)'
    ),
    blockers: [
      handled(
        'its query logging configuration',
        `${P}route53/zone-config.ts`,
        'DeleteQueryLoggingConfigCommand',
        `${T}route53-hosted-zone-delete-started-4946.test.ts`,
        'marks a refused DeleteHostedZone once a query logging config was deleted'
      ),
      handled(
        'accelerated recovery',
        `${P}route53/hosted-zone-delete.ts`,
        'ensureAcceleratedRecoveryDisabledForDelete',
        `${T}route53-provider.test.ts`,
        'disables AcceleratedRecovery and waits for DISABLED before DeleteHostedZone'
      ),
    ],
  },
  none(
    'AWS::Route53::RecordSet',
    'ChangeResourceRecordSetsCommand',
    perms('route53:ChangeResourceRecordSets (the delete itself)')
  ),
  none(
    'AWS::Route53::RecordSetGroup',
    'ChangeResourceRecordSetsCommand',
    'https://docs.aws.amazon.com/Route53/latest/APIReference/API_ChangeResourceRecordSets.html (no registry delete handler; the delete is a DELETE change batch)'
  ),
  {
    type: 'AWS::CloudFront::Distribution',
    source:
      'https://docs.aws.amazon.com/cloudfront/latest/APIReference/API_DeleteDistribution.html (a distribution must be disabled and deployed first; the legacy handler permission list omits UpdateDistribution)',
    blockers: [
      handled(
        'an enabled distribution (disabled, then deployed)',
        `${P}cloudfront-distribution/delete.ts`,
        'UpdateDistributionCommand',
        `${T}cloudfront-distribution-provider.test.ts`,
        'should disable first if enabled, then delete with IfMatch'
      ),
    ],
  },
  none(
    'AWS::CloudFront::CloudFrontOriginAccessIdentity',
    'DeleteCloudFrontOriginAccessIdentityCommand',
    perms('cloudfront:DeleteCloudFrontOriginAccessIdentity')
  ),
  none(
    'AWS::CloudFront::OriginAccessControl',
    'DeleteOriginAccessControlCommand',
    perms('cloudfront:DeleteOriginAccessControl')
  ),
  none(
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    'DeleteLoadBalancerCommand',
    perms('elasticloadbalancing:DeleteLoadBalancer (deletion protection is not cleared)')
  ),
  none(
    'AWS::ElasticLoadBalancingV2::TargetGroup',
    'DeleteTargetGroupCommand',
    perms('elasticloadbalancing:DeleteTargetGroup'),
    [
      'on the SDK route, first detaches an ECS service of this stack that kept the target group as a removed LoadBalancers entry (UpdateService), where CloudFormation deletes it under the service and leaves the service pointing at nothing (go-to-k/cdkd#7538)',
    ]
  ),
  none(
    'AWS::ElasticLoadBalancingV2::Listener',
    'DeleteListenerCommand',
    perms('elasticloadbalancing:DeleteListener')
  ),
  none(
    'AWS::ElasticLoadBalancingV2::ListenerRule',
    'DeleteRuleCommand',
    perms(
      'elasticloadbalancing:DeleteRule, elasticloadbalancing:DescribeRules (SDK provider is emulator-only)'
    )
  ),
  none(
    'AWS::ElasticLoadBalancingV2::ListenerCertificate',
    'RemoveListenerCertificatesCommand',
    'https://docs.aws.amazon.com/elasticloadbalancing/latest/APIReference/API_RemoveListenerCertificates.html (no registry delete handler; the delete is RemoveListenerCertificates, which never removes the default certificate)'
  ),
  none(
    'AWS::WAFv2::WebACL',
    'DeleteWebACLCommand',
    perms('wafv2:DeleteWebACL, wafv2:GetWebACL (no DisassociateWebACL)')
  ),
  none(
    'AWS::CertificateManager::Certificate',
    'DeleteCertificateCommand',
    perms('acm:DeleteCertificate, acm:DescribeCertificate')
  ),
  none(
    'AWS::ServiceDiscovery::PrivateDnsNamespace',
    'DeleteNamespaceCommand',
    perms('servicediscovery:DeleteNamespace, servicediscovery:GetOperation')
  ),
  none(
    'AWS::ServiceDiscovery::HttpNamespace',
    'DeleteNamespaceCommand',
    perms('servicediscovery:DeleteNamespace, servicediscovery:GetOperation')
  ),
  none(
    'AWS::ServiceDiscovery::PublicDnsNamespace',
    'DeleteNamespaceCommand',
    perms('servicediscovery:DeleteNamespace, servicediscovery:GetOperation')
  ),
  none(
    'AWS::ServiceDiscovery::Service',
    'DeleteServiceCommand',
    perms('servicediscovery:DeleteService (no DeregisterInstance)'),
    [
      'on the SDK route, first detaches an ECS service of this stack that kept the Cloud Map service as a removed ServiceRegistries entry (UpdateService), then on the refusal "Service contains registered instances" waits for its tasks to deregister and deletes once more, where CloudFormation leaves the Cloud Map service live (go-to-k/cdkd#7538)',
    ]
  ),

  noop(
    'AWS::ApiGateway::Account',
    'https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-apigateway-account.html ("When you delete a stack containing this resource, API Gateway can still assume the provided IAM role to write API logs to CloudWatch Logs"; the handler\'s only delete permission is apigateway:GET, so the account\'s CloudWatchRoleArn stays set, #7322)'
  ),
  none('AWS::ApiGateway::Authorizer', 'DeleteAuthorizerCommand', perms('apigateway:DELETE')),
  none('AWS::ApiGateway::Resource', 'DeleteResourceCommand', perms('apigateway:DELETE')),
  none(
    'AWS::ApiGateway::Deployment',
    'DeleteDeploymentCommand',
    perms('apigateway:GET, apigateway:DELETE'),
    [
      'on the refusal "Active stages with canary settings pointing to this deployment", detaches a stage of this stack that kept a removed canary on it and deletes once more, where CloudFormation leaves the deployment live (go-to-k/cdkd#7538)',
    ]
  ),
  none('AWS::ApiGateway::Stage', 'DeleteStageCommand', perms('apigateway:DELETE')),
  none('AWS::ApiGateway::Method', 'DeleteMethodCommand', perms('apigateway:DELETE')),
  none('AWS::ApiGateway::RestApi', 'DeleteRestApiCommand', perms('apigateway:DELETE')),
  none('AWS::ApiGatewayV2::Api', 'DeleteApiCommand', perms('apigateway:GET, apigateway:DELETE')),
  none('AWS::ApiGatewayV2::Stage', 'DeleteStageCommand', perms('apigateway:DELETE')),
  none(
    'AWS::ApiGatewayV2::Integration',
    'DeleteIntegrationCommand',
    perms('apigateway:GET, apigateway:DELETE')
  ),
  none(
    'AWS::ApiGatewayV2::Route',
    'DeleteRouteCommand',
    perms('apigateway:GET, apigateway:DELETE')
  ),
  none(
    'AWS::ApiGatewayV2::Authorizer',
    'DeleteAuthorizerCommand',
    perms('apigateway:GET, apigateway:DELETE')
  ),
  none('AWS::AppSync::GraphQLApi', 'DeleteGraphqlApiCommand', perms('appsync:DeleteGraphqlApi')),
  noop('AWS::AppSync::GraphQLSchema', perms('(none listed)')),
  none('AWS::AppSync::DataSource', 'DeleteDataSourceCommand', perms('appsync:DeleteDataSource')),
  none('AWS::AppSync::Resolver', 'DeleteResolverCommand', perms('appsync:DeleteResolver')),
  none('AWS::AppSync::ApiKey', 'DeleteApiKeyCommand', perms('appsync:DeleteApiKey')),

  {
    type: 'AWS::Glue::Crawler',
    source: perms('glue:StopCrawler, glue:DeleteCrawler, glue:GetCrawler'),
    blockers: [
      handled(
        'a running crawl',
        `${P}glue/crawler.ts`,
        'StopCrawlerCommand',
        `${T}providers/glue-provider.test.ts`,
        'delete: stops a running crawler and retries DeleteCrawler'
      ),
    ],
  },
  none(
    'AWS::Glue::Database',
    'DeleteDatabaseCommand',
    perms(
      'glue:DeleteDatabase, glue:GetDatabase, glue:DeleteConnection, glue:GetConnection (#6751 probe: with a table added out of band, CloudTrail shows the handler sending only GetDatabase and DeleteDatabase. A FederatedDatabase needs a federation-capable connection and was not probed)'
    )
  ),
  none('AWS::Glue::Table', 'DeleteTableCommand', perms('glue:DeleteTable, glue:GetTable')),
  none('AWS::Glue::Workflow', 'DeleteWorkflowCommand', perms('glue:DeleteWorkflow')),
  none(
    'AWS::Glue::SecurityConfiguration',
    'DeleteSecurityConfigurationCommand',
    perms('glue:DeleteSecurityConfiguration')
  ),
  none('AWS::Glue::Job', 'DeleteJobCommand', perms('glue:DeleteJob')),
  none('AWS::Glue::Connection', 'DeleteConnectionCommand', perms('glue:DeleteConnection')),
  none('AWS::Glue::Trigger', 'DeleteTriggerCommand', perms('glue:DeleteTrigger')),
  none(
    'AWS::CodeBuild::Project',
    'DeleteProjectCommand',
    perms(
      'codebuild:DeleteProject, codebuild:BatchGetProjects, codebuild:DeleteWebhook (#6751 probe: with a webhook attached, CloudTrail shows the handler sending only BatchGetProjects and DeleteProject, and DeleteProject succeeds with a webhook)'
    )
  ),
  none(
    'AWS::CodeCommit::Repository',
    'DeleteRepositoryCommand',
    perms('codecommit:DeleteRepository')
  ),
  none(
    'AWS::AppConfig::Environment',
    'DeleteEnvironmentCommand',
    perms(
      "appconfig:GetEnvironment, appconfig:DeleteEnvironment (#6751 probe: CloudTrail shows the handler's DeleteEnvironment carrying no DeletionProtectionCheck, so the account default applies, as when cdkd sends none)"
    )
  ),
  tested(
    'AWS::CloudFormation::Stack',
    perms('cloudformation:DescribeStacks, cloudformation:DeleteStack (the delete itself)'),
    `${T}nested-stack-provider.test.ts`,
    'routes through runDestroyForStack with skipConfirmation=true when child state exists'
  ),
  noop(
    'AWS::CloudFormation::WaitCondition',
    `${SCHEMA} (NON_PROVISIONABLE: no delete handler; nothing exists in AWS to remove)`
  ),
  tested(
    'AWS::CloudFormation::WaitConditionHandle',
    `${SCHEMA} (NON_PROVISIONABLE: no delete handler; the handle is a presigned URL)`,
    `${T}providers/wait-condition-handle-provider.test.ts`,
    'removes the signals behind a URL cdkd issued',
    ['deletes the signal object cdkd keeps in its state bucket for the handle']
  ),
  none(
    'AWS::Cognito::UserPool',
    'DeleteUserPoolCommand',
    perms(
      'cognito-idp:DeleteUserPool (a domain is its own resource; deletion protection is not cleared)'
    )
  ),
];
