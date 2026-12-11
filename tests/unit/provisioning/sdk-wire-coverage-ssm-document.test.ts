import { describe, vi } from 'vite-plus/test';
import { describeWireCases } from './sdk-wire-harness.js';

// The client class the SSM document provider reaches
// (`sdk-wire-cases-ssm-document.ts`), wrapped as in `sdk-wire-coverage.test.ts`.
const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-ssm', (orig) => wrap(orig, 'SSMClient'));

import { CASES_SSM_DOCUMENT } from './sdk-wire-cases-ssm-document.js';

describe('SDK wire coverage (SSM document)', () => {
  describeWireCases(CASES_SSM_DOCUMENT);
});
