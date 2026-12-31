import * as cdk from 'aws-cdk-lib';
import * as elb from 'aws-cdk-lib/aws-elasticloadbalancing';
import type { Construct } from 'constructs';

/** `Attributes` is untyped in the L1, so spell its members as the CloudFormation schema does. */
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
      badadd: [proxy('pp', 'true'), sticky('st'), { ...sticky('st9', '120'), loadBalancerPorts: [] }],
      badref: [proxy('pp', 'true'), sticky('st'), extra],
      add: [proxy('pp', 'true'), sticky('st'), extra],
      attr: [proxy('pp', 'false'), sticky('st')],
      attrst: [proxy('pp', 'false'), sticky('st', '90')],
      rename: [proxy('pp2', 'false'), sticky('st2', '90')],
      listen: [proxy('pp2', 'false'), sticky('st2', '90')],
      ckadd: [proxy('pp2', 'false'), sticky('st2', '90')],
      tcpcheck: [proxy('pp2', 'false'), sticky('st2', '90')],
      tcpcheck2: [proxy('pp2', 'false'), sticky('st2', '90')],
      none: undefined,
    };
    const https = phase.startsWith('h');
    const isTcpCheck = phase === 'tcpcheck' || phase === 'tcpcheck2';
    if (!https && !(phase in policies)) throw new Error(`unknown CDKD_TEST_PHASE ${phase}`);
    new elb.CfnLoadBalancer(this, 'Lb', {
      availabilityZones: [`${this.region}a`],
      listeners: [
        {
          loadBalancerPort: '80',
          instancePort: '80',
          protocol: 'HTTP',
          // A policy no entry names: the handler fails attaching it, after it created the policies.
          ...(phase === 'badadd' || phase === 'badref' ? { policyNames: ['nopolicy'] } : {}),
        },
        ...(phase === 'listen' || phase === 'ckadd' || isTcpCheck
          ? [{ loadBalancerPort: '81', instancePort: '81', protocol: 'HTTP' }]
          : []),
      ],
      lbCookieStickinessPolicy:
        phase === 'ckadd' || isTcpCheck
          ? [{ policyName: 'ck', cookieExpirationPeriod: '30' }]
          : undefined,
      healthCheck:
        isTcpCheck || phase === 'none' || https
          ? { target: 'TCP:80', interval: phase === 'tcpcheck2' ? '25' : '20', timeout: '5', healthyThreshold: '2', unhealthyThreshold: '2' }
          : undefined,
      policies: https ? undefined : policies[phase],
    });
    if (https) this.httpsLoadBalancer(phase);
  }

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
      l443: string[] | null;
    };
    const phases: Record<string, Shape> = {
      h1: { policies: [ssl('ssl', TLS12), sticky('stl', '60')], l80: ['stl'], l443: ['ssl'] },
      hbad: { policies: [ssl('ssl', TLS11), sticky('stl', '90'), bogus], l80: ['stl'], l443: ['ssl'] },
      hoob: { policies: [ssl('ssl', TLS12), sticky('stl', '60')], l80: ['oobck'], l443: ['oobssl'] },
      hoobbad: { policies: [ssl('ssl', TLS12), sticky('stl', '60'), bogus], l80: ['oobck'], l443: ['oobssl'] },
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
