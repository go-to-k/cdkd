import { describe, vi } from 'vite-plus/test';
import { FraudDetectorClient } from '@aws-sdk/client-frauddetector';
import { describeWireCases } from './sdk-wire-harness.js';

const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-frauddetector', (orig) => wrap(orig, 'FraudDetectorClient'));

const clients = { fraudDetector: new FraudDetectorClient({}), credentialConfig: {} };
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => clients }));

import { CASES_FRAUDDETECTOR } from './sdk-wire-cases-frauddetector.js';

describe('SDK wire coverage (Fraud Detector)', () => {
  describeWireCases(CASES_FRAUDDETECTOR);
});
