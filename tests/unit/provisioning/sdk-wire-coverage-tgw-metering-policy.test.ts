import { describe, vi } from 'vite-plus/test';
import { EC2Client } from '@aws-sdk/client-ec2';
import { describeWireCases } from './sdk-wire-harness.js';

const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-ec2', (orig) => wrap(orig, 'EC2Client'));

const clients = { ec2: new EC2Client({}), credentialConfig: {} };
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => clients }));

import { CASES_TGW_METERING_POLICY } from './sdk-wire-cases-tgw-metering-policy.js';

describe('SDK wire coverage (transit gateway metering policy)', () => {
  describeWireCases(CASES_TGW_METERING_POLICY);
});
