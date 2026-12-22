import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';

/**
 * CDKD_TEST_UPDATE tokens are cumulative so nothing is dropped; change DisplayName in provisioning
 * phases, or NO_CHANGE skips routing.
 * covers: AWS::SNS::Topic, AWS::IAM::ManagedPolicy, AWS::Logs::LogGroup,
 *   AWS::WAFv2::WebACL, AWS::Route53::HostedZone, AWS::EC2::SecurityGroupIngress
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
      // Build the topic's own ARN: attrTopicArn would be a self-reference cycle.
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
      const fresh = new sns.CfnTopic(this, 'FreshTopic', {
        topicName: `${this.stackName}-fresh`,
        displayName: 'cdkd-integ-fresh',
      });
      fresh.addPropertyOverride('CdkdIntegUnknownKey', 'v1');
    }

    if (updateMode.includes('loggroup')) {
      const group = new logs.CfnLogGroup(this, 'IgnoredKeyLogGroup', {
        logGroupName: `${this.stackName}-lg`,
        retentionInDays: 1,
      });
      group.addPropertyOverride('CdkdIntegUnknownKey', 'v1');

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
      const zone = new route53.CfnHostedZone(this, 'IgnoredKeyHostedZone', {
        name: `${this.stackName.toLowerCase()}.cdkd-integ-probe.com`,
      });
      zone.addPropertyOverride('CdkdIntegUnknownKey', 'v1');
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
            // Use a bare account ID: a log-group resource policy refuses an ARN principal.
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
