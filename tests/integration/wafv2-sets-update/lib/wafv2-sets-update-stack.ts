import * as cdk from 'aws-cdk-lib';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';

/**
 * WAFv2 Cloud Control-routed types in their CDK-default shape: no `name`, no
 * `description` (go-to-k/cdkd#7262). Such a set reads back
 * `Description: ""`, which Cloud Control's model validation refused on every
 * update. `CDKD_TEST_UPDATE=true` changes one property each.
 */
export class Wafv2SetsUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    new wafv2.CfnIPSet(this, 'IpSet', {
      scope: 'REGIONAL',
      ipAddressVersion: 'IPV4',
      addresses: update ? ['192.0.2.0/24', '198.51.100.0/24'] : ['192.0.2.0/24'],
    });
    new wafv2.CfnRegexPatternSet(this, 'RegexSet', {
      scope: 'REGIONAL',
      regularExpressionList: update ? ['^/admin', '^/debug'] : ['^/admin'],
    });
    new wafv2.CfnRuleGroup(this, 'RuleGroup', {
      scope: 'REGIONAL',
      capacity: 10,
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
  }
}
