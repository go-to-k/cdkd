import { describe, vi } from 'vite-plus/test';
import { EC2Client } from '@aws-sdk/client-ec2';
import { describeWireCases } from './sdk-wire-harness.js';

// The client classes the #7236 cases reach (`sdk-wire-cases-7236.ts`), wrapped
// as in `sdk-wire-coverage.test.ts`. The route propagation provider takes its
// EC2 client from `getAwsClients()`, so that module answers a wrapped client.
const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-ec2', (orig) => wrap(orig, 'EC2Client'));
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', (orig) =>
  wrap(orig, 'ElasticLoadBalancingV2Client')
);

const clients = { ec2: new EC2Client({}), credentialConfig: {} };
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => clients }));

import { CASES_7236 } from './sdk-wire-cases-7236.js';

describe('SDK wire coverage (ListenerCertificate, VPNGatewayRoutePropagation)', () => {
  describeWireCases(CASES_7236);
});
