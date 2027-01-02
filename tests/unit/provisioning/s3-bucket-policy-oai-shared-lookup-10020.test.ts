import { beforeEach, expect, it, vi } from 'vite-plus/test';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFront: { send } }),
}));

import { withCallNotes } from '../../../src/utils/accepted-writes.js';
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

it('tells every read that waited on a failed lookup', async () => {
  const cut = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  send.mockRejectedValueOnce(cut);
  const told: unknown[] = [];
  const first = resolveOaiCanonicalUserId('E1', debug);
  const waiting = withCallNotes(
    { failed: (error) => told.push(error) },
    () => resolveOaiCanonicalUserId('E1', debug)
  );
  expect(await Promise.all([first, waiting])).toEqual([null, null]);
  expect(told).toEqual([cut]);
});

it('asks again after a cut connection, not after a refusal', async () => {
  send.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
  expect(await resolveOaiCanonicalUserId('E1', debug)).toBeNull();
  send.mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'AccessDenied' }));
  expect(await resolveOaiCanonicalUserId('E1', debug)).toBeNull();
  expect(await resolveOaiCanonicalUserId('E1', debug)).toBeNull();
  expect(send).toHaveBeenCalledTimes(2);
});
