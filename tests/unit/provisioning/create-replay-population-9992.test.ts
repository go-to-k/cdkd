import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vite-plus/test';
import { createSites, type CreateSites } from './_replay-safe-creates.js';

const SRC = resolve(__dirname, '../../../src/provisioning');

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
  /** Not a type's main create: a step on a resource that already exists. */
  | { step: string };

const ROWS: Record<string, Row> = {
  'acm:RequestCertificateCommand': { token: 'IdempotencyToken' },
  'cloudfront:CreateCloudFrontOriginAccessIdentityCommand': { token: 'CallerReference' },
  'cloudfront:CreateDistributionCommand': { token: 'CallerReference' },
  'cloudfront:CreateDistributionWithTagsCommand': { token: 'CallerReference' },
  'ec2:CreateVpcEndpointCommand': { token: 'ClientToken' },
  'route-53:CreateHostedZoneCommand': { token: 'CallerReference' },

  'api-gateway:PutIntegrationCommand': { repeat: 'overwrites' },
  'api-gateway:PutIntegrationResponseCommand': { repeat: 'overwrites' },
  'api-gateway:PutMethodResponseCommand': { repeat: 'overwrites' },
  'application-auto-scaling:RegisterScalableTargetCommand': { repeat: 'overwrites' },
  'cloudwatch-logs:CreateDeliveryCommand': { repeat: 'same delivery for source + destination' },
  'cloudwatch-logs:PutDeliveryDestinationCommand': { repeat: 'overwrites' },
  'cloudwatch-logs:PutDeliveryDestinationPolicyCommand': { repeat: 'overwrites' },
  'cloudwatch-logs:PutDeliverySourceCommand': { repeat: 'overwrites' },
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
  'lambda:PublishVersionCommand': { repeat: 'same version for unchanged code' },
  's3:PutBucketPolicyCommand': { repeat: 'overwrites' },
  'sfn:CreateStateMachineCommand': { repeat: 'same state machine' },
  'sns:CreateTopicCommand': { repeat: 'same topic for a name' },
  'sns:SubscribeCommand': { repeat: 'same subscription for topic + endpoint' },
  'sqs:CreateQueueCommand': { repeat: 'same queue for identical attributes' },

  'budgets-budget/update.ts#createNotificationOrSubscribers:CreateNotificationCommand': {
    handled: 'a duplicate is success',
  },
  'budgets-budget/update.ts#createNotificationOrSubscribers:CreateSubscriberCommand': {
    handled: 'a duplicate is success',
  },
  'budgets-budget/update.ts#reconcileNotifications:CreateSubscriberCommand': {
    handled: 'a duplicate is success',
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
  'route53/zone-config.ts#applyQueryLoggingConfig:CreateQueryLoggingConfigCommand': {
    handled: 'an existing configuration is accepted',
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

  'ec2/instance-ssm.ts#createInstanceSsmAssociation:CreateAssociationCommand': {
    step: 'instance',
  },
  'ec2/security-group.ts#authorizeInlineIngress:AuthorizeSecurityGroupIngressCommand': {
    step: 'security group',
  },
  'final-snapshot/ebs.ts#createEbsFinalSnapshot:CreateSnapshotCommand': { step: 'delete' },
  'final-snapshot/pre-delete.ts#createRedshiftFinalSnapshot:CreateClusterSnapshotCommand': {
    step: 'delete',
  },
  'final-snapshot/pre-delete.ts#createReplicationGroupFinalSnapshot:CreateSnapshotCommand': {
    step: 'delete',
  },
  'iam-managed-policy/update.ts#update:CreatePolicyVersionCommand': { step: 'policy' },
  'iam-user-group/user-create.ts#createUser:CreateLoginProfileCommand': { step: 'user' },
  'iam-user-group/user-update.ts#updateUser:CreateLoginProfileCommand': { step: 'user' },
};

const exposed = ({ sites }: CreateSites): string[] =>
  sites
    .filter((s) => !s.replaySafe && s.sdkToken === undefined)
    .filter((s) => ROWS[s.key] === undefined && ROWS[s.api] === undefined)
    .map((s) => s.key)
    .sort();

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
  });

  it('sends every create through a client without the 5xx replay, or has a reason', () => {
    expect(exposed(found)).toEqual([]);
  });

  it('keeps no row that excuses nothing', () => {
    const used = new Set(
      found.sites
        .filter((s) => !s.replaySafe && s.sdkToken === undefined)
        .map((s) => (ROWS[s.key] ? s.key : s.api))
    );
    expect(Object.keys(ROWS).filter((key) => !used.has(key))).toEqual([]);
  });

  it('sends the token its row names', () => {
    for (const site of found.sites) {
      const row = ROWS[site.api];
      if (!row || !('token' in row)) continue;
      expect(readFileSync(resolve(SRC, site.file), 'utf8'), site.key).toContain(row.token);
    }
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
    const names = exposed(sites);
    expect(names).toEqual(
      expect.arrayContaining([
        'appconfig-environment-provider.ts#probe:CreateApplicationCommand',
        'appconfig-environment-provider.ts#sendCreate:CreateEnvironmentCommand',
        'ec2/vpc.ts#createVpc:CreateVpcCommand',
        'gamelift-game-server-group-provider.ts#create:CreateGameServerGroupCommand',
        'logs-loggroup/create.ts#create:CreateLogGroupCommand',
        'route53/record-set.ts#createRecordSet:ChangeResourceRecordSetsCommand',
      ])
    );
    expect(names.filter((n) => n.startsWith('glue/')).length).toBeGreaterThan(5);
  }, 120_000);
});
