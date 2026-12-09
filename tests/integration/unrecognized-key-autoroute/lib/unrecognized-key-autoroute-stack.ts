import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';

/**
 * A top-level template key the type does not have is REFUSED before anything
 * is written, as CloudFormation refuses it at change-set creation (issue
 * [7573](https://github.com/go-to-k/cdkd/issues/7573)). Before 7573 such a key
 * routed the resource through Cloud Control, which rejected it mid-deploy
 * (issue [3713](https://github.com/go-to-k/cdkd/issues/3713)); a key the SDK
 * provider writes anyway (`AWS::IAM::ManagedPolicy` `Tags`) was applied.
 *
 * covers: AWS::SNS::Topic, AWS::IAM::ManagedPolicy, AWS::Logs::LogGroup,
 *   AWS::WAFv2::WebACL, AWS::Route53::HostedZone, AWS::EC2::SecurityGroupIngress
 *
 * WHY `AWS::SNS::Topic`. It has an SDK provider (a fresh deploy records
 * `provisionedBy: 'sdk'`), CloudFormation was measured to refuse an undeclared
 * key on it, it has a read-only attribute (`TopicArn`) that must stay
 * accepted, and it is free and instant. `AWS::IAM::ManagedPolicy` `Tags` is
 * the key an SDK provider WRITES although the type lacks it, which
 * `--prefer-sdk-route` cannot exempt.
 *
 * `CdkdIntegUnknownKey` is a deliberate typo: no schema will ever carry it, so
 * the premise cannot rot the way a "not yet published" property would.
 *
 * Mode tokens in `CDKD_TEST_UPDATE` (comma-separated, cumulative -- every later
 * phase carries every earlier token, so nothing that exists is ever dropped;
 * `mptags` is the exception: its policy is refused, never created):
 *   (none)   -- base: DisplayName v1, recognized properties only.
 *   typo     -- PLUS `CdkdIntegUnknownKey: v1` and DisplayName v2.
 *   mptags   -- PLUS a managed policy declaring `Tags` (never created).
 *   display3 -- DisplayName v3; the key is unchanged.
 *   readonly -- PLUS a `TopicArn` override (the topic's own ARN) and
 *               DisplayName v4.
 *   fresh    -- PLUS a SECOND topic carrying the typo key from creation.
 *   loggroup -- PLUS a log group carrying the typo key from creation: a type
 *               CloudFormation IGNORES such a key on (issue 7587), so it
 *               deploys on the SDK route with the key unsent. It also
 *               creates a WAFv2 WebACL, a Route53 HostedZone and an EC2
 *               SecurityGroupIngress carrying the key (issue 7958).
 *   cclg     -- PLUS a SECOND log group carrying the typo key AND a
 *               `ResourcePolicyDocument`, which its SDK provider does not
 *               write, so it routes through Cloud Control for that reason
 *               (issue 7594): Cloud Control is sent everything but the key.
 *   cclg2    -- the second log group's key changes to v2 and its retention
 *               to 3: a Cloud Control UPDATE of a `cc-api` record.
 *   cclg3    -- the key is removed and the retention goes to 5: the key
 *               only the record holds is never patched either.
 *
 * Every phase that must reach a provider changes DisplayName: routing is
 * decided while PROVISIONING, so a NO_CHANGE resource never routes at all.
 */
export class UnrecognizedKeyAutorouteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updateMode = (process.env.CDKD_TEST_UPDATE ?? '').split(',').filter(Boolean);

    const displayName = updateMode.includes('readonly')
      ? 'cdkd-integ-v4'
      : updateMode.includes('display3')
        ? 'cdkd-integ-v3'
        : updateMode.includes('typo')
          ? 'cdkd-integ-v2'
          : 'cdkd-integ-v1';

    const topicName = `${this.stackName}-topic`;
    const topic = new sns.CfnTopic(this, 'Topic', { topicName, displayName });

    if (updateMode.includes('typo')) {
      topic.addPropertyOverride('CdkdIntegUnknownKey', 'v1');
    }

    if (updateMode.includes('readonly')) {
      // The topic's OWN ARN, built rather than referenced: `attrTopicArn`
      // would be a self-reference cycle. A read-only key must stay on the SDK
      // route whatever its value, since CloudFormation ignores one.
      topic.addPropertyOverride(
        'TopicArn',
        this.formatArn({
          service: 'sns',
          resource: topicName,
          arnFormat: cdk.ArnFormat.NO_RESOURCE_NAME,
        })
      );
    }

    if (updateMode.includes('mptags')) {
      // Never created: the pre-flight refuses `Tags`, which the type lacks.
      const policy = new iam.CfnManagedPolicy(this, 'TaggedPolicy', {
        managedPolicyName: `${this.stackName}-tagged`,
        policyDocument: {
          Version: '2012-10-17',
          Statement: [{ Effect: 'Allow', Action: 'sns:GetTopicAttributes', Resource: topic.ref }],
        },
      });
      policy.addPropertyOverride('Tags', [{ Key: 'cdkd-integ', Value: '7573' }]);
    }

    if (updateMode.includes('fresh')) {
      // Never created: the pre-flight refuses the typo key.
      const fresh = new sns.CfnTopic(this, 'FreshTopic', {
        topicName: `${this.stackName}-fresh`,
        displayName: 'cdkd-integ-fresh',
      });
      fresh.addPropertyOverride('CdkdIntegUnknownKey', 'v1');
    }

    if (updateMode.includes('loggroup')) {
      // Created: CloudFormation ignores the key on this type (measured,
      // 7587), and Cloud Control would refuse it.
      const group = new logs.CfnLogGroup(this, 'IgnoredKeyLogGroup', {
        logGroupName: `${this.stackName}-lg`,
        retentionInDays: 1,
      });
      group.addPropertyOverride('CdkdIntegUnknownKey', 'v1');

      // Three more types CloudFormation was measured to ignore such a key on
      // (CREATE_COMPLETE and UPDATE_COMPLETE, issue 7958). The fourth, ELBv2
      // Listener, needs a load balancer and is covered by unit tests only.
      const acl = new wafv2.CfnWebACL(this, 'IgnoredKeyWebAcl', {
        name: `${this.stackName}-acl`,
        scope: 'REGIONAL',
        defaultAction: { allow: {} },
        visibilityConfig: {
          sampledRequestsEnabled: false,
          cloudWatchMetricsEnabled: false,
          metricName: 'cdkd-integ-acl',
        },
      });
      acl.addPropertyOverride('CdkdIntegUnknownKey', 'v1');
      // A public zone for a name nobody delegates: free if deleted within 12 h.
      const zone = new route53.CfnHostedZone(this, 'IgnoredKeyHostedZone', {
        name: `${this.stackName.toLowerCase()}.cdkd-integ-probe.com`,
      });
      zone.addPropertyOverride('CdkdIntegUnknownKey', 'v1');
      // No VpcId: the region's default VPC.
      const sg = new ec2.CfnSecurityGroup(this, 'IgnoredKeySecurityGroup', {
        groupDescription: 'cdkd integ 7958',
      });
      const ingress = new ec2.CfnSecurityGroupIngress(this, 'IgnoredKeyIngress', {
        groupId: sg.attrGroupId,
        ipProtocol: 'tcp',
        fromPort: 443,
        toPort: 443,
        cidrIp: '10.255.0.0/16',
      });
      ingress.addPropertyOverride('CdkdIntegUnknownKey', 'v1');
    }

    if (updateMode.includes('cclg')) {
      // Created through Cloud Control (ResourcePolicyDocument), which would
      // refuse the typo key CloudFormation ignores (issue 7594).
      const ccName = `${this.stackName}-lg-cc`;
      const ccGroup = new logs.CfnLogGroup(this, 'CcIgnoredKeyLogGroup', {
        logGroupName: ccName,
        retentionInDays: updateMode.includes('cclg3') ? 5 : updateMode.includes('cclg2') ? 3 : 1,
      });
      ccGroup.addPropertyOverride('ResourcePolicyDocument', {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            // A bare account ID: a log-group resource policy refuses an ARN
            // principal (measured by sdk-to-cc-autoroute).
            Principal: { AWS: this.account },
            Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
            Resource: `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:${ccName}:*`,
          },
        ],
      });
      if (!updateMode.includes('cclg3')) {
        ccGroup.addPropertyOverride(
          'CdkdIntegUnknownKey',
          updateMode.includes('cclg2') ? 'v2' : 'v1'
        );
      }
    }

    new cdk.CfnOutput(this, 'TopicArnOutput', { value: topic.ref });
  }
}
