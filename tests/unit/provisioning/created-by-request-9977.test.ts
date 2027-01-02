/**
 * go-to-k/cdkd#9977: a named resource is taken over only when it was created while the journaled
 * Cloud Control request ran.
 */
import { beforeEach, expect, it, vi } from 'vite-plus/test';
import { createdByRequest } from '../../../src/provisioning/cloud-control/created-by-request.js';

const read = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/cloud-control/read.js', () => ({
  readCcResourceModelOutcome: read,
}));
const schema = vi.hoisted(() => ({ readOnly: undefined as ReadonlySet<string> | undefined }));
vi.mock('../../../src/provisioning/read-only-properties.js', () => ({
  getTopLevelReadOnlyProperties: () => Promise.resolve(schema.readOnly),
}));

const ACCEPTED = Date.parse('2027-01-02T00:36:47.500Z');
const COMPLETED = Date.parse('2027-01-02T00:38:10Z');
const ask = (
  model: Record<string, unknown> | undefined,
  failure = { failure: 'AccessDenied', transient: false }
): Promise<boolean | 'unanswered'> => {
  read.mockResolvedValue(model === undefined ? failure : { model });
  return createdByRequest.call(
    {} as never,
    'AWS::ElastiCache::ServerlessCache',
    'my-cache',
    ACCEPTED,
    COMPLETED
  );
};

beforeEach(() => {
  read.mockReset();
  schema.readOnly = new Set(['ARN', 'CreateTime', 'Status']);
});

it.each<[string, unknown, boolean]>([
  ['during the request', '2027-01-02T00:36:50.369Z', true],
  ['in the second it was accepted, cut to the second', '2027-01-02T00:36:47Z', true],
  ['as epoch seconds', ACCEPTED / 1000 + 5, true],
  ['as epoch milliseconds', ACCEPTED + 5, true],
  ['during it, in another offset', '2027-01-02T09:36:50+09:00', true],
  ['before the request', '2027-01-02T00:36:46Z', false],
  ['after it ended', '2027-01-02T00:38:11Z', false],
  ['without an offset', '2027-01-02T00:36:50', false],
  ['as free text', 'Sat Jan 02 2027', false],
  ['not at all', undefined, false],
])('created %s', async (_when, CreateTime, answer) => {
  expect(await ask({ CreateTime })).toBe(answer);
});

it('answers false when the read fails, and when two creation times disagree', async () => {
  expect(await ask(undefined)).toBe(false);
  schema.readOnly = new Set(['CreateTime', 'CreatedAt']);
  expect(
    await ask({ CreateTime: '2027-01-02T00:36:50Z', CreatedAt: '2026-01-01T00:00:00Z' })
  ).toBe(false);
});

it.each([undefined, new Set(['ARN', 'LastModifiedTime', 'CreatedBy'])])(
  'reads nothing for a type without a creation time',
  async (readOnly) => {
    schema.readOnly = readOnly;
    expect(await ask({ CreateTime: '2027-01-02T00:36:50Z' })).toBe(false);
    expect(read).not.toHaveBeenCalled();
  }
);

it.each([
  { failure: 'ThrottlingException', transient: true },
  { failure: 'ServiceUnavailable', transient: false, unanswered: true },
])('asks again later when AWS does not answer for now ($failure)', async (failure) => {
  expect(await ask(undefined, failure)).toBe('unanswered');
});
