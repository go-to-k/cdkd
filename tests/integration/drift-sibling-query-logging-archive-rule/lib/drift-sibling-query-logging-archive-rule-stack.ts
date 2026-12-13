import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as accessanalyzer from 'aws-cdk-lib/aws-accessanalyzer';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';

/**
 * Integ probe for go-to-k/cdkd#8241 (the #6610 sibling-owned class): two pairs
 * the spec-derived population found unhandled.
 *
 * - A standalone `AWS::Route53::QueryLoggingConfig` writes its hosted zone's
 *   `QueryLoggingConfig`, which the zone's read always emits. `comment`
 *   UPDATES the zone (its baseline re-captured with the sibling's config);
 *   `noqlc` then removes the config while the zone is unchanged. Before the
 *   fix the zone's baseline kept the config, so `cdkd drift` reported it lost
 *   and `--revert` re-created it.
 * - A standalone `AWS::AccessAnalyzer::ArchiveRule` adds a rule to an analyzer
 *   whose template declares its own `ArchiveRules`. `rule` adds it while the
 *   analyzer is unchanged, so its baseline lacks it: before the fix `cdkd
 *   drift` reported the sibling's rule as drift and `--revert` deleted it.
 *
 * Needs us-east-1 (Route 53 query logs go to a us-east-1 log group) and an
 * account with no account-level analyzer in the region (quota 1).
 *
 * covers: AWS::Route53::HostedZone
 * covers: AWS::Route53::QueryLoggingConfig
 * covers: AWS::AccessAnalyzer::Analyzer
 * covers: AWS::AccessAnalyzer::ArchiveRule
 * covers: AWS::Logs::LogGroup
 * covers: AWS::Logs::ResourcePolicy
 */
export class DriftSiblingQueryLoggingArchiveRuleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');

    const logGroupName = '/aws/route53/cdkd-drift-sibling-qlc';
    const logGroup = new logs.CfnLogGroup(this, 'QueryLogs', {
      logGroupName,
      retentionInDays: 1,
    });
    const policy = new logs.CfnResourcePolicy(this, 'QueryLogsPolicy', {
      policyName: 'cdkd-drift-sibling-qlc',
      policyDocument: cdk.Stack.of(this).toJsonString({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'route53.amazonaws.com' },
            Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
            Resource: logGroup.attrArn,
          },
        ],
      }),
    });

    const zone = new route53.CfnHostedZone(this, 'Zone', {
      // `.internal`: Route 53 refuses `example.com` (reserved by AWS).
      name: `cdkd-drift-sibling-qlc-${this.account}.internal`,
      hostedZoneConfig: { comment: modes.includes('comment') ? 'cdkd-8241-v2' : 'cdkd-8241-v1' },
    });

    // allow-mode-gated-drop: the removal IS the arm (the deploy must prune the zone's baseline).
    if (!modes.includes('noqlc')) {
      const config = new cdk.CfnResource(this, 'QueryLogging', {
        type: 'AWS::Route53::QueryLoggingConfig',
        properties: {
          HostedZoneId: zone.ref,
          // The documented form, without the `:*` the log group's Arn carries.
          CloudWatchLogsLogGroupArn: cdk.Stack.of(this).formatArn({
            service: 'logs',
            resource: 'log-group',
            resourceName: logGroupName,
            arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
          }),
        },
      });
      config.node.addDependency(policy, logGroup);
    }

    const analyzerName = 'cdkd-drift-sibling-analyzer';
    const analyzer = new accessanalyzer.CfnAnalyzer(this, 'Analyzer', {
      analyzerName,
      type: 'ACCOUNT',
      archiveRules: [{ ruleName: 'cdkd-own', filter: [{ property: 'isPublic', eq: ['false'] }] }],
    });
    // Added by a LATER deploy (`rule`) with the analyzer unchanged, so the
    // analyzer's baseline cannot hold it. A standalone rule's AnalyzerName is
    // a name (no ARN) and its Filter a map.
    if (modes.includes('rule')) {
      const rule = new cdk.CfnResource(this, 'SiblingRule', {
        type: 'AWS::AccessAnalyzer::ArchiveRule',
        properties: {
          AnalyzerName: analyzerName,
          RuleName: 'cdkd-sibling',
          Filter: { resourceType: { Eq: ['AWS::S3::Bucket'] } },
        },
      });
      rule.node.addDependency(analyzer);
    }

    new cdk.CfnOutput(this, 'ZoneId', { value: zone.ref });
    new cdk.CfnOutput(this, 'LogGroupArn', { value: logGroup.attrArn });
  }
}
