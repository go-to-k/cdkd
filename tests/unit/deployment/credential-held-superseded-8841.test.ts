/**
 * go-to-k/cdkd#8841: a rotated access key's copy a reader may hold is kept in `supersededResources`
 * marked `heldForCredentialReaders`; a later deploy deletes it only once AWS reports every holder
 * gone, drops it unsent once the copy itself is gone, and a deploy carrying no such entry makes no
 * new call.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { carriedNotHeldByConsumers } from '../../../src/deployment/deploy-engine/consumer-held-superseded.js';
import { setCredentialRereadDelayMs } from '../../../src/deployment/credential-holder-read.js';
import {
  settleRotatedCredentialMacs,
  startRotatedCredentialMacs,
} from '../../../src/deployment/rotated-credential-macs.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource/read-state.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  classifyStateRecordAccess,
  stateSchemaVersionFor,
  type HeldCredentialReaders,
  type ResourceState,
  type SupersededResourceRecord,
} from '../../../src/types/state.js';

const kms = vi.hoisted(() => ({
  calls: 0,
  keyArn: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
}));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  const { createHmac: hmac } = await import('node:crypto');
  class FakeKMSClient {
    async send(command: { input: { Message: Uint8Array } }): Promise<unknown> {
      kms.calls++;
      return {
        KeyId: kms.keyArn,
        Mac: new Uint8Array(hmac('sha256', 'held-8841').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    credentialConfig: { profile: 'held-8841' },
  }),
}));

const NEW = 'heldCopySecretEXAMPLEvalueForTests000001';
const OTHER = 'newestCopySecretEXAMPLEvalueForTests0002';

async function macsOf(): Promise<Pick<HeldCredentialReaders, 'macs' | 'binding'>> {
  const op: {
    logicalId: string;
    newCredentialMacs?: Record<string, string>;
    newCredentialMacBinding?: { stackName: string; region: string; logicalId: string };
  } = { logicalId: 'Key' };
  startRotatedCredentialMacs(
    op as never,
    {
      physicalId: 'AKIAHELDEXAMPLE',
      resourceType: 'AWS::IAM::AccessKey',
      properties: {},
      attributes: { SecretAccessKey: NEW },
    } as ResourceState,
    {
      stackName: 'S',
      region: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    }
  );
  await settleRotatedCredentialMacs([op]);
  return { macs: op.newCredentialMacs!, binding: op.newCredentialMacBinding! };
}

describe('a held credential copy at a later deploy (#8841)', () => {
  let live: Record<string, unknown>;
  let copyGone: boolean;
  let reads: ReturnType<typeof vi.fn>;
  let copyReads: ReturnType<typeof vi.fn>;
  let warn: ReturnType<typeof vi.fn>;
  let listStacks: ReturnType<typeof vi.fn>;
  let held: Pick<HeldCredentialReaders, 'macs' | 'binding'>;

  beforeEach(async () => {
    setCredentialRereadDelayMs(0);
    kms.calls = 0;
    live = { '/app/k': NEW };
    copyGone = false;
    reads = vi.fn(async (physicalId: string) =>
      live[physicalId] === RESOURCE_NOT_FOUND
        ? RESOURCE_NOT_FOUND
        : { Name: physicalId, Type: 'String', Value: live[physicalId] }
    );
    copyReads = vi.fn(async () => (copyGone ? RESOURCE_NOT_FOUND : { UserName: 'u' }));
    warn = vi.fn();
    listStacks = vi.fn(async () => []);
    held = await macsOf();
    kms.calls = 0;
  });

  const engine = () =>
    ({
      stackRegion: 'us-east-1',
      // The gone verdict reads only a recorded route.
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
      stateBackend: { listStacks, getState: vi.fn() },
      providerRegistry: {
        getProviderFor: ({ resourceType }: { resourceType: string }) => ({
          provider: { readCurrentState: resourceType === 'AWS::IAM::AccessKey' ? copyReads : reads },
          provisionedBy: 'sdk',
        }),
      },
    }) as never;

  const entry = (holders: HeldCredentialReaders['holders']): SupersededResourceRecord => ({
    logicalId: 'Key',
    supersededAt: 1,
    state: {
      physicalId: 'AKIAHELDEXAMPLE',
      resourceType: 'AWS::IAM::AccessKey',
      provisionedBy: 'sdk',
      properties: { UserName: 'u' },
    } as ResourceState,
    heldForCredentialReaders: { ...held, holders },
  });
  const param = { logicalId: 'Param', resourceType: 'AWS::SSM::Parameter', physicalId: '/app/k', provisionedBy: 'sdk' as const, attribute: 'SecretAccessKey', path: ['Value'] };
  const plain: SupersededResourceRecord = {
    logicalId: 'Queue',
    supersededAt: 1,
    state: { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {} } as ResourceState,
  };

  it('a deploy carrying no held entry makes no read, no KMS call and no state listing', async () => {
    expect(await carriedNotHeldByConsumers(engine(), 'S', [plain], {})).toEqual([plain]);
    expect(reads).not.toHaveBeenCalled();
    expect(copyReads).not.toHaveBeenCalled();
    expect(kms.calls).toBe(0);
    expect(listStacks).not.toHaveBeenCalled();
  });

  it('keeps a held copy beside an importer-held entry the consumer check releases', async () => {
    const held1 = entry([param]);
    const importerHeld = { ...plain, heldForConsumers: true as const };
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1, importerHeld], {})).toEqual([
      importerHeld,
    ]);
    expect(listStacks).toHaveBeenCalled();
  });

  it('a live holder keeps the copy; the warning names the stack, key, key id, readers and remedy', async () => {
    const held1 = entry([param]);
    expect(await carriedNotHeldByConsumers(engine(), 'MyStack', [held1, plain], {})).toEqual([plain]);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('MyStack');
    expect(line).toContain('Key');
    expect(line).toContain('Param');
    expect(line).toContain('access key id AKIAHELDEXAMPLE');
    expect(line).toContain("aws iam delete-access-key --user-name u --access-key-id AKIAHELDEXAMPLE");
    expect(line).toContain('IAM allows two access keys per user');
    expect(line).not.toContain('/app/k');
    expect(line).not.toContain(NEW);
  });

  it('a holder that reads another value never releases the copy, and its value is never read', async () => {
    live['/app/k'] = OTHER;
    expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([param])], {})).toEqual([]);
    expect(kms.calls).toBe(0);
  });

  it.each([
    ['a positioned holder', param],
    ['a pathless holder', { ...param, path: undefined }],
    ['a holder whose failed update may still land', { ...param, mayStillApply: true as const }],
  ])('%s AWS reports gone twice releases the copy', async (_l, holder) => {
    live['/app/k'] = RESOURCE_NOT_FOUND;
    const held1 = entry([holder]);
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([held1]);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('one gone holder does not release a copy another may hold', async () => {
    live['/app/k'] = RESOURCE_NOT_FOUND;
    const held1 = entry([param, { ...param, logicalId: 'Other', physicalId: '/app/other' }]);
    live['/app/other'] = NEW;
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([]);
    expect(String(warn.mock.calls[0]?.[0])).toContain('Other');
  });

  it('a held entry with no holders keeps the copy', async () => {
    expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([])], {})).toEqual([]);
  });

  it('a copy AWS reports gone while a holder lives is dropped from state, never sent a delete', async () => {
    copyGone = true;
    const held1 = entry([param]);
    const host = { supersededResources: [held1] };
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {}, host)).toEqual([]);
    expect(host.supersededResources ?? []).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a holder read that throws keeps the copy', async () => {
    reads.mockRejectedValue(new Error('throttled'));
    expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([param])], {})).toEqual([]);
  });

  it.each([
    ['a null holder', [null]],
    ['a holder without a logical id', [{ attribute: 'SecretAccessKey' }]],
    ['holders not a list', 'x'],
  ])('%s keeps the copy and warns, never throwing', async (_label, holders) => {
    live['/app/k'] = RESOURCE_NOT_FOUND;
    const held1 = entry(holders as never);
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([]);
    expect(String(warn.mock.calls[0]?.[0])).toContain('a reader cdkd could not name');
  });

  it.each([
    ['an unknown route', { provisionedBy: 'bogus' }],
    ['an empty physical id', { physicalId: '' }],
    ['an empty logical id', { logicalId: '' }],
    ['an empty attribute', { attribute: '' }],
    ['an empty position', { path: [] }],
    ['a position outside its recorded keys', { properties: ['Tier'] }],
    ['a malformed properties list', { properties: ['Value', null] }],
    ['a malformed landing mark', { mayStillApply: 'yes' }],
  ])('a holder with %s is unknown and keeps the copy though AWS reports it gone', async (_label, over) => {
    live['/app/k'] = RESOURCE_NOT_FOUND;
    const odd = { ...param, ...over };
    expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([odd] as never)], {})).toEqual([]);
  });

  describe('a gone verdict holds only on two reads of the recorded route', () => {
    it('a NotFound the second read contradicts keeps the copy', async () => {
      reads
        .mockResolvedValueOnce(RESOURCE_NOT_FOUND)
        .mockResolvedValueOnce({ Name: '/app/k', Type: 'String', Value: NEW });
      expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([param])], {})).toEqual([]);
      expect(reads).toHaveBeenCalledTimes(2);
    });

    it('a holder with no recorded route is never gone', async () => {
      live['/app/k'] = RESOURCE_NOT_FOUND;
      const holder = { ...param, provisionedBy: undefined };
      expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([holder as never])], {})).toEqual([]);
    });

    it('a copy NotFound once is not dropped from state', async () => {
      copyReads.mockResolvedValueOnce(RESOURCE_NOT_FOUND).mockResolvedValueOnce({ UserName: 'u' });
      const held1 = entry([param]);
      const host = { supersededResources: [held1] };
      await carriedNotHeldByConsumers(engine(), 'S', [held1], {}, host);
      expect(host.supersededResources).toEqual([held1]);
    });
  });

  describe('a holder with no recorded physical id', () => {
    const unrecorded = { ...param, physicalId: undefined };
    const record = { physicalId: '/app/k', resourceType: 'AWS::SSM::Parameter', properties: {} } as ResourceState;

    it('is gone once its logical id is absent from state, with no read', async () => {
      const held1 = entry([unrecorded]);
      expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([held1]);
      expect(reads).not.toHaveBeenCalled();
    });

    it('is kept while state holds its logical id', async () => {
      expect(
        await carriedNotHeldByConsumers(engine(), 'S', [entry([unrecorded])], { Param: record })
      ).toEqual([]);
    });

    it('without a type (a nested Output reader) is never gone by absence', async () => {
      const outputReader = { logicalId: 'Outputs.KeySecret', attribute: 'SecretAccessKey' };
      expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([outputReader])], {})).toEqual([]);
    });
  });

  it('a recorded holder absent from state is still read: a retained removal may live on', async () => {
    expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([param])], {})).toEqual([]);
    expect(reads).toHaveBeenCalled();
  });

  it('a gone holder leaves the host entry; the rest stay held', async () => {
    live['/app/k'] = RESOURCE_NOT_FOUND;
    const other = { ...param, logicalId: 'Other', physicalId: '/app/other' };
    live['/app/other'] = NEW;
    const held1 = entry([param, other]);
    const host = { supersededResources: [held1] };
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {}, host)).toEqual([]);
    expect(host.supersededResources[0]!.heldForCredentialReaders!.holders).toEqual([other]);
    expect(held1.heldForCredentialReaders!.holders).toHaveLength(2);
  });

  it('a held entry stamps schema v19; none leaves the version as it was', () => {
    const state = { resources: {}, supersededResources: [entry([param])] };
    expect(stateSchemaVersionFor(state)).toBe(19);
    expect(STATE_SCHEMA_VERSION_CURRENT).toBe(19);
    expect(stateSchemaVersionFor({ resources: {}, supersededResources: [plain] })).toBe(16);
    expect(classifyStateRecordAccess(19, undefined)).toEqual({ kind: 'writable' });
  });

  it('a held entry beside a v18 attestation stamps 19; the attestation alone 18', () => {
    const TOKEN = '{{resolve:secretsmanager:s:SecretString:p}}';
    const attested = {
      physicalId: 'endpoint-1',
      resourceType: 'AWS::DMS::Endpoint',
      provisionedBy: 'cc-api',
      properties: { Password: TOKEN },
      referenceProvenance: { [TOKEN]: { region: 'us-east-1', versions: ['v1'], versionsSent: true } },
    } as unknown as ResourceState;
    expect(stateSchemaVersionFor({ resources: { R: attested } })).toBe(18);
    expect(
      stateSchemaVersionFor({ resources: { R: attested }, supersededResources: [entry([param])] })
    ).toBe(19);
  });
});
