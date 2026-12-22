import { describe, vi } from 'vite-plus/test';
import { describeWireCases } from './sdk-wire-harness.js';

const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-glue', (orig) => wrap(orig, 'GlueClient'));
vi.mock('@aws-sdk/client-sts', (orig) => wrap(orig, 'STSClient'));

import { CASES_9, describeGlueExtras } from './sdk-wire-cases-9.js';

describe('SDK wire coverage (batch 9)', () => {
  describeWireCases(CASES_9);
});

describeGlueExtras();
