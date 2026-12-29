import * as cdk from 'aws-cdk-lib';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as backup from 'aws-cdk-lib/aws-backup';
import * as batch from 'aws-cdk-lib/aws-batch';
import * as ce from 'aws-cdk-lib/aws-ce';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as elb from 'aws-cdk-lib/aws-elasticloadbalancing';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as codecommit from 'aws-cdk-lib/aws-codecommit';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dlm from 'aws-cdk-lib/aws-dlm';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as emrserverless from 'aws-cdk-lib/aws-emrserverless';
import * as events from 'aws-cdk-lib/aws-events';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53resolver from 'aws-cdk-lib/aws-route53resolver';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';
import { addPolicies } from './policies.ts';

const NAME = 'CdkdDriftNoSnapshotSpellings';
const ZONE = 'cdkd-drift-no-snapshot.example.internal';

/** Every value here is one AWS returns in another spelling, order or with members filled in. */
export class DriftNoSnapshotSpellingsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const key = new kms.Key(this, 'Key', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });
    new kms.CfnAlias(this, 'KeyAlias', { aliasName: `alias/${NAME}`, targetKeyId: key.keyArn });
    new kms.Key(this, 'OtherKey', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });

    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('codebuild.amazonaws.com'),
        new iam.ServicePrincipal('dlm.amazonaws.com'),
        new iam.ServicePrincipal('events.amazonaws.com'),
        new iam.ServicePrincipal('glue.amazonaws.com'),
        new iam.ServicePrincipal('lambda.amazonaws.com'),
        new iam.ServicePrincipal('scheduler.amazonaws.com')
      ),
    });

    const project = {
      serviceRole: role.roleArn,
      artifacts: { type: 'NO_ARTIFACTS' },
      source: { type: 'NO_SOURCE', buildSpec: 'version: 0.2\nphases: {build: {commands: [echo]}}\n' },
      environment: {
        type: 'LINUX_CONTAINER',
        computeType: 'BUILD_GENERAL1_SMALL',
        image: 'aws/codebuild/standard:7.0',
      },
    };
    new codebuild.CfnProject(this, 'Build', { ...project, encryptionKey: key.keyId });
    const artifacts = new s3.CfnBucket(this, 'Artifacts', {
      analyticsConfigurations: [{ id: 'a', storageClassAnalysis: {} }],
    });
    new codebuild.CfnProject(this, 'AliasBuild', {
      ...project,
      environment: { ...project.environment, environmentVariables: [{ name: 'A', value: 'a' }] },
      secondaryArtifacts: [
        { type: 'S3', artifactIdentifier: 'art', location: artifacts.ref, name: 'out' },
        { type: 'S3', artifactIdentifier: 'unnamed', location: artifacts.ref },
      ],
      secondarySources: [
        {
          type: 'GITHUB',
          sourceIdentifier: 'pub',
          location: 'https://github.com/aws/aws-cdk.git',
        },
      ],
      encryptionKey: 'alias/aws/s3',
    });

    const password = new secretsmanager.CfnSecret(this, 'Password', {
      generateSecretString: { passwordLength: 32, requireEachIncludedType: true },
    });

    const bucket = new s3.CfnBucket(this, 'Bucket', {
      bucketEncryption: {
        serverSideEncryptionConfiguration: [
          { serverSideEncryptionByDefault: { sseAlgorithm: 'aws:kms', kmsMasterKeyId: key.keyArn } },
        ],
      },
    });

    new iam.CfnUser(this, 'User', {
      loginProfile: { password: `{{resolve:secretsmanager:${password.ref}}}` },
    });

    this.addCompute(role);
    this.addCognito();
    this.addPolicies();
    this.addData(role, bucket);
    this.addApi();
  }

  private addCompute(role: iam.Role): void {
    const code = { zipFile: 'def h(e, c): return {"hookStatus": "SUCCEEDED"}' };
    const runtime = { runtime: 'python3.13', handler: 'index.h', role: role.roleArn };
    const fn = new lambda.CfnFunction(this, 'Fn', { ...runtime, code, deadLetterConfig: {} });
    const noEcho = (id: string, value: string): string =>
      new cdk.CfnParameter(this, id, { noEcho: true, default: value }).valueAsString;
    new lambda.CfnFunction(this, 'SecretFn', {
      ...runtime,
      code,
      environment: {
        variables: {
          TOKEN: noEcho('Token', 'made-up-token-9228'),
          PIN: noEcho('Pin', 'q7Z'),
          PLAIN: 'as-is',
        },
      },
    });
    const version = new lambda.CfnVersion(this, 'FnVersion', { functionName: fn.ref });
    new lambda.CfnAlias(this, 'FnAlias', {
      functionName: fn.ref,
      functionVersion: version.attrVersion,
      name: 'live',
    });
    new lambda.CfnUrl(this, 'FnUrl', { targetFunctionArn: fn.ref, authType: 'AWS_IAM' });

    const queue = new sqs.Queue(this, 'Queue');
    new scheduler.CfnSchedule(this, 'Schedule', {
      flexibleTimeWindow: { mode: 'OFF' },
      scheduleExpression: 'rate(1 day)',
      state: 'DISABLED',
      target: { arn: queue.queueArn, roleArn: role.roleArn, sqsParameters: {} },
    });

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const group = new ec2.SecurityGroup(this, 'Group', { vpc });
    const subnets = vpc.publicSubnets.map((s) => s.subnetId);

    const cluster = new ecs.CfnCluster(this, 'Cluster', {
      capacityProviders: ['FARGATE', 'FARGATE_SPOT'],
      defaultCapacityProviderStrategy: [{ capacityProvider: 'FARGATE' }],
    });
    const image = 'public.ecr.aws/nginx/nginx:latest';
    const fargate = new ecs.CfnTaskDefinition(this, 'FargateTask', {
      family: `${NAME}-fargate`,
      cpu: '256',
      memory: '512',
      networkMode: 'awsvpc',
      requiresCompatibilities: ['FARGATE'],
      containerDefinitions: [{ name: 'web', image, portMappings: [{ containerPort: 80 }] }],
    });
    new ecs.CfnTaskDefinition(this, 'BridgeTask', {
      family: `${NAME}-bridge`,
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'web',
          image,
          memory: 128,
          portMappings: [{ containerPort: 80 }, { containerPort: 81, hostPort: 8081 }],
          environment: [],
          mountPoints: [],
          dependsOn: [],
          command: [],
          entryPoint: [],
          dockerLabels: {},
          healthCheck: { command: ['CMD', 'true'] },
        },
      ],
      volumes: [{ name: 'v' }, { name: 'd', dockerVolumeConfiguration: {} }],
    });
    new events.CfnRule(this, 'TaskRule', {
      scheduleExpression: 'rate(1 day)',
      state: 'DISABLED',
      targets: [
        {
          id: 'task',
          arn: cluster.attrArn,
          roleArn: role.roleArn,
          ecsParameters: { taskDefinitionArn: fargate.ref },
        },
        {
          id: 'strategy',
          arn: cluster.attrArn,
          roleArn: role.roleArn,
          ecsParameters: {
            taskDefinitionArn: fargate.ref,
            capacityProviderStrategy: [{ capacityProvider: 'FARGATE' }],
            networkConfiguration: { awsVpcConfiguration: { subnets } },
          },
        },
      ],
    });
    new scheduler.CfnSchedule(this, 'TaskSchedule', {
      flexibleTimeWindow: { mode: 'OFF' },
      scheduleExpression: 'rate(1 day)',
      state: 'DISABLED',
      target: {
        arn: cluster.attrArn,
        roleArn: role.roleArn,
        ecsParameters: {
          taskDefinitionArn: fargate.ref,
          capacityProviderStrategy: [{ capacityProvider: 'FARGATE' }],
          networkConfiguration: { awsvpcConfiguration: { subnets } },
        },
      },
    });
    const hookRole = new iam.Role(this, 'HookRole', {
      assumedBy: new iam.ServicePrincipal('ecs.amazonaws.com'),
      inlinePolicies: {
        invoke: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['lambda:InvokeFunction'],
              resources: [fn.attrArn, `${fn.attrArn}:*`],
            }),
          ],
        }),
      },
    });
    const family = new ecs.CfnService(this, 'FamilyService', {
      cluster: cluster.ref,
      taskDefinition: `${NAME}-fargate`,
      desiredCount: 0,
      launchType: 'FARGATE',
      networkConfiguration: { awsvpcConfiguration: { subnets } },
      deploymentConfiguration: {
        lifecycleHooks: [
          {
            hookTargetArn: fn.attrArn,
            roleArn: hookRole.roleArn,
            lifecycleStages: ['PRE_SCALE_UP'],
          },
        ],
      },
    });
    family.addDependency(fargate);
    new ecs.CfnService(this, 'SpotService', {
      cluster: cluster.ref,
      taskDefinition: fargate.ref,
      desiredCount: 0,
      capacityProviderStrategy: [
        { capacityProvider: 'FARGATE', weight: 1 },
        { capacityProvider: 'FARGATE_SPOT' },
      ],
      networkConfiguration: { awsvpcConfiguration: { subnets } },
    });
    new ecs.CfnService(this, 'Service', {
      cluster: cluster.ref,
      // `family:revision`, which AWS returns as an ARN.
      taskDefinition: cdk.Fn.select(1, cdk.Fn.split('/', fargate.ref)),
      desiredCount: 0,
      launchType: 'FARGATE',
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets,
          securityGroups: [group.securityGroupId],
          assignPublicIp: 'ENABLED',
        },
      },
    });

    const alb = new elbv2.CfnLoadBalancer(this, 'Alb', {
      scheme: 'internal',
      subnets,
      securityGroups: [group.securityGroupId],
      loadBalancerAttributes: [{ key: 'idle_timeout.timeout_seconds', value: '30' }],
    });
    const target = new elbv2.CfnTargetGroup(this, 'TargetGroup', {
      vpcId: vpc.vpcId,
      port: 80,
      protocol: 'HTTP',
      targetType: 'ip',
      targetGroupAttributes: [{ key: 'deregistration_delay.timeout_seconds', value: '5' }],
    });
    this.addOmittedMembers(role, vpc, alb, target);

    const zone = new route53.CfnHostedZone(this, 'Zone', {
      name: ZONE,
      vpcs: [{ vpcId: vpc.vpcId, vpcRegion: this.region }],
    });
    new route53.CfnRecordSetGroup(this, 'Records', {
      hostedZoneId: zone.ref,
      comment: 'c',
      recordSets: [
        { name: `a.${ZONE}`, type: 'A', ttl: '60', resourceRecords: ['192.0.2.1'] },
        { name: `t.${ZONE}.`, type: 'TXT', ttl: '60', resourceRecords: ['"v"'] },
      ],
    });
    this.addNetwork(vpc, group);
    new elasticache.CfnSubnetGroup(this, 'CacheSubnets', {
      cacheSubnetGroupName: `${NAME}-Cache`,
      description: 'd',
      subnetIds: subnets,
    });

    new batch.CfnComputeEnvironment(this, 'BatchEnv', {
      type: 'managed',
      state: 'enabled',
      computeResources: {
        type: 'fargate',
        maxvCpus: 1,
        subnets,
        securityGroupIds: [group.securityGroupId],
      },
    });
  }

  /** Members of a list element that the template leaves out and AWS fills in. */
  private addOmittedMembers(
    role: iam.Role,
    vpc: ec2.Vpc,
    alb: elbv2.CfnLoadBalancer,
    target: elbv2.CfnTargetGroup
  ): void {
    const other = new elbv2.CfnTargetGroup(this, 'OtherTargets', {
      vpcId: vpc.vpcId,
      port: 80,
      protocol: 'HTTP',
      targetType: 'ip',
      targets: [{ id: '10.0.0.9' }],
    });
    const forward = (group: elbv2.CfnTargetGroup) => [
      {
        type: 'forward',
        forwardConfig: { targetGroups: [{ targetGroupArn: group.ref }] },
      },
    ];
    const listener = new elbv2.CfnListener(this, 'Listener', {
      loadBalancerArn: alb.ref,
      port: 80,
      protocol: 'HTTP',
      defaultActions: forward(target),
    });
    new elbv2.CfnListenerRule(this, 'ForwardRule', {
      listenerArn: listener.ref,
      priority: 1,
      conditions: [{ field: 'path-pattern', values: ['/x'] }],
      actions: forward(other),
    });
    const template = new ec2.CfnLaunchTemplate(this, 'LaunchTemplate', {
      launchTemplateData: {
        instanceType: 't3.nano',
        imageId:
          '{{resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64}}',
      },
    });
    new autoscaling.CfnAutoScalingGroup(this, 'Scaling', {
      minSize: '0',
      maxSize: '0',
      vpcZoneIdentifier: vpc.publicSubnets.map((s) => s.subnetId),
      launchTemplate: {
        launchTemplateId: template.ref,
        version: template.attrLatestVersionNumber,
      },
      lifecycleHookSpecificationList: [
        {
          lifecycleHookName: 'h',
          lifecycleTransition: 'autoscaling:EC2_INSTANCE_LAUNCHING',
        },
      ],
    });
    new autoscaling.CfnAutoScalingGroup(this, 'MixedScaling', {
      minSize: '0',
      maxSize: '0',
      vpcZoneIdentifier: vpc.publicSubnets.map((s) => s.subnetId),
      mixedInstancesPolicy: {
        launchTemplate: {
          launchTemplateSpecification: {
            launchTemplateId: template.ref,
            version: template.attrLatestVersionNumber,
          },
          overrides: [
            {
              instanceType: 't3.micro',
              launchTemplateSpecification: { launchTemplateId: template.ref, version: '1' },
            },
          ],
        },
      },
    });
    new dlm.CfnLifecyclePolicy(this, 'Snapshots', {
      description: 'd',
      state: 'DISABLED',
      executionRoleArn: role.roleArn,
      policyDetails: {
        resourceTypes: ['VOLUME'],
        targetTags: [{ key: NAME, value: 'none' }],
        schedules: [
          {
            name: 'daily',
            createRule: { interval: 24, intervalUnit: 'HOURS' },
            retainRule: { count: 1 },
          },
          {
            name: 'weekly',
            createRule: { cronExpression: 'cron(0 0 ? * 1 *)' },
            retainRule: { count: 3 },
            crossRegionCopyRules: [
              { target: 'us-west-2', encrypted: false },
              { target: 'us-east-2', encrypted: true },
            ],
          },
        ],
      },
    });
  }

  private addNetwork(vpc: ec2.Vpc, group: ec2.SecurityGroup): void {
    const subnetId = vpc.publicSubnets[0]!.subnetId;
    const acl = new ec2.CfnNetworkAcl(this, 'Acl', { vpcId: vpc.vpcId });
    for (const egress of [false, true]) {
      new ec2.CfnNetworkAclEntry(this, egress ? 'AclOut' : 'AclIn', {
        networkAclId: acl.ref,
        ruleNumber: 100,
        protocol: egress ? -1 : 6,
        ruleAction: 'allow',
        egress,
        cidrBlock: '0.0.0.0/0',
        ...(egress ? {} : { portRange: { from: 1024, to: 65535 } }),
      });
    }
    new ec2.CfnSubnetNetworkAclAssociation(this, 'AclSubnet', { networkAclId: acl.ref, subnetId });
    new ec2.CfnNetworkInterface(this, 'Interface', {
      subnetId,
      groupSet: [group.securityGroupId],
      secondaryPrivateIpAddressCount: 1,
    });
    new elb.CfnLoadBalancer(this, 'ClassicBalancer', {
      scheme: 'internal',
      subnets: [subnetId],
      securityGroups: [group.securityGroupId],
      listeners: [
        { protocol: 'HTTP', loadBalancerPort: '80', instancePort: '80' },
        { protocol: 'TCP', loadBalancerPort: '81', instancePort: '81' },
      ],
    });
    new ec2.CfnSubnetCidrReservation(this, 'Reservation', {
      subnetId,
      cidr: '10.0.64.0/28',
      reservationType: 'prefix',
    });
    new ec2.CfnInstanceEventWindow(this, 'Window', {
      name: NAME,
      timeRanges: [{ startWeekDay: 'sunday', startHour: 2, endWeekDay: 'sunday', endHour: 6 }],
    });
    const closed = new ec2.CfnSecurityGroup(this, 'EgressGroup', {
      groupDescription: 'd',
      vpcId: vpc.vpcId,
      securityGroupIngress: [
        {
          ipProtocol: 'tcp',
          fromPort: 443,
          toPort: 443,
          sourceSecurityGroupId: group.securityGroupId,
        },
      ],
    });
    new ec2.CfnSecurityGroupEgress(this, 'Egress', {
      groupId: closed.attrGroupId,
      ipProtocol: 'tcp',
      fromPort: 443,
      toPort: 443,
      cidrIp: '192.0.2.0/24',
    });
    // The role may write nothing, so no log stream appears after the group's deletion.
    const flowRole = new iam.Role(this, 'FlowRole', {
      assumedBy: new iam.ServicePrincipal('vpc-flow-logs.amazonaws.com'),
    });
    new ec2.CfnFlowLog(this, 'FlowLog', {
      resourceId: vpc.vpcId,
      resourceType: 'VPC',
      trafficType: 'ALL',
      logGroupName: new logs.CfnLogGroup(this, 'FlowLogs', { retentionInDays: 1 }).ref,
      deliverLogsPermissionArn: flowRole.roleArn,
    });
  }

  private addApi(): void {
    const api = new appsync.CfnGraphQLApi(this, 'Api', {
      name: NAME,
      authenticationType: 'API_KEY',
      additionalAuthenticationProviders: [
        {
          authenticationType: 'OPENID_CONNECT',
          openIdConnectConfig: { issuer: 'https://example.com' },
        },
      ],
    });
    const schema = new appsync.CfnGraphQLSchema(this, 'ApiSchema', {
      apiId: api.attrApiId,
      definition: 'type Query { a: String }',
    });
    const source = new appsync.CfnDataSource(this, 'ApiSource', {
      apiId: api.attrApiId,
      name: 'none',
      type: 'NONE',
    });
    const resolver = new appsync.CfnResolver(this, 'ApiResolver', {
      apiId: api.attrApiId,
      typeName: 'Query',
      fieldName: 'a',
      dataSourceName: source.attrName,
      requestMappingTemplate: '{"version": "2018-05-29", "payload": "a"}',
      responseMappingTemplate: '$util.toJson($context.result)',
    });
    resolver.addDependency(schema);
    const group = new logs.CfnLogGroup(this, 'Logs', { retentionInDays: 1 });
    new route53resolver.CfnResolverQueryLoggingConfig(this, 'QueryLogging', {
      destinationArn: group.attrArn,
    });
    new logs.CfnMetricFilter(this, 'Filter', {
      logGroupName: group.ref,
      filterPattern: 'ERROR',
      metricTransformations: [{ metricName: 'm', metricNamespace: NAME, metricValue: '1' }],
    });
    new scheduler.CfnScheduleGroup(this, 'ScheduleGroup', { name: NAME });
    new codecommit.CfnRepository(this, 'Repository', { repositoryName: NAME });
  }

  private addData(role: iam.Role, bucket: s3.CfnBucket): void {
    new rds.CfnDBParameterGroup(this, 'Parameters', {
      family: 'postgres16',
      description: 'd',
      // The engine default of postgres16, which the read leaves out.
      parameters: { 'rds.force_ssl': '1', log_statement: 'ddl' },
    });
    new rds.CfnOptionGroup(this, 'Options', {
      engineName: 'mariadb',
      majorEngineVersion: '10.11',
      optionGroupDescription: 'd',
      optionConfigurations: [
        {
          optionName: 'MARIADB_AUDIT_PLUGIN',
          optionSettings: [{ name: 'SERVER_AUDIT_EVENTS', value: 'CONNECT' }],
        },
      ],
    });
    new rds.CfnOptionGroup(this, 'BareOptions', {
      engineName: 'mariadb',
      majorEngineVersion: '10.11',
      optionGroupDescription: 'd',
      optionConfigurations: [{ optionName: 'MARIADB_AUDIT_PLUGIN' }],
    });
    new glue.CfnJob(this, 'Job', {
      role: role.roleArn,
      command: { name: 'pythonshell', scriptLocation: 's3://none/none.py', pythonVersion: '3.9' },
      tags: { team: 'a', stage: 'b' },
    });
    new glue.CfnCrawler(this, 'Crawler', {
      role: role.roleName,
      databaseName: 'none',
      targets: { s3Targets: [{ path: `s3://${bucket.ref}/none/` }] },
      tags: { team: 'a' },
    });
    new wafv2.CfnIPSet(this, 'Addresses', {
      scope: 'REGIONAL',
      ipAddressVersion: 'IPV4',
      addresses: ['203.0.113.0/24', '192.0.2.0/24', '198.51.100.0/24'],
    });
    this.addWebAcl();
    new batch.CfnJobDefinition(this, 'BatchJob', {
      type: 'container',
      ecsProperties: {
        taskProperties: [
          {
            containers: [
              {
                name: 'main',
                image: 'public.ecr.aws/docker/library/busybox:latest',
                resourceRequirements: [
                  { type: 'VCPU', value: '1' },
                  { type: 'MEMORY', value: '128' },
                ],
              },
            ],
          },
        ],
      },
    });
    new logs.CfnResourcePolicy(this, 'LogsPolicy', {
      policyName: NAME,
      policyDocument: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: ['route53.amazonaws.com'] },
            Action: ['logs:PutLogEvents', 'logs:CreateLogStream'],
            Resource: `arn:aws:logs:${this.region}:${this.account}:log-group:/${NAME}/*`,
          },
        ],
      }),
    });
  }

  /** One statement per nesting level, each leaving out the fragment's fallback behavior. */
  private addWebAcl(): void {
    const fragment = {
      byteMatchStatement: {
        fieldToMatch: { uriFragment: {} },
        positionalConstraint: 'EXACTLY',
        searchString: 'x',
        textTransformations: [{ priority: 0, type: 'NONE' }],
      },
    };
    const statements: Record<string, wafv2.CfnWebACL.StatementProperty> = {
      own: fragment,
      not: { notStatement: { statement: fragment } },
      and: { andStatement: { statements: [fragment, fragment] } },
      or: { orStatement: { statements: [fragment, fragment] } },
      rate: {
        rateBasedStatement: { aggregateKeyType: 'IP', limit: 100, scopeDownStatement: fragment },
      },
      managed: {
        managedRuleGroupStatement: {
          vendorName: 'AWS',
          name: 'AWSManagedRulesAmazonIpReputationList',
          scopeDownStatement: fragment,
        },
      },
    };
    const visibilityConfig = (metricName: string) => ({
      cloudWatchMetricsEnabled: false,
      sampledRequestsEnabled: false,
      metricName,
    });
    new wafv2.CfnWebACL(this, 'WebAcl', {
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: visibilityConfig('acl'),
      rules: Object.entries(statements).map(([name, statement], priority) => ({
        name,
        priority,
        statement,
        visibilityConfig: visibilityConfig(name),
        ...(name === 'managed' ? { overrideAction: { none: {} } } : { action: { count: {} } }),
      })),
    });
  }

  private addCognito(): void {
    const pool = new cognito.UserPool(this, 'Pool', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      standardAttributes: { email: { required: true, mutable: true } },
      customAttributes: {
        plan: new cognito.StringAttribute({ minLen: 1, maxLen: 5, mutable: true }),
        age: new cognito.NumberAttribute(),
      },
    });
    const server = new cognito.CfnUserPoolResourceServer(this, 'ResourceServer', {
      userPoolId: pool.userPoolId,
      identifier: 'rs',
      name: 'rs',
      scopes: ['w', 'm', 'a'].map((name) => ({ scopeName: name, scopeDescription: name })),
    });
    const client = new cognito.CfnUserPoolClient(this, 'PoolClient', {
      userPoolId: pool.userPoolId,
      allowedOAuthFlowsUserPoolClient: true,
      allowedOAuthFlows: ['implicit', 'code'],
      allowedOAuthScopes: ['rs/w', 'profile', 'openid', 'email', 'rs/a'],
      callbackUrLs: ['https://z.example.com', 'https://a.example.com', 'https://m.example.com'],
      logoutUrLs: ['https://z.example.com', 'https://a.example.com', 'https://m.example.com'],
      supportedIdentityProviders: ['COGNITO'],
      explicitAuthFlows: [
        'ALLOW_USER_SRP_AUTH',
        'ALLOW_CUSTOM_AUTH',
        'ALLOW_REFRESH_TOKEN_AUTH',
      ],
      readAttributes: ['profile', 'email', 'address'],
      writeAttributes: ['profile', 'email', 'birthdate'],
    });
    client.addDependency(server);
  }

  private addPolicies(): void {
    const names = ['session', 'lang', 'ab'];
    const headers = ['X-Zeta', 'X-Alpha', 'Accept', 'Origin'];
    const lists = {
      cookiesConfig: { cookieBehavior: 'whitelist', cookies: names },
      headersConfig: { headerBehavior: 'whitelist', headers },
      queryStringsConfig: { queryStringBehavior: 'whitelist', queryStrings: names },
    };
    new cloudfront.CfnCachePolicy(this, 'CachePolicy', {
      cachePolicyConfig: {
        name: NAME,
        defaultTtl: 1,
        maxTtl: 9,
        minTtl: 0,
        parametersInCacheKeyAndForwardedToOrigin: {
          enableAcceptEncodingGzip: false,
          enableAcceptEncodingBrotli: false,
          ...lists,
        },
      },
    });
    new cloudfront.CfnOriginRequestPolicy(this, 'OriginRequestPolicy', {
      originRequestPolicyConfig: { name: NAME, ...lists },
    });

    const topic = new sns.Topic(this, 'Topic');
    const configurationSet = new ses.CfnConfigurationSet(this, 'ConfigurationSet', { name: NAME });
    new ses.CfnConfigurationSetEventDestination(this, 'EventDestination', {
      configurationSetName: configurationSet.ref,
      eventDestination: {
        name: 'events',
        enabled: true,
        matchingEventTypes: ['send', 'renderingFailure', 'bounce', 'deliveryDelay'],
        snsDestination: { topicArn: topic.topicArn },
      },
    });

    new ssm.CfnPatchBaseline(this, 'PatchBaseline', {
      name: NAME,
      operatingSystem: 'AMAZON_LINUX_2023',
      approvalRules: {
        patchRules: [
          {
            approveAfterDays: 7,
            patchFilterGroup: {
              patchFilters: [{ key: 'SEVERITY', values: ['Important', 'Critical'] }],
            },
          },
        ],
      },
    });

    new emrserverless.CfnApplication(this, 'ServerlessApp', {
      name: NAME,
      releaseLabel: 'emr-7.5.0',
      type: 'SPARK',
      autoStopConfiguration: { enabled: true, idleTimeoutMinutes: 10 },
    });
    new ce.CfnAnomalyMonitor(this, 'CostMonitor', {
      monitorName: NAME,
      monitorType: 'CUSTOM',
      monitorSpecification: JSON.stringify({
        Tags: { Key: 'team', Values: ['cdkd-integ'], MatchOptions: null },
      }),
    });

    const vault = new backup.CfnBackupVault(this, 'Vault', { backupVaultName: NAME });
    new backup.CfnBackupPlan(this, 'BackupPlan', {
      backupPlan: {
        backupPlanName: NAME,
        backupPlanRule: [
          { ruleName: 'defaults', targetBackupVault: vault.ref },
          {
            ruleName: 'daily',
            targetBackupVault: vault.ref,
            scheduleExpression: 'cron(0 6 * * ? *)',
            startWindowMinutes: 60,
            completionWindowMinutes: 120,
            lifecycle: { deleteAfterDays: 7 },
          },
        ],
      },
    });

    addPolicies(this, NAME);
  }
}
