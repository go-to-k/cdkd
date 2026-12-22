import { afterAll, beforeAll, describe, vi } from 'vite-plus/test';
import { describeWireCases } from './sdk-wire-harness.js';

const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-fsx', (orig) => wrap(orig, 'FSxClient'));
vi.mock('@aws-sdk/client-neptune', (orig) => wrap(orig, 'NeptuneClient'));
vi.mock('@aws-sdk/client-ec2', (orig) => wrap(orig, 'EC2Client'));
vi.mock('@aws-sdk/client-docdb', (orig) => wrap(orig, 'DocDBClient'));

import { CASES_15, describeFsxExtras } from './sdk-wire-cases-15.js';
import { allowUnscopedCreateTokensForTests } from '../../../src/provisioning/providers/idempotency-token.js';

let unscopedBefore = false;
beforeAll(() => {
  unscopedBefore = allowUnscopedCreateTokensForTests(true);
});
afterAll(() => {
  allowUnscopedCreateTokensForTests(unscopedBefore);
});

describe('SDK wire coverage (batch 15)', () => {
  describeWireCases(CASES_15);
});

describeFsxExtras();
