import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as route53resolver from 'aws-cdk-lib/aws-route53resolver';
import type { Construct } from 'constructs';

/**
 * covers: AWS::Route53Resolver::FirewallRuleGroup, AWS::Route53Resolver::FirewallDomainList
 * covers: AWS::Route53Resolver::FirewallRuleGroupAssociation, AWS::EC2::VPC
 */
export class DriftFirewallRuleGroupStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    const runId = process.env.CDKD_INTEG_RUN_ID ?? 'unset';
    super(scope, runId === 'unset' ? id : `${id}-${runId}`, props);

    const blocked = new route53resolver.CfnFirewallDomainList(this, 'Dl1', {
      name: `cdkd-integ-8077-dl1-${runId}`,
      domains: ['bad.example.com'],
    });
    const alerted = new route53resolver.CfnFirewallDomainList(this, 'Dl2', {
      name: `cdkd-integ-8077-dl2-${runId}`,
      domains: ['alert.example.org'],
    });

    const group = new route53resolver.CfnFirewallRuleGroup(this, 'Rg', {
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
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    if (modes.includes('association')) {
      const vpc = new ec2.CfnVPC(this, 'Vpc', {
        cidrBlock: '10.83.10.0/24',
        enableDnsSupport: true,
        tags: [{ key: 'CdkdFirewallRun', value: runId }],
      });
      new route53resolver.CfnFirewallRuleGroupAssociation(this, 'Association', {
        name: `cdkd-integ-8310-assoc-${runId}`,
        firewallRuleGroupId: group.attrId,
        vpcId: vpc.ref,
        priority: 200,
        mutationProtection: modes.includes('unprotect') ? 'DISABLED' : 'ENABLED',
      });
    }
  }
}
