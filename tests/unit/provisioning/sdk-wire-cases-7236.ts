import { createOnlyOf, type TypeCase } from './sdk-wire-harness.js';
import { ELBv2ListenerCertificateProvider } from '../../../src/provisioning/providers/elbv2-listener-certificate-provider.js';
import { EC2VPNGatewayRoutePropagationProvider } from '../../../src/provisioning/providers/ec2-vpn-gateway-route-propagation-provider.js';

/**
 * The ListenerCertificate and VPNGatewayRoutePropagation wire cases
 * (go-to-k/cdkd#7236). Run by `sdk-wire-coverage-7236.test.ts`, which mocks
 * the ELBv2 client package and the EC2 client `getAwsClients()` answers; the
 * ledger in `sdk-wire-coverage.test.ts` counts them as covered.
 */

const LISTENER =
  'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/alb/0123456789abcdef/0123456789abcdef';

// An entry without its CertificateArn makes the list malformed, which create()
// and update() refuse before any call (it would otherwise remove what the
// record names).
const ENTRY_ARN: { why: string; says: RegExp } = {
  why: 'an entry without CertificateArn is malformed; refused before any call',
  says: /not a list of \{ CertificateArn \}/,
};
const ENTRY_ARN_THROWS = Object.fromEntries(
  ['create', 'update-add', 'update-remove'].flatMap((arm) =>
    [0, 1].map((i) => [`${arm}:Certificates.${i}.CertificateArn`, ENTRY_ARN])
  )
);

export const CASES_7236: TypeCase[] = [
  {
    resourceType: 'AWS::ElasticLoadBalancingV2::ListenerCertificate',
    provider: () => new ELBv2ListenerCertificateProvider(),
    physicalId: 'Certs-0123456789ab',
    createOnly: createOnlyOf('AWS::ElasticLoadBalancingV2::ListenerCertificate'),
    exempt: {},
    targets: [],
    bags: [
      {
        name: 'two certificates',
        bag: {
          ListenerArn: LISTENER,
          Certificates: [
            { CertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/a' },
            { CertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/b' },
          ],
        },
        expectedRemovalThrows: {
          'create:ListenerArn': {
            why: 'ListenerArn is required by the schema; create() refuses it missing before any call',
            says: /ListenerArn is required/,
          },
          'create:Certificates': {
            why: 'Certificates is required by the schema; create() refuses it missing before any call',
            says: /Certificates is required/,
          },
          ...ENTRY_ARN_THROWS,
        },
      },
    ],
  },
  {
    resourceType: 'AWS::EC2::VPNGatewayRoutePropagation',
    provider: () => new EC2VPNGatewayRoutePropagationProvider(),
    physicalId: 'Prop-0123456789ab',
    createOnly: createOnlyOf('AWS::EC2::VPNGatewayRoutePropagation'),
    exempt: {},
    targets: [],
    bags: [
      {
        name: 'two route tables',
        bag: { VpnGatewayId: 'vgw-0123456789abcdef0', RouteTableIds: ['rtb-1', 'rtb-2'] },
        expectedRemovalThrows: {
          'create:VpnGatewayId': {
            why: 'VpnGatewayId is required by the schema; create() refuses it missing before any call',
            says: /VpnGatewayId is required/,
          },
          'create:RouteTableIds': {
            why: 'RouteTableIds is required by the schema; create() refuses it missing before any call',
            says: /RouteTableIds is required/,
          },
          'update-add:VpnGatewayId': {
            why: 'VpnGatewayId is required by the schema; update() refuses it missing before any call',
            says: /VpnGatewayId is required/,
          },
          'update-remove:VpnGatewayId': {
            why: 'VpnGatewayId is required by the schema; update() refuses it missing before any call',
            says: /VpnGatewayId is required/,
          },
        },
      },
    ],
  },
];
