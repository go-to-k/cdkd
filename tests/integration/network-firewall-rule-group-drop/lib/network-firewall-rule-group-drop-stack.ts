import * as cdk from 'aws-cdk-lib';
import * as networkfirewall from 'aws-cdk-lib/aws-networkfirewall';
import type { Construct } from 'constructs';

/**
 * Network Firewall still counts a rule group as used for some seconds after its policy stopped naming it.
 *
 * covers: AWS::NetworkFirewall::FirewallPolicy
 * covers: AWS::NetworkFirewall::RuleGroup
 */
export class NetworkFirewallRuleGroupDropStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_UPDATE ?? 'before';
    const name = `cdkd-nfwdrop-${process.env.CDKD_TEST_RUN_ID ?? 'standalone'}`;

    const group = (logicalId: string, target: string): string => {
      const made = new networkfirewall.CfnRuleGroup(this, logicalId, {
        ruleGroupName: `${name}-${logicalId}`,
        type: 'STATEFUL',
        capacity: 10,
        ruleGroup: {
          rulesSource: {
            rulesSourceList: {
              generatedRulesType: 'DENYLIST',
              targets: [target],
              targetTypes: ['TLS_SNI'],
            },
          },
        },
      });
      made.overrideLogicalId(logicalId);
      return made.ref;
    };
    const groups = [group('One', '.example.com')];
    if (phase === 'before') groups.push(group('Two', '.example.org'));
    if (phase === 'later-fails') groups.push(group('Three', '.example.net'));

    const policy = new networkfirewall.CfnFirewallPolicy(this, 'Policy', {
      firewallPolicyName: name,
      firewallPolicy: {
        statelessDefaultActions: ['aws:forward_to_sfe'],
        statelessFragmentDefaultActions: ['aws:forward_to_sfe'],
        statefulRuleGroupReferences: groups.map((resourceArn) => ({ resourceArn })),
      },
    });
    policy.overrideLogicalId('Policy');

    if (phase === 'later-fails') {
      const refused = new cdk.CfnResource(this, 'Refused', {
        type: 'AWS::SSM::Parameter',
        properties: { Name: `/aws/cdkd-refused/${name}`, Type: 'String', Value: 'x' },
      });
      refused.overrideLogicalId('Refused');
      refused.addDependency(policy);
    }
  }
}
