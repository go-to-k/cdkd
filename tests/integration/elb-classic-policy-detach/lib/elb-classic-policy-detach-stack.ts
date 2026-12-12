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
 * - `listen`: `rename` plus a listener on port 81, a `Listeners`-only change
 *   (go-to-k/cdkd#8138: the handler deleted the attached `pp2`, 409);
 * - `ckadd`: `listen` plus an `LBCookieStickinessPolicy` `ck` (go-to-k/cdkd#8138:
 *   the handler deleted the attached `st2`, which the read model lists under
 *   that key, 409);
 * - `tcpcheck`: `ckadd` plus a `HealthCheck` (kept in every later phase), a
 *   change touching no policy key (go-to-k/cdkd#8138: the handler deleted the
 *   attached `pp2`, 409);
 * - `none`: `Policies` removed.
 *
 * go-to-k/cdkd#8138 adds `LbHttps` in the `h*` phases (where `Lb` is at
 * `none`): an HTTP listener 80 listing the cookie-stickiness policy `stl` and
 * an HTTPS listener 443 listing the SSL negotiation policy `ssl`, both only
 * through `Listeners[].PolicyNames`. `CDKD_TEST_CERT_ARN` names the
 * self-signed IAM server certificate `verify.sh` uploads for the run.
 *
 * - `h1`: `ssl` (TLS 1.2 reference policy), `stl` (60);
 * - `hbad`: `ssl` on the TLS 1.1 reference policy, `stl` 90, plus a policy of
 *   a type that does not exist, so the update fails;
 * - `hssl`: `ssl` on the TLS 1.1 reference policy;
 * - `hst`: `stl` 90;
 * - `hrename`: both renamed (`ssl2`, `stl2`), the listeners listing them;
 * - `hunlist`: the listeners list nothing (the HTTPS listener falls back to
 *   the default SSL policy, as under CloudFormation);
 * - `hnolistener`: listener 443 removed, `ssl2` back on TLS 1.2, 80 lists `stl2`;
 * - `hnone`: `Policies` removed, listener 80 lists nothing.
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
      listen: [proxy('pp2', 'false'), sticky('st2', '90')],
      ckadd: [proxy('pp2', 'false'), sticky('st2', '90')],
      tcpcheck: [proxy('pp2', 'false'), sticky('st2', '90')],
      none: undefined,
    };
    const https = phase.startsWith('h');
    if (!https && !(phase in policies)) throw new Error(`unknown CDKD_TEST_PHASE ${phase}`);
    new elb.CfnLoadBalancer(this, 'Lb', {
      availabilityZones: [`${this.region}a`],
      listeners: [
        { loadBalancerPort: '80', instancePort: '80', protocol: 'HTTP' },
        ...(phase === 'listen' || phase === 'ckadd' || phase === 'tcpcheck'
          ? [{ loadBalancerPort: '81', instancePort: '81', protocol: 'HTTP' }]
          : []),
      ],
      lbCookieStickinessPolicy:
        phase === 'ckadd' || phase === 'tcpcheck'
          ? [{ policyName: 'ck', cookieExpirationPeriod: '30' }]
          : undefined,
      // Set from `tcpcheck` on and never removed (removal is not under test).
      healthCheck:
        phase === 'tcpcheck' || phase === 'none' || https
          ? { target: 'TCP:80', interval: '20', timeout: '5', healthyThreshold: '2', unhealthyThreshold: '2' }
          : undefined,
      policies: https ? undefined : policies[phase],
    });
    if (https) this.httpsLoadBalancer(phase);
  }

  /** go-to-k/cdkd#8138's load balancer (see the class comment). */
  private httpsLoadBalancer(phase: string): void {
    const cert = process.env['CDKD_TEST_CERT_ARN'];
    if (cert === undefined || cert === '') throw new Error('CDKD_TEST_CERT_ARN is required in the h* phases');
    const TLS12 = 'ELBSecurityPolicy-TLS-1-2-2017-01';
    const TLS11 = 'ELBSecurityPolicy-TLS-1-1-2017-01';
    const ssl = (name: string, ref: string) => ({
      policyName: name,
      policyType: 'SSLNegotiationPolicyType',
      attributes: [{ Name: 'Reference-Security-Policy', Value: ref }],
    });
    const sticky = (name: string, period: string) => ({
      policyName: name,
      policyType: 'LBCookieStickinessPolicyType',
      attributes: [{ Name: 'CookieExpirationPeriod', Value: period }],
    });
    const bogus = { policyName: 'bogus', policyType: 'NoSuchPolicyType', attributes: [] };
    type Shape = {
      policies?: elb.CfnLoadBalancer.PoliciesProperty[];
      l80: string[];
      /** `null`: no listener 443. */
      l443: string[] | null;
    };
    const phases: Record<string, Shape> = {
      h1: { policies: [ssl('ssl', TLS12), sticky('stl', '60')], l80: ['stl'], l443: ['ssl'] },
      hbad: { policies: [ssl('ssl', TLS11), sticky('stl', '90'), bogus], l80: ['stl'], l443: ['ssl'] },
      hssl: { policies: [ssl('ssl', TLS11), sticky('stl', '60')], l80: ['stl'], l443: ['ssl'] },
      hst: { policies: [ssl('ssl', TLS11), sticky('stl', '90')], l80: ['stl'], l443: ['ssl'] },
      hrename: { policies: [ssl('ssl2', TLS11), sticky('stl2', '90')], l80: ['stl2'], l443: ['ssl2'] },
      hunlist: { policies: [ssl('ssl2', TLS11), sticky('stl2', '90')], l80: [], l443: [] },
      hnolistener: { policies: [ssl('ssl2', TLS12), sticky('stl2', '90')], l80: ['stl2'], l443: null },
      hnone: { l80: [], l443: null },
    };
    const shape = phases[phase];
    if (shape === undefined) throw new Error(`unknown CDKD_TEST_PHASE ${phase}`);
    const listeners: elb.CfnLoadBalancer.ListenersProperty[] = [
      { loadBalancerPort: '80', instancePort: '80', protocol: 'HTTP', policyNames: shape.l80 },
    ];
    if (shape.l443 !== null) {
      listeners.push({
        loadBalancerPort: '443',
        instancePort: '80',
        protocol: 'HTTPS',
        instanceProtocol: 'HTTP',
        sslCertificateId: cert,
        policyNames: shape.l443,
      });
    }
    new elb.CfnLoadBalancer(this, 'LbHttps', {
      availabilityZones: [`${this.region}a`],
      listeners,
      policies: shape.policies,
    });
  }
}
