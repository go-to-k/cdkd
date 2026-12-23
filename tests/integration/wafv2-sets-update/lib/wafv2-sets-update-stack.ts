import * as cdk from 'aws-cdk-lib';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';

/**
 * WAFv2 Cloud Control-routed types in their CDK-default shape: no `name`, no
 * `description` (go-to-k/cdkd#7262). Such a set reads back
 * `Description: ""`, which Cloud Control's model validation refused on every
 * update. `CDKD_TEST_UPDATE=true` changes one property each;
 * `CDKD_TEST_UPDATE=desc` keeps those values and declares a description on
 * the IP set, which the next `true` deploy removes again.
 * `CDKD_TEST_UPDATE=capacity` raises the rule group's capacity, which AWS
 * refuses to update and CloudFormation answers with a new group (go-to-k/cdkd#9049).
 * The web ACL reads the group's ARN, so it must follow the replacement.
 */
export class Wafv2SetsUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const mode = process.env.CDKD_TEST_UPDATE;
    const update = mode === 'true' || mode === 'desc' || mode === 'capacity';

    new wafv2.CfnIPSet(this, 'IpSet', {
      scope: 'REGIONAL',
      description: mode === 'desc' ? 'declared by the fixture' : undefined,
      ipAddressVersion: 'IPV4',
      addresses: update ? ['192.0.2.0/24', '198.51.100.0/24'] : ['192.0.2.0/24'],
    });
    new wafv2.CfnRegexPatternSet(this, 'RegexSet', {
      scope: 'REGIONAL',
      regularExpressionList: update ? ['^/admin', '^/debug'] : ['^/admin'],
    });
    const group = new wafv2.CfnRuleGroup(this, 'RuleGroup', {
      scope: 'REGIONAL',
      capacity: mode === 'capacity' ? 50 : 10,
      visibilityConfig: { cloudWatchMetricsEnabled: false, metricName: 'rg', sampledRequestsEnabled: false },
      rules: [
        {
          name: 'geo',
          priority: 1,
          action: { block: {} },
          statement: { geoMatchStatement: { countryCodes: update ? ['IR', 'KP'] : ['KP'] } },
          visibilityConfig: { cloudWatchMetricsEnabled: false, metricName: 'geo', sampledRequestsEnabled: false },
        },
      ],
    });
    new wafv2.CfnWebACL(this, 'Acl', {
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: { cloudWatchMetricsEnabled: false, metricName: 'acl', sampledRequestsEnabled: false },
      rules: [
        {
          name: 'group',
          priority: 1,
          overrideAction: { none: {} },
          statement: { ruleGroupReferenceStatement: { arn: group.attrArn } },
          visibilityConfig: { cloudWatchMetricsEnabled: false, metricName: 'group', sampledRequestsEnabled: false },
        },
      ],
    });
  }
}
