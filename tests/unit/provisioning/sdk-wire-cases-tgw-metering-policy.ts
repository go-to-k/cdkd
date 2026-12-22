import {
  TAG_THROWS,
  createOnlyOf,
  setOutputOverrides,
  type Throw,
  type TypeCase,
} from './sdk-wire-harness.js';
import { EC2TransitGatewayMeteringPolicyProvider } from '../../../src/provisioning/providers/ec2-transit-gateway-metering-policy-provider.js';

const TYPE = 'AWS::EC2::TransitGatewayMeteringPolicy';
const ID = 'tgw-mp-0123456789abcdef0';
const GATEWAY_REQUIRED: Throw = {
  why: 'TransitGatewayId is required by the schema; create() refuses it missing before any call',
  says: /TransitGatewayId must be a transit gateway id/,
};

/** The live list is the previous bag's: update() diffs against what the policy has. */
export const CASES_TGW_METERING_POLICY: TypeCase[] = [
  {
    resourceType: TYPE,
    provider: () => new EC2TransitGatewayMeteringPolicyProvider(),
    physicalId: ID,
    createOnly: createOnlyOf(TYPE),
    arm: (_id, previous) =>
      setOutputOverrides({
        CreateTransitGatewayMeteringPolicyCommand: () => ({
          TransitGatewayMeteringPolicy: { TransitGatewayMeteringPolicyId: ID, State: 'pending' },
        }),
        DescribeTransitGatewayMeteringPoliciesCommand: () => ({
          TransitGatewayMeteringPolicies: [
            {
              TransitGatewayMeteringPolicyId: ID,
              State: 'available',
              MiddleboxAttachmentIds: Array.isArray(previous['MiddleboxAttachmentIds'])
                ? previous['MiddleboxAttachmentIds']
                : [],
            },
          ],
        }),
      }),
    exempt: {},
    targets: [],
    bags: [
      {
        name: 'every declared property',
        bag: {
          TransitGatewayId: 'tgw-1',
          MiddleboxAttachmentIds: ['tgw-attach-1', 'tgw-attach-2'],
          Tags: [{ Key: 'k1', Value: 'v1' }],
        },
        expectedRemovalThrows: {
          ...TAG_THROWS(['create', 'update-add', 'update-remove'], 1),
          'create:TransitGatewayId': GATEWAY_REQUIRED,
        },
      },
    ],
  },
];
