import { describe, vi } from 'vite-plus/test';
import { describeWireCases } from './sdk-wire-harness.js';

const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-kinesis', (orig) => wrap(orig, 'KinesisClient'));
vi.mock('@aws-sdk/client-codebuild', (orig) => wrap(orig, 'CodeBuildClient'));
vi.mock('@aws-sdk/client-elasticache', (orig) => wrap(orig, 'ElastiCacheClient'));

import { CASES_18 } from './sdk-wire-cases-18.js';

describe('SDK wire coverage (batch 18)', () => {
  describeWireCases(CASES_18);
});
