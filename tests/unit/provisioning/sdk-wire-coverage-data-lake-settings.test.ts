import { describe, vi } from 'vite-plus/test';
import { ACCOUNT, describeWireCases } from './sdk-wire-harness.js';

const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-lakeformation', (orig) => wrap(orig, 'LakeFormationClient'));
vi.mock('../../../src/utils/logger.js', async (orig) => {
  const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  return {
    ...(await orig<Record<string, unknown>>()),
    getLogger: () => ({ ...logger, child: () => logger }),
  };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => undefined }));
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getAccountInfo: async () => ({ accountId: ACCOUNT }),
}));

import { CASES_DATA_LAKE_SETTINGS } from './sdk-wire-cases-data-lake-settings.js';

describe('SDK wire coverage (data lake settings)', () => {
  describeWireCases(CASES_DATA_LAKE_SETTINGS);
});
