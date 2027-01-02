import { beforeAll, describe, expect, it } from 'vite-plus/test';
import { createSites, type CreateSites } from './_replay-safe-creates.js';

/**
 * Creates sent through a client that replays a 5xx, and why the replay cannot collide with the
 * send before it. Keyed by `<service>:<command>` when the API makes it safe, by site otherwise. A
 * create whose input has an SDK-filled idempotency token needs no row.
 */
type Row =
  /** cdkd sends this member, and the API hands back what the same value made. */
  | { token: string }
  /** The API answers an identical repeat with the same resource, or overwrites it. */
  | { repeat: string }
  /** The caller recognises the repeat itself. */
  | { handled: string }
  /** Sent by a delete, or a repeat only leaves one more version behind. */
  | { step: string };

const ROWS: Record<string, Row> = {
  'acm:RequestCertificateCommand': { token: 'IdempotencyToken' },
  'cloudfront:CreateCloudFrontOriginAccessIdentityCommand': { token: 'CallerReference' },
  'ec2:CreateVpcEndpointCommand': { token: 'ClientToken' },

  'api-gateway:PutIntegrationCommand': { repeat: 'overwrites' },
  'api-gateway:PutIntegrationResponseCommand': { repeat: 'overwrites' },
  'api-gateway:PutMethodResponseCommand': { repeat: 'overwrites' },
  'application-auto-scaling:RegisterScalableTargetCommand': { repeat: 'overwrites' },
  'cloudwatch-logs:CreateDeliveryCommand': { repeat: 'same delivery for source + destination' },
  'cloudwatch-logs:PutDeliveryDestinationCommand': { repeat: 'overwrites' },
  'cloudwatch-logs:PutDeliveryDestinationPolicyCommand': { repeat: 'overwrites' },
  'cloudwatch-logs:PutDeliverySourceCommand': { repeat: 'overwrites' },
  'ec2:AssociateAddressCommand': { repeat: 'succeeds on the same instance or interface' },
  'ec2:AssociateRouteTableCommand': { repeat: 'same association for subnet + table' },
  'ec2:AttachVpnGatewayCommand': { repeat: 'succeeds when attached to the same VPC' },
  'ec2:CreateNetworkAclEntryCommand': { repeat: 'succeeds on an identical entry' },
  'ec2:CreateRouteCommand': { repeat: 'succeeds on an identical route' },
  'ecs:CreateClusterCommand': { repeat: 'same cluster for a name' },
  'elastic-load-balancing-v2:AddListenerCertificatesCommand': { repeat: 'succeeds when added' },
  'elastic-load-balancing-v2:CreateListenerCommand': { repeat: 'same listener' },
  'elastic-load-balancing-v2:CreateLoadBalancerCommand': { repeat: 'same load balancer' },
  'elastic-load-balancing-v2:CreateTargetGroupCommand': { repeat: 'same target group' },
  'elastic-load-balancing-v2:RegisterTargetsCommand': { repeat: 'succeeds when registered' },
  'iam:AddUserToGroupCommand': { repeat: 'succeeds on a member' },
  'iam:AttachGroupPolicyCommand': { repeat: 'succeeds when attached' },
  'iam:AttachRolePolicyCommand': { repeat: 'succeeds when attached' },
  'iam:AttachUserPolicyCommand': { repeat: 'succeeds when attached' },
  'lambda:PublishVersionCommand': { repeat: 'same version for unchanged code' },
  's3:PutBucketPolicyCommand': { repeat: 'overwrites' },
  'sfn:CreateStateMachineCommand': { repeat: 'same state machine' },
  'sns:CreateTopicCommand': { repeat: 'same topic for a name' },
  'sns:SubscribeCommand': { repeat: 'same subscription for topic + endpoint' },
  'sqs:CreateQueueCommand': { repeat: 'same queue for identical attributes' },
  'vpc-lattice:RegisterTargetsCommand': { repeat: 'succeeds when registered' },

  'budgets-budget/update.ts#createNotificationOrSubscribers:CreateNotificationCommand': {
    handled: 'a duplicate is success',
  },
  'budgets-budget/update.ts#createNotificationOrSubscribers:CreateSubscriberCommand': {
    handled: 'a duplicate is success',
  },
  'budgets-budget/update.ts#reconcileNotifications:CreateSubscriberCommand': {
    handled: 'a duplicate is success',
  },
  'cloud-control/codedeploy-alias-update.ts#buildCodeDeployAliasClients:CreateDeploymentCommand': {
    handled: 'createDeployment takes the running deployment of the same AppSpec',
  },
  'cloudfront-distribution/core.ts#create:CreateDistributionCommand': {
    handled: 'the repeat is refused; madeByCallerReference finds what it made',
  },
  'cloudfront-distribution/core.ts#create:CreateDistributionWithTagsCommand': {
    handled: 'the repeat is refused; madeByCallerReference finds what it made',
  },
  'ec2/gateway-attachment.ts#attachVpcGateway:AttachInternetGatewayCommand': {
    handled: 'reads the attachment again after any failure',
  },
  'ec2/instance-create.ts#ensureIamInstanceProfileAssociated:AssociateIamInstanceProfileCommand': {
    handled: 'an existing association is accepted',
  },
  'ec2/instance-lifecycle.ts#attachInstanceVolume:AttachVolumeCommand': {
    handled: 'reads the attachment after a repeat',
  },
  'ec2/instance-ssm.ts#createInstanceSsmAssociation:CreateAssociationCommand': {
    handled: 'reads the association after a repeat',
  },
  'ec2/network-acl.ts#deleteSubnetNetworkAclAssociation:ReplaceNetworkAclAssociationCommand': {
    handled: 'a gone association is a finished delete',
  },
  'ec2/security-group.ts#applySecurityGroupRuleDiff:AuthorizeSecurityGroupEgressCommand': {
    handled: 'a duplicate rule is success',
  },
  'ec2/security-group.ts#applySecurityGroupRuleDiff:AuthorizeSecurityGroupIngressCommand': {
    handled: 'a duplicate rule is success',
  },
  'ec2/sg-ingress-create.ts#sendAuthorizeIngress:AuthorizeSecurityGroupIngressCommand': {
    handled: 'one attempt per send; its own resend looks for the rule',
  },
  'ecs/service-create.ts#createService:CreateServiceCommand': {
    handled: 'settleAmbiguousCreateService',
  },
  'iam-instance-profile-roles.ts#swapProfileRoles:AddRoleToInstanceProfileCommand': {
    handled: 'holdsRole',
  },
  'route53/hosted-zone.ts#createOrAdoptHostedZone:CreateHostedZoneCommand': {
    handled: 'the repeat is refused; the zone of the CallerReference is found',
  },
  'route53/zone-config.ts#applyQueryLoggingConfig:CreateQueryLoggingConfigCommand': {
    handled: 'an existing one of the same log group is accepted',
  },
  's3-bucket/apply-core.ts#createMetadataConfiguration:CreateBucketMetadataConfigurationCommand': {
    handled: 'converges on an existing configuration',
  },

  'acm-certificate/wait.ts#writeValidationRecords:ChangeResourceRecordSetsCommand': {
    repeat: 'UPSERT',
  },
  'route53/record-holder.ts#settleHeldRecordSet:ChangeResourceRecordSetsCommand': {
    repeat: 'UPSERT',
  },
  'route53/record-set.ts#updateRecordSet:ChangeResourceRecordSetsCommand': {
    repeat: 'UPSERT unless the name changed, which takes the other client',
  },
  'route53/record-set.ts#deleteRecordSet:ChangeResourceRecordSetsCommand': { step: 'delete' },
  'route53/record-set-group.ts#deleteRecordSetGroup:ChangeResourceRecordSetsCommand': {
    step: 'delete',
  },
  'ssm-parameter/update.ts#update:PutParameterCommand': { repeat: 'Overwrite' },

  'final-snapshot/ebs.ts#createEbsFinalSnapshot:CreateSnapshotCommand': { step: 'delete' },
  'final-snapshot/pre-delete.ts#createRedshiftFinalSnapshot:CreateClusterSnapshotCommand': {
    step: 'delete',
  },
  'final-snapshot/pre-delete.ts#createReplicationGroupFinalSnapshot:CreateSnapshotCommand': {
    step: 'delete',
  },
  'iam-managed-policy/update.ts#update:CreatePolicyVersionCommand': { step: 'policy' },
};

/** Types whose create sends only overwrites, or nothing. */
const SENDS_NO_MAKE = [
  'AWS::ApiGateway::Account',
  'AWS::AppSync::GraphQLSchema',
  'AWS::BedrockAgentCore::Browser',
  'AWS::BedrockAgentCore::CodeInterpreter',
  'AWS::CloudFormation::WaitCondition',
  'AWS::CloudFormation::WaitConditionHandle',
  'AWS::CloudWatch::Alarm',
  'AWS::CloudWatch::AnomalyDetector',
  'AWS::EC2::VPNGatewayRoutePropagation',
  'AWS::Events::Rule',
  'AWS::IAM::Policy',
  'AWS::LakeFormation::DataLakeSettings',
  'AWS::Lambda::EventInvokeConfig',
  'AWS::Lightsail::Alarm',
  'AWS::SNS::TopicPolicy',
  'AWS::SQS::QueuePolicy',
];

const exposed = ({ sites }: CreateSites): string[] =>
  sites
    .filter((s) => !s.replaySafe && !s.acceptsReplay && s.sdkToken === undefined)
    .filter((s) => ROWS[s.key] === undefined && ROWS[s.api] === undefined)
    .map((s) => s.key)
    .sort();

/** Sites whose row names a token their command is not made with. */
const withoutToken = ({ sites }: CreateSites): string[] =>
  sites
    .filter((site) => {
      const row = ROWS[site.api];
      return row !== undefined && 'token' in row && !site.sent.includes(row.token);
    })
    .map((site) => site.key);

describe('no create collides with the SDK replay of its own first send', () => {
  let found: CreateSites;
  beforeAll(() => {
    found = createSites();
  }, 120_000);

  it('sees the providers', () => {
    expect(found.sites.length).toBeGreaterThan(160);
    expect(found.sites.filter((s) => s.replaySafe).length).toBeGreaterThan(100);
    expect(found.sites.filter((s) => s.sdkToken !== undefined).length).toBeGreaterThan(15);
    expect(found.unknownVerbs).toEqual([]);
    expect([...found.unscannedTypes].sort()).toEqual(SENDS_NO_MAKE);
  });

  it('sends every create through a client without the 5xx replay, or has a reason', () => {
    expect(exposed(found)).toEqual([]);
  });

  it('keeps no row that excuses nothing', () => {
    const used = new Set(
      found.sites
        .filter((s) => !s.replaySafe && !s.acceptsReplay && s.sdkToken === undefined)
        .map((s) => (ROWS[s.key] ? s.key : s.api))
    );
    expect(Object.keys(ROWS).filter((key) => !used.has(key))).toEqual([]);
  });

  it('sends the token its row names', () => {
    expect(withoutToken(found)).toEqual([]);
  });
});

describe('the check fails on a create that would collide', () => {
  const edits: Record<string, (text: string) => string> = {
    // The shared client again, in each way a provider reaches its create client.
    'providers/appconfig-environment-provider.ts': (t) =>
      t
        .replace('this.getCreateClient().send(', 'this.getClient().send(')
        .replace('  CreateEnvironmentCommand,', '  CreateApplicationCommand,\n$&')
        .replace(
          '  private getCreateClient()',
          "  probe() {\n    return this.getClient().send(new CreateApplicationCommand({ Name: 'n' }));\n  }\n\n$&"
        ),
    'providers/ec2/vpc.ts': (t) =>
      t.replace(/createClient(\.send\(\s*new CreateVpcCommand)/, 'this.ec2Client$1'),
    'providers/route53/record-set.ts': (t) =>
      t.replace('created = await changeBatchClient(this)', 'created = await this.getClient()'),
    // The wrapper dropped where the client is built.
    'providers/gamelift-game-server-group-provider.ts': (t) =>
      t.replace('withoutServerErrorRetries(build())', 'build()'),
    'providers/glue/names.ts': (t) =>
      t.replace(/createClient: withoutServerErrorRetries\(([\s\S]*?\n    )\)/, 'createClient: ($1)'),
    // A verb that moves an object, a class handed on as a value, a dropped replay acceptance, and
    // a token named only in a comment.
    'providers/ec2/network-acl.ts': (t) => t.replace('await createClient.send(', 'await this.ec2Client.send('),
    'cloud-control/eni-secondary-addresses.ts': (t) =>
      `${t}\nexport const probe = async (): Promise<unknown> => {\n  const { CreateVpcCommand } = await import('@aws-sdk/client-ec2');\n  return { make: CreateVpcCommand };\n};\n`,
    'providers/rds-dbproxy-targetgroup/update.ts': (t) =>
      t.replace('acceptingOwnReplay(\n        new Register', 'client.send(\n        new Register'),
    'providers/ec2-vpc-endpoint-provider.ts': (t) =>
      t.replace('input.ClientToken = token.value;', '// ClientToken'),
    'providers/logs-loggroup/own-replay.ts': (t) =>
      t.replace('withoutServerErrorRetries(new CloudWatchLogsClient', '(new CloudWatchLogsClient'),
  };

  it('names an undone site and a new create without a reason', () => {
    const missed = new Set(Object.keys(edits));
    const sites = createSites((file, text) => {
      const changed = edits[file]?.(text) ?? text;
      if (changed !== text) missed.delete(file);
      return changed;
    });

    expect([...missed]).toEqual([]);
    expect(withoutToken(sites)).toEqual([
      'ec2-vpc-endpoint-provider.ts#create:CreateVpcEndpointCommand',
    ]);
    const names = exposed(sites);
    expect(names).toEqual(
      expect.arrayContaining([
        'appconfig-environment-provider.ts#probe:CreateApplicationCommand',
        'appconfig-environment-provider.ts#sendCreate:CreateEnvironmentCommand',
        'cloud-control/eni-secondary-addresses.ts#:CreateVpcCommand',
        'ec2/network-acl.ts#createSubnetNetworkAclAssociation:ReplaceNetworkAclAssociationCommand',
        'ec2/vpc.ts#createVpc:CreateVpcCommand',
        'gamelift-game-server-group-provider.ts#create:CreateGameServerGroupCommand',
        'logs-loggroup/create.ts#create:CreateLogGroupCommand',
        'rds-dbproxy-targetgroup/update.ts#update:RegisterDBProxyTargetsCommand',
        'route53/record-set.ts#createRecordSet:ChangeResourceRecordSetsCommand',
      ])
    );
    expect(names.filter((n) => n.startsWith('glue/')).length).toBeGreaterThan(5);
  }, 120_000);
});
