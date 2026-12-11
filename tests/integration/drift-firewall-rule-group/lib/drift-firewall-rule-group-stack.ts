import * as cdk from 'aws-cdk-lib';
import * as route53resolver from 'aws-cdk-lib/aws-route53resolver';
import type { Construct } from 'constructs';

/**
 * Issue #8077: `cdkd drift` right after a clean deploy reported drift on a
 * firewall rule group's `FirewallRules`, because Cloud Control reads every rule
 * back with a read-only `FirewallThreatProtectionId` and an AWS-filled
 * `FirewallDomainRedirectionAction` the template never declared.
 *
 * Two rules over two domain lists, neither declaring those members. No VPC:
 * the group is never associated.
 *
 * covers: AWS::Route53Resolver::FirewallRuleGroup, AWS::Route53Resolver::FirewallDomainList
 */
export class DriftFirewallRuleGroupStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    // Per run (verify.sh), so a run sweeps only its own resources.
    const runId = process.env.CDKD_INTEG_RUN_ID ?? 'unset';

    const blocked = new route53resolver.CfnFirewallDomainList(this, 'Dl1', {
      name: `cdkd-integ-8077-dl1-${runId}`,
      domains: ['bad.example.com'],
    });
    const alerted = new route53resolver.CfnFirewallDomainList(this, 'Dl2', {
      name: `cdkd-integ-8077-dl2-${runId}`,
      domains: ['alert.example.org'],
    });

    new route53resolver.CfnFirewallRuleGroup(this, 'Rg', {
      name: `cdkd-integ-8077-rg-${runId}`,
      firewallRules: [
        {
          priority: 100,
          action: 'BLOCK',
          blockResponse: 'NODATA',
          firewallDomainListId: blocked.attrId,
        },
        { priority: 200, action: 'ALERT', firewallDomainListId: alerted.attrId },
      ],
    });
  }
}
