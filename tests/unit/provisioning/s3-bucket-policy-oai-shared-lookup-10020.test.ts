import { beforeEach, expect, it, vi } from 'vite-plus/test';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFront: { send } }),
}));

import {
  clearOaiCanonicalUserIdCacheForTest,
  resolveOaiCanonicalUserId,
} from '../../../src/provisioning/providers/s3-bucket-policy-oai.js';

const found = { CloudFrontOriginAccessIdentity: { S3CanonicalUserId: 'canonical' } };
const debug = (): void => {};

beforeEach(() => {
  send.mockReset();
  clearOaiCanonicalUserIdCacheForTest();
});

it('two reads at once share one lookup', async () => {
  send.mockResolvedValue(found);
  expect(
    await Promise.all([resolveOaiCanonicalUserId('E1', debug), resolveOaiCanonicalUserId('E1', debug)])
  ).toEqual(['canonical', 'canonical']);
  expect(send).toHaveBeenCalledTimes(1);
});

it('asks again after a cut connection, not after a refusal', async () => {
  send.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
  expect(await resolveOaiCanonicalUserId('E1', debug)).toBeNull();
  send.mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'AccessDenied' }));
  expect(await resolveOaiCanonicalUserId('E1', debug)).toBeNull();
  expect(await resolveOaiCanonicalUserId('E1', debug)).toBeNull();
  expect(send).toHaveBeenCalledTimes(2);
});
