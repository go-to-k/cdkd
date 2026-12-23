import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  getAccountInfo,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';
import {
  clearExpectedBucketOwnerCache,
  recordResolvedAccountId,
} from '../../../src/utils/expected-bucket-owner.js';

const sts = vi.hoisted(() => ({
  send: vi.fn(),
  accessKeyId: 'AKIAFIRST',
  config: {
    region: async () => 'us-east-1',
    credentials: async () => ({ accessKeyId: sts.accessKeyId, secretAccessKey: 's' }),
  },
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => ({ sts }) }));

function reset(): void {
  sts.accessKeyId = 'AKIAFIRST';
  sts.send.mockReset();
  setAwsEndpointOverrideSource(undefined);
  resetAccountInfoCache();
  clearExpectedBucketOwnerCache();
}

describe('getAccountInfo reuses the account the state bucket lookup got (issue #9026)', () => {
  beforeEach(() => {
    reset();
    sts.send.mockResolvedValue({ Account: '222222222222' });
  });
  afterEach(reset);

  it('sends no second GetCallerIdentity for the same credentials', async () => {
    await recordResolvedAccountId(sts, '111111111111');
    expect((await getAccountInfo()).accountId).toBe('111111111111');
    expect(sts.send).not.toHaveBeenCalled();
  });

  it('asks STS for any other credentials', async () => {
    await recordResolvedAccountId(sts, '111111111111');
    sts.accessKeyId = 'AKIASECOND';
    expect((await getAccountInfo()).accountId).toBe('222222222222');
    expect(sts.send).toHaveBeenCalledTimes(1);
  });

  it('asks real STS when the known answer came from an emulator', async () => {
    setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' }));
    await recordResolvedAccountId(sts, '000000000000');
    setAwsEndpointOverrideSource(undefined);
    expect((await getAccountInfo()).accountId).toBe('222222222222');
  });
});
