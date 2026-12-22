/**
 * go-to-k/cdkd#8841: a rotated access key's copy a reader may hold is kept in `supersededResources`
 * marked `heldForCredentialReaders`; a later deploy deletes it only once every holder is proven to
 * read another value, and a deploy carrying no such entry makes no new call.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { carriedNotHeldByConsumers } from '../../../src/deployment/deploy-engine/consumer-held-superseded.js';
import {
  noteHeldReaderWrite,
  recordCompletedSend,
} from '../../../src/deployment/deploy-engine/credential-sends.js';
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
  let sends: Map<string, unknown>;
  // The ledger shape recordCompletedSend builds: each proven holder maps to its sent leaf's verdict.
  const sendOf = (physicalId: string, paths: string[][], proven: object[] = [], verdict = 'differs') => ({
    physicalId,
    resourceType: 'AWS::SSM::Parameter',
    paths,
    sentLeaves: new Map(proven.map((h) => [h, Promise.resolve(verdict)])),
  });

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
    sends = new Map();
    kms.calls = 0;
  });

  const engine = () =>
    ({
      stackRegion: 'us-east-1',
      replacementRun: { completedSends: sends },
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

  it('a holder still holding the copy keeps it, and the warning names logical ids only', async () => {
    const held1 = entry([param]);
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1, plain], {})).toEqual([plain]);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('Key');
    expect(line).toContain('Param');
    expect(line).not.toContain('AKIAHELDEXAMPLE');
    expect(line).not.toContain('/app/k');
    expect(line).not.toContain(NEW);
  });

  it('a holder proven twice to read another value releases the copy', async () => {
    live['/app/k'] = OTHER;
    const held1 = entry([param]);
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([held1]);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(copyReads).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('a holder AWS reports gone releases the copy', async () => {
    live['/app/k'] = RESOURCE_NOT_FOUND;
    const held1 = entry([param]);
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([held1]);
  });

  it.each([
    ['no position', { ...param, path: undefined }],
    ['no type', { ...param, resourceType: undefined }],
    ['a SecureString', param],
  ])('an unprovable holder (%s) keeps the copy', async (label, holder) => {
    live['/app/k'] = OTHER;
    if (label === 'a SecureString') {
      reads.mockImplementation(async (id: string) => ({ Name: id, Type: 'SecureString', Value: OTHER }));
    }
    const held1 = entry([holder as never]);
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([]);
  });

  it('one proven holder does not release a copy another may hold', async () => {
    live['/app/k'] = OTHER;
    const held1 = entry([param, { ...param, logicalId: 'Joined', path: undefined }]);
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([]);
    expect(String(warn.mock.calls[0]?.[0])).toContain('Joined');
  });

  it('a held entry with no holders keeps the copy', async () => {
    expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([])], {})).toEqual([]);
  });

  it('a copy AWS reports gone while a holder is unprovable is dropped from state, never sent a delete', async () => {
    copyGone = true;
    const held1 = entry([{ ...param, path: undefined }]);
    const host = { supersededResources: [held1] };
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {}, host)).toEqual([]);
    expect(host.supersededResources ?? []).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  describe('a write this deploy completed proves its holder off', () => {
    const pathless = { ...param, path: undefined, properties: ['Value'] };

    // A pathless holder is no longer proven by a write: a whole value can still embed the key.
    it('a completed send of every holding property never releases a pathless holder', async () => {
      sends.set('Param', sendOf('/app/k', [['Value'], ['Tier']]));
      expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([pathless])], {})).toEqual([]);
    });

    it('a positioned holder whose sent value MACs unequal is released with no read', async () => {
      const held1 = entry([param]);
      sends.set('Param', sendOf('/app/k', [['Value']], [param]));
      expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([held1]);
      expect(reads).not.toHaveBeenCalled();
    });

    it.each([['equal'], ['unknown']])(
      'a positioned holder whose sent value MACs %s is not released by the send',
      async (verdict) => {
        live['/app/k'] = NEW;
        sends.set('Param', sendOf('/app/k', [['Value']], [param], verdict));
        expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([param])], {})).toEqual([]);
      }
    );

    it('a send to a resource of another type proves nothing', async () => {
      live['/app/k'] = NEW;
      sends.set('Param', { ...sendOf('/app/k', [['Value']], [param]), resourceType: 'AWS::Other::Type' });
      expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([param])], {})).toEqual([]);
    });

    it.each([
      ['another physical id', sendOf('/app/other', [['Value']], [pathless])],
      ['a holding property left unsent', sendOf('/app/k', [['Tier']])],
    ])('a send to %s proves nothing', async (_label, send) => {
      sends.set('Param', send);
      expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([pathless])], {})).toEqual([]);
    });

    it('a holder without properties (a nested Output reader) is never proven by a send', async () => {
      sends.set('Param', sendOf('/app/k', [['Value']]));
      const held1 = entry([{ ...param, path: undefined, properties: undefined } as never]);
      expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([]);
    });
  });

  it('a pathless holder AWS reports gone releases the copy', async () => {
    live['/app/k'] = RESOURCE_NOT_FOUND;
    const held1 = entry([{ ...param, path: undefined }]);
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([held1]);
  });

  it('a holder read that throws keeps the copy', async () => {
    live['/app/k'] = OTHER;
    reads.mockRejectedValue(new Error('throttled'));
    expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([param])], {})).toEqual([]);
  });

  it.each([
    ['a null holder', [null]],
    ['a holder without a logical id', [{ attribute: 'SecretAccessKey' }]],
    ['holders not a list', 'x'],
  ])('%s keeps the copy and warns, never throwing', async (_label, holders) => {
    live['/app/k'] = OTHER;
    const held1 = entry(holders as never);
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([]);
    expect(String(warn.mock.calls[0]?.[0])).toContain('a reader cdkd could not name');
  });

  it.each([
    ['gone, then another value', [RESOURCE_NOT_FOUND, OTHER]],
    ['another value, then gone', [OTHER, RESOURCE_NOT_FOUND]],
  ])('a mix of answers (%s) proves nothing', async (_label, answers) => {
    let n = 0;
    reads.mockImplementation(async (physicalId: string) => {
      // Alternating: no single answer ever comes twice in a row.
      const value = answers[n++ % answers.length];
      return value === RESOURCE_NOT_FOUND ? RESOURCE_NOT_FOUND : { Name: physicalId, Type: 'String', Value: value };
    });
    expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([param])], {})).toEqual([]);
  });

  it.each([
    ['an unknown route', { provisionedBy: 'bogus' }],
    ['an empty physical id', { physicalId: '' }],
    ['an empty logical id', { logicalId: '' }],
    ['an empty attribute', { attribute: '' }],
    ['an empty position', { path: [] }],
    ['a position outside its recorded keys', { properties: ['Tier'] }],
  ])('a holder with %s is unknown and keeps the copy', async (_label, over) => {
    live['/app/k'] = RESOURCE_NOT_FOUND;
    const odd = { ...param, ...over };
    sends.set('Param', sendOf('/app/k', [['Value']], [odd]));
    expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([odd] as never)], {})).toEqual([]);
  });

  it('a renamed producer (`cdkd refactor`) still checks under the id the MAC was taken with', async () => {
    const renamed = { ...entry([param]), logicalId: 'NewKey' };
    expect(await carriedNotHeldByConsumers(engine(), 'S', [renamed], {})).toEqual([]);
  });

  it('a MAC under another binding proves nothing', async () => {
    live['/app/k'] = OTHER;
    const held1 = entry([param]);
    delete held1.heldForCredentialReaders!.binding;
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([]);
  });

  it('a malformed properties list makes its holder unknown, never filtered down to a proof', async () => {
    // The position alone would prove it: only the malformed list must keep it.
    const malformed = { ...param, properties: ['Value', null] };
    sends.set('Param', sendOf('/app/k', [['Value']], [malformed]));
    const held1 = entry([malformed] as never);
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([]);
  });

  describe('a holder whose failed update may still land (mayStillApply)', () => {
    const landing = { ...param, mayStillApply: true as const };

    it('is not released by a verbatim read differing twice', async () => {
      live['/app/k'] = OTHER;
      expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([landing])], {})).toEqual([]);
      expect(kms.calls).toBe(0);
      expect(String(warn.mock.calls[0]?.[0])).toContain('no longer reads the key');
    });

    it('is released by a later completed write declared over its value', async () => {
      sends.set('Param', sendOf('/app/k', [['Value']], [landing]));
      const held1 = entry([landing]);
      expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([held1]);
    });

    it('is released once AWS reports it gone', async () => {
      live['/app/k'] = RESOURCE_NOT_FOUND;
      const held1 = entry([landing]);
      expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([held1]);
    });
  });

  describe('a gone verdict holds only on two reads of the recorded route', () => {
    const pathless = { ...param, path: undefined };

    it('a NotFound the second read contradicts keeps the copy', async () => {
      reads
        .mockResolvedValueOnce(RESOURCE_NOT_FOUND)
        .mockResolvedValueOnce({ Name: '/app/k', Type: 'String', Value: NEW });
      expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([pathless])], {})).toEqual([]);
      expect(reads).toHaveBeenCalledTimes(2);
    });

    it('a positioned holder\'s NotFound the second read contradicts keeps the copy', async () => {
      reads
        .mockResolvedValueOnce(RESOURCE_NOT_FOUND)
        .mockResolvedValueOnce({ Name: '/app/k', Type: 'String', Value: NEW });
      expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([param])], {})).toEqual([]);
    });

    it.each([
      ['a pathless holder', { ...param, path: undefined, provisionedBy: undefined }],
      ['a positioned holder', { ...param, provisionedBy: undefined }],
    ])('%s with no recorded route is never gone', async (_label, holder) => {
      live['/app/k'] = RESOURCE_NOT_FOUND;
      expect(await carriedNotHeldByConsumers(engine(), 'S', [entry([holder as never])], {})).toEqual([]);
    });

    it('a copy NotFound once is not dropped from state', async () => {
      copyReads.mockResolvedValueOnce(RESOURCE_NOT_FOUND).mockResolvedValueOnce({ UserName: 'u' });
      const held1 = entry([pathless]);
      const host = { supersededResources: [held1] };
      await carriedNotHeldByConsumers(engine(), 'S', [held1], {}, host);
      expect(host.supersededResources).toEqual([held1]);
    });
  });

  it('a holder proven off leaves the host entry; the rest stay held', async () => {
    live['/app/k'] = OTHER;
    const unknown = { ...param, logicalId: 'Joined', path: undefined };
    const held1 = entry([param, unknown]);
    const host = { supersededResources: [held1] };
    expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {}, host)).toEqual([]);
    expect(host.supersededResources[0]!.heldForCredentialReaders!.holders).toEqual([unknown]);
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
  describe('a declared write that re-sends the held key (a dynamic reference to a holder)', () => {
    const fn = {
      logicalId: 'Fn',
      resourceType: 'AWS::Lambda::Function',
      physicalId: 'fn',
      provisionedBy: 'sdk' as const,
      attribute: 'SecretAccessKey',
      path: ['Environment', 'Variables', 'K'],
      properties: ['Environment'],
    };
    const secret = {
      logicalId: 'Secret',
      resourceType: 'AWS::SecretsManager::Secret',
      physicalId: 'arn:secret',
      provisionedBy: 'sdk' as const,
      attribute: 'SecretAccessKey',
      path: ['SecretString'],
      properties: ['SecretString'],
    };
    const deployOf = (host: { supersededResources?: SupersededResourceRecord[] }) => {
      const base = engine() as unknown as Record<string, unknown>;
      return {
        ...base,
        replacementRun: { completedSends: undefined, heldEntriesCache: undefined, resolutionReadsOf: new Map(), taintedThisDeploy: new WeakSet(), supersededHost: host },
        noEchoRun: { noEchoMacKept: new Map() },
      } as never;
    };
    const holdersIn = (host: { supersededResources?: SupersededResourceRecord[] }) =>
      host.supersededResources?.[0]?.heldForCredentialReaders?.holders.map((h) => h.logicalId);

    it('keeps the holder, so the next deploy that moves the Secret off still keeps the copy', async () => {
      const held1 = entry([fn, secret]);
      const host = { supersededResources: [held1] };
      // Fn now reads {{resolve:secretsmanager:Secret}}, which still answers the held key.
      const first = deployOf(host);
      recordCompletedSend(first, 'S', 'Fn', fn.resourceType, 'fn', { wroteWholeValuesAt: [['Environment']] }, {
        properties: { Environment: { Variables: { K: NEW, MODE: 'b' } } },
        templateProperties: {
          Environment: { Variables: { K: '{{resolve:secretsmanager:arn:secret}}', MODE: 'b' } },
        },
        route: 'sdk',
      });
      expect(await carriedNotHeldByConsumers(first, 'S', [held1], {}, host)).toEqual([]);
      expect(holdersIn(host)).toEqual(['Fn', 'Secret']);
      const second = deployOf(host);
      const carried = host.supersededResources[0]!;
      recordCompletedSend(second, 'S', 'Secret', secret.resourceType, 'arn:secret', {
        wroteWholeValuesAt: [['SecretString']],
      }, { properties: { SecretString: OTHER }, templateProperties: { SecretString: OTHER }, route: 'sdk' });
      expect(await carriedNotHeldByConsumers(second, 'S', [carried], {}, host)).toEqual([]);
      expect(holdersIn(host)).toEqual(['Fn']);
    });

    it('a JSON secret embedding the key MACs unequal but proves nothing; removing the Secret keeps the copy', async () => {
      const held1 = entry([fn, secret]);
      const host = { supersededResources: [held1] };
      const first = deployOf(host);
      recordCompletedSend(first, 'S', 'Fn', fn.resourceType, 'fn', { wroteWholeValuesAt: [['Environment']] }, {
        properties: { Environment: { Variables: { K: `{"accessKeyId":"AKIA","secretAccessKey":"${NEW}"}` } } },
        templateProperties: { Environment: { Variables: { K: '{{resolve:secretsmanager:arn:secret}}' } } },
        route: 'sdk',
      });
      expect(await carriedNotHeldByConsumers(first, 'S', [held1], {}, host)).toEqual([]);
      expect(holdersIn(host)).toEqual(['Fn', 'Secret']);
      // The source Secret is removed: it is gone, Fn still holds the key inside its JSON.
      live['arn:secret'] = RESOURCE_NOT_FOUND;
      const second = deployOf(host);
      expect(await carriedNotHeldByConsumers(second, 'S', [host.supersededResources[0]!], {}, host)).toEqual([]);
      expect(holdersIn(host)).toEqual(['Fn']);
    });

    it('releases the holder once its write sends another value', async () => {
      const held1 = entry([fn]);
      const host = { supersededResources: [held1] };
      const run = deployOf(host);
      recordCompletedSend(run, 'S', 'Fn', fn.resourceType, 'fn', { wroteWholeValuesAt: [['Environment']] }, {
        properties: { Environment: { Variables: { K: OTHER } } },
        templateProperties: { Environment: { Variables: { K: OTHER } } },
        route: 'sdk',
      });
      const deleted = await carriedNotHeldByConsumers(run, 'S', [held1], {}, host);
      expect(deleted.map((e) => e.logicalId)).toEqual(['Key']);
      // The hold is dropped before the delete, so a failed delete keeps the proof.
      expect(deleted[0]!.heldForCredentialReaders).toBeUndefined();
      expect(host.supersededResources).toEqual([deleted[0]]);
      expect(kms.calls).toBeGreaterThan(0);
    });
  });
  describe('a write that may embed the key taints its holder', () => {
    const PARAM = 'AWS::SSM::Parameter';
    const deployOf = (host: { supersededResources?: SupersededResourceRecord[] }, dynamicReferences = 0) => {
      const base = engine() as unknown as Record<string, unknown>;
      return {
        ...base,
        replacementRun: {
          completedSends: undefined,
          heldEntriesCache: undefined,
          resolutionReadsOf: new Map([['Param', { dynamicReferences }]]),
          taintedThisDeploy: new WeakSet(),
          supersededHost: host,
        },
        noEchoRun: { noEchoMacKept: new Map() },
      } as never;
    };
    const templateOf = (
      value: unknown,
      parameters: Record<string, unknown> = {},
      extra: { properties?: Record<string, unknown>; resources?: Record<string, unknown> } = {}
    ) => ({
      Parameters: parameters,
      Resources: {
        ...extra.resources,
        Param: { Type: PARAM, Properties: { Type: 'String', Value: value, ...extra.properties } },
      },
    });
    // One deploy: the update is noted before its send, recorded once it completed, then cleanup runs.
    const write = async (
      host: { supersededResources?: SupersededResourceRecord[] },
      value: unknown,
      sentValue: string,
      options: { dynamicReferences?: number; parameters?: Record<string, unknown>; route?: 'sdk' | 'cc-api' } = {}
    ) => {
      const run = deployOf(host, options.dynamicReferences);
      const template = templateOf(value, options.parameters);
      noteHeldReaderWrite(run, 'Param', PARAM, '/app/k', template);
      recordCompletedSend(run, 'S', 'Param', PARAM, '/app/k', { wroteWholeValuesAt: [['Value']] }, {
        properties: { Type: 'String', Value: sentValue },
        templateProperties: template.Resources.Param.Properties,
        route: options.route ?? 'sdk',
      });
      return carriedNotHeldByConsumers(run, 'S', [host.supersededResources![0]!], {}, host);
    };
    const saved = (host: { supersededResources?: SupersededResourceRecord[] }) =>
      JSON.parse(JSON.stringify(host)) as { supersededResources: SupersededResourceRecord[] };
    const taintOf = (host: { supersededResources?: SupersededResourceRecord[] }) =>
      host.supersededResources?.[0]?.heldForCredentialReaders?.holders[0]?.tainted;

    it('prefix-K2 from a reference: its reads MAC unequal, yet the copy stays at this deploy and the next', async () => {
      const host = { supersededResources: [entry([{ ...param }])] };
      live['/app/k'] = `prefix-${NEW}`;
      const assembled = { 'Fn::Join': ['', ['prefix-', '{{res', 'olve:secretsmanager:Creds}}']] };
      expect(await write(host, assembled, `prefix-${NEW}`, { dynamicReferences: 1 })).toEqual([]);
      expect(taintOf(host)).toBe(true);
      // The next deploy reads the persisted taint and writes nothing.
      const next = saved(host);
      const run = deployOf(next);
      expect(await carriedNotHeldByConsumers(run, 'S', [next.supersededResources[0]!], {}, next)).toEqual([]);
      expect(taintOf(next)).toBe(true);
    });

    it('a later clean audited write clears the taint and its proof applies', async () => {
      const host = { supersededResources: [entry([{ ...param, tainted: true as const }])] };
      live['/app/k'] = OTHER;
      const deleted = await write(host, OTHER, OTHER);
      expect(deleted.map((e) => e.logicalId)).toEqual(['Key']);
    });

    it('a clean audited write that re-sends the key clears the taint, so a later read decides', async () => {
      const host = { supersededResources: [entry([{ ...param, tainted: true as const }])] };
      expect(await write(host, NEW, NEW)).toEqual([]);
      expect(taintOf(host)).toBeUndefined();
    });

    it('a malformed taint mark keeps the copy though the read shows another value', async () => {
      live['/app/k'] = OTHER;
      const held1 = entry([{ ...param, tainted: 'yes' } as never]);
      expect(await carriedNotHeldByConsumers(engine(), 'S', [held1], {})).toEqual([]);
    });

    it('a Cloud Control write neither proves nor clears the taint', async () => {
      const host = { supersededResources: [entry([{ ...param, provisionedBy: 'cc-api' as const, tainted: true as const }])] };
      live['/app/k'] = OTHER;
      expect(await write(host, OTHER, OTHER, { route: 'cc-api' })).toEqual([]);
      expect(taintOf(host)).toBe(true);
    });

    it('a tainted holder AWS reports gone still releases the copy', async () => {
      const host = { supersededResources: [entry([{ ...param, tainted: true as const }])] };
      live['/app/k'] = RESOURCE_NOT_FOUND;
      const run = deployOf(host);
      expect(await carriedNotHeldByConsumers(run, 'S', [host.supersededResources[0]!], {}, host)).toHaveLength(1);
    });

    it.each([
      ['a GetAtt of the producer', { 'Fn::Join': ['', ['prefix-', { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] }]] }, {}],
      ['a trimmed Sub reference to the producer', { 'Fn::Sub': 'prefix-${ Key.SecretAccessKey }' }, {}],
      ['an SSM-typed parameter', { 'Fn::Sub': 'prefix-${Fed}' }, { Fed: { Type: 'AWS::SSM::Parameter::Value<String>' } }],
      ['a Ref to an SSM-typed parameter', { Ref: 'Fed' }, { Fed: { Type: 'AWS::SSM::Parameter::Value<String>' } }],
    ])('%s taints the write', async (_l, value, parameters) => {
      const host = { supersededResources: [entry([{ ...param }])] };
      live['/app/k'] = `prefix-${NEW}`;
      expect(await write(host, value, `prefix-${NEW}`, { parameters })).toEqual([]);
      expect(taintOf(host)).toBe(true);
    });

    it.each([
      ['Custom::AWS', { 'Fn::GetAtt': ['Reader', 'Parameter.Value'] }],
      ['AWS::CloudFormation::CustomResource', { Ref: 'Reader' }],
      ['AWS::CloudFormation::Stack', { 'Fn::Sub': 'prefix-${Reader.Outputs.Value}' }],
    ])('a value a %s resource returns taints the write (it can echo a holder)', (type, read) => {
      const host = { supersededResources: [entry([{ ...param }])] };
      const value = { 'Fn::Join': ['', ['prefix-', read]] };
      const template = templateOf(value, {}, { resources: { Reader: { Type: type, Properties: {} } } });
      expect(noteHeldReaderWrite(deployOf(host), 'Param', PARAM, '/app/k', template)).toBe(true);
      expect(taintOf(host)).toBe(true);
    });

    it('a read of the producer outside the written member does not taint', () => {
      const host = { supersededResources: [entry([{ ...param }])] };
      const template = templateOf('plain', {}, {
        properties: { Description: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] } },
      });
      expect(noteHeldReaderWrite(deployOf(host), 'Param', PARAM, '/app/k', template)).toBe(false);
      expect(taintOf(host)).toBeUndefined();
    });

    it('a holder already tainted reports no change, so nothing is saved again', () => {
      const host = { supersededResources: [entry([{ ...param, tainted: true as const }])] };
      expect(noteHeldReaderWrite(deployOf(host, 1), 'Param', PARAM, '/app/k', templateOf('x'))).toBe(false);
      expect(taintOf(host)).toBe(true);
    });

    it('a write whose resolution was never counted is tainted', async () => {
      const host = { supersededResources: [entry([{ ...param }])] };
      const run = deployOf(host);
      (run as { replacementRun: { resolutionReadsOf: Map<string, unknown> } }).replacementRun.resolutionReadsOf.clear();
      noteHeldReaderWrite(run, 'Param', PARAM, '/app/k', templateOf('plain'));
      expect(taintOf(host)).toBe(true);
    });

    it('a clean write of another resource leaves the holder untainted', async () => {
      const host = { supersededResources: [entry([{ ...param }])] };
      noteHeldReaderWrite(deployOf(host), 'Param', PARAM, '/app/other', templateOf({ Ref: 'Key' }));
      expect(taintOf(host)).toBeUndefined();
    });
  });
});
