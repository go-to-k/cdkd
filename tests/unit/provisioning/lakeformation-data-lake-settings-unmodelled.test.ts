import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mockWarn = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => undefined }));
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: async () => ({ accountId: '123456789012', region: 'us-east-1' }),
}));
vi.mock('../../../src/utils/logger.js', async (original) => {
  const logger = { debug: () => {}, info: () => {}, warn: mockWarn, error: () => {} };
  return {
    ...(await original<Record<string, unknown>>()),
    getLogger: () => ({ ...logger, child: () => logger }),
  };
});

import { Readable } from 'node:stream';
import { LakeFormationClient } from '@aws-sdk/client-lakeformation';
import { LakeFormationDataLakeSettingsProvider } from '../../../src/provisioning/providers/lakeformation-data-lake-settings-provider.js';

const TYPE = 'AWS::LakeFormation::DataLakeSettings';
const admin = (name: string) => ({
  DataLakePrincipalIdentifier: `arn:aws:iam::123456789012:role/${name}`,
});
let live: Record<string, unknown>;
let writes: number;

/** The real SDK client over a fake endpoint, so what it drops is what the SDK drops. */
function provider(): LakeFormationDataLakeSettingsProvider {
  const made = new LakeFormationDataLakeSettingsProvider();
  made.writeLoop.sleep = async () => {};
  (made as unknown as { client: LakeFormationClient }).client = new LakeFormationClient({
    region: 'us-east-1',
    credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
    requestHandler: {
      handle: async (request: { path: string; body: string }) => {
        const get = request.path.includes('GetDataLakeSettings');
        if (!get) {
          live = (JSON.parse(request.body) as { DataLakeSettings: typeof live }).DataLakeSettings;
          // Another writer drops the entry once, so the provider writes a second time.
          if (++writes === 1) live = { DataLakeAdmins: [admin('human')], NewerMember: 'hush' };
        }
        const body = get ? JSON.stringify({ DataLakeSettings: live }) : '{}';
        return {
          response: {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: Readable.from([Buffer.from(body)]),
          },
        };
      },
    } as never,
  });
  return made;
}

beforeEach(() => {
  mockWarn.mockReset();
  writes = 0;
});

describe('members of the settings the SDK does not model (#8998)', () => {
  it('warns by name, once, before the write that loses them', async () => {
    live = {
      DataLakeAdmins: [{ ...admin('human'), NewerNested: 'hush' }],
      NewerMember: { Deep: 'hush' },
      NewerOff: false,
      NewerNull: null,
      NewerEmpty: [],
    };
    await provider().create('S', TYPE, { Admins: [admin('a')] });
    expect(live).toMatchObject({ DataLakeAdmins: [admin('human'), admin('a')] });
    expect(writes).toBe(2);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const text = String(mockWarn.mock.calls[0]![0]);
    expect(text).toContain('hold DataLakeAdmins.NewerNested, NewerMember, which');
    expect(text).not.toContain('hush');
    expect(text).not.toContain('NewerOff');
  });

  it('says nothing when it writes nothing, or when every member is known', async () => {
    live = { DataLakeAdmins: [admin('human')], NewerMember: 'x' };
    await provider().create('S', TYPE, { Parameters: {} });
    expect(mockWarn).not.toHaveBeenCalled();
    writes = 1;
    live = { DataLakeAdmins: [admin('human')], Parameters: { SET_CONTEXT: 'TRUE' } };
    await provider().create('S', TYPE, { Admins: [admin('a')] });
    expect(mockWarn).not.toHaveBeenCalled();
  });
});
