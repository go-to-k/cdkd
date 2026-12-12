import * as cdk from 'aws-cdk-lib';
import * as elb from 'aws-cdk-lib/aws-elasticloadbalancing';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8080. An `AWS::ElasticLoadBalancing::LoadBalancer` (Classic
 * ELB) is Cloud Control-routed, and Cloud Control's handler deletes a policy
 * the template drops while it is still attached to a backend port, which
 * Elastic Load Balancing refuses (409, "You cannot delete policy [pp] since it
 * is enabled or referred by other enabled policy"); a dropped listener policy
 * stayed attached silently. cdkd now detaches first, as CloudFormation does.
 *
 * `CDKD_TEST_PHASE` picks the `Policies`:
 *
 * - `v1` (default): a proxy-protocol policy `pp` on backend port 80 and a
 *   cookie-stickiness policy `st` on listener 80;
 * - `bad`: v1 plus a policy of a type that does not exist, so the update
 *   fails after cdkd detached `pp` (the handler re-creates it);
 * - `add`: an unattached policy `extra` added (the handler re-creates every
 *   entry, so the attached `pp` too);
 * - `attr`: `pp`'s attribute changed, `extra` gone;
 * - `attrst`: `st`'s cookie expiration changed (the handler only creates a
 *   stickiness policy, so cdkd deletes the old one);
 * - `rename`: both renamed (`pp2`, `st2`);
 * - `none`: `Policies` removed.
 *
 * `Attributes` is untyped in the L1, so its members are spelled as the
 * CloudFormation schema does.
 */
export class ElbClassicPolicyDetachStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env['CDKD_TEST_PHASE'] ?? 'v1';
    const proxy = (name: string, value: string) => ({
      policyName: name,
      policyType: 'ProxyProtocolPolicyType',
      attributes: [{ Name: 'ProxyProtocol', Value: value }],
      instancePorts: ['80'],
    });
    const sticky = (name: string, period = '60') => ({
      policyName: name,
      policyType: 'LBCookieStickinessPolicyType',
      attributes: [{ Name: 'CookieExpirationPeriod', Value: period }],
      loadBalancerPorts: ['80'],
    });
    const extra = { ...proxy('extra', 'true'), instancePorts: [] };
    const policies: Record<string, elb.CfnLoadBalancer.PoliciesProperty[] | undefined> = {
      v1: [proxy('pp', 'true'), sticky('st')],
      bad: [
        proxy('pp', 'true'),
        sticky('st'),
        { policyName: 'bogus', policyType: 'NoSuchPolicyType', attributes: [], instancePorts: [] },
      ],
      add: [proxy('pp', 'true'), sticky('st'), extra],
      attr: [proxy('pp', 'false'), sticky('st')],
      attrst: [proxy('pp', 'false'), sticky('st', '90')],
      rename: [proxy('pp2', 'false'), sticky('st2', '90')],
      none: undefined,
    };
    if (!(phase in policies)) throw new Error(`unknown CDKD_TEST_PHASE ${phase}`);
    new elb.CfnLoadBalancer(this, 'Lb', {
      availabilityZones: [`${this.region}a`],
      listeners: [{ loadBalancerPort: '80', instancePort: '80', protocol: 'HTTP' }],
      policies: policies[phase],
    });
  }
}
