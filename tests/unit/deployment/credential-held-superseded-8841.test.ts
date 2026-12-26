/**
 * go-to-k/cdkd#8841: a rotated access key a reader may hold is kept in `supersededResources` marked
 * `heldForCredentialReaders`. cdkd never deletes it. Each deploy reads IAM once at its start: a key
 * reported gone is dropped, unsent, by the cleanup; every other one is warned about. An old copy of
 * the IAM user owning it is kept. A deploy carrying no such entry makes no new call.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { carriedNotHeldByConsumers } from '../../../src/deployment/deploy-engine/consumer-held-superseded.js';
import {
  heldKeyUserNames,
  settleHeldCredentialCopies,
} from '../../../src/deployment/deploy-engine/credential-held-superseded.js';
import { holdRemovalsOfKeptRows } from '../../../src/deployment/deploy-engine/nested-cleanup.js';
import { setGoneRereadDelayMs } from '../../../src/deployment/held-copy-gone.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource/read-state.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  classifyStateRecordAccess,
  stateSchemaVersionFor,
  type HeldCredentialReaders,
  type ResourceState,
  type SupersededResourceRecord,
} from '../../../src/types/state.js';

describe('a kept rotated key at a later deploy (#8841)', () => {
  let keyGone: boolean;
  let keyReads: ReturnType<typeof vi.fn>;
  let otherReads: ReturnType<typeof vi.fn>;
  let warn: ReturnType<typeof vi.fn>;
  let info: ReturnType<typeof vi.fn>;
  let listStacks: ReturnType<typeof vi.fn>;
  const heldOwners: unknown[] = [];

  beforeEach(() => {
    shared = undefined;
    setGoneRereadDelayMs(0);
    keyGone = false;
    keyReads = vi.fn(async () => (keyGone ? RESOURCE_NOT_FOUND : { UserName: 'u' }));
    otherReads = vi.fn(async () => RESOURCE_NOT_FOUND);
    warn = vi.fn();
    info = vi.fn();
    listStacks = vi.fn(async () => []);
    heldOwners.length = 0;
  });

  let shared: unknown;
  const engine = () =>
    (shared ??= {
      stackRegion: 'us-east-1',
      replacementRun: { owedReadersAbove: [] },
      logger: { debug: vi.fn(), info, warn, error: vi.fn() },
      stateBackend: { listStacks, getState: vi.fn() },
      providerRegistry: {
        getProviderFor: ({ resourceType }: { resourceType: string }) => ({
          provider: {
            readCurrentState: resourceType === 'AWS::IAM::AccessKey' ? keyReads : otherReads,
            readHeldKey: (id: string, props: unknown, owner: unknown) => (
              heldOwners.push(owner), (keyReads as (...a: unknown[]) => unknown)(id, 'Key', 'AWS::IAM::AccessKey', props)
            ),
          },
          provisionedBy: 'sdk',
        }),
      },
    }) as never;
  /** One deploy: the start read over `host` (else the carried rows), then the cleanup's check. */
  const carried = async (
    rows: SupersededResourceRecord[],
    host?: { supersededResources: SupersededResourceRecord[] }
  ) => {
    await settleHeldCredentialCopies(engine(), 'S', host ?? { supersededResources: rows });
    return carriedNotHeldByConsumers(engine(), 'S', rows, {}, host);
  };

  const entry = (
    holders: HeldCredentialReaders['holders'] = [{ logicalId: 'Param', resourceType: 'AWS::SSM::Parameter', physicalId: '/app/k' }],
    over: Partial<ResourceState> = {}
  ): SupersededResourceRecord => ({
    logicalId: 'Key',
    supersededAt: 1,
    state: {
      physicalId: 'AKIAHELDEXAMPLE',
      resourceType: 'AWS::IAM::AccessKey',
      provisionedBy: 'sdk',
      properties: { UserName: 'u' },
      dependencies: ['User'],
      ...over,
    } as ResourceState,
    heldForCredentialReaders: { holders },
  });
  const plain: SupersededResourceRecord = {
    logicalId: 'Queue',
    supersededAt: 1,
    state: { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {} } as ResourceState,
  };
  const oldUser = (name: string): SupersededResourceRecord => ({
    logicalId: 'User',
    supersededAt: 1,
    state: { physicalId: name, resourceType: 'AWS::IAM::User', properties: {} } as ResourceState,
  });

  it("reads a held key with its recorded owner's UserId; none for a missing or malformed id", async () => {
    const withOwner = { ...entry(), heldForCredentialReaders: { holders: [], ownerUserId: 'AIDAOWNER' } };
    const malformed = { ...entry(), heldForCredentialReaders: { holders: [], ownerUserId: 7 } } as unknown as SupersededResourceRecord;
    await carried([withOwner]);
    expect(heldOwners).toEqual([{ ownerUserId: 'AIDAOWNER' }]);
    heldOwners.length = 0;
    shared = undefined;
    await carried([entry(), malformed]);
    expect(heldOwners).toEqual([{}, {}]);
  });

  it("records the owner's UserId a read reports on the row, and warns with the IAM check only while none is known", async () => {
    const row = entry();
    keyReads.mockImplementation(async () => ({ UserName: 'u', ownerUserId: 'AIDASEEN' }));
    await carried([row]);
    expect(row.heldForCredentialReaders?.ownerUserId).toBe('AIDASEEN');
    const captured = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(captured).not.toContain('cannot tell which IAM user owns it');
    // A recorded id is never replaced by a later read.
    shared = undefined;
    keyReads.mockImplementation(async () => ({ UserName: 'u', ownerUserId: 'AIDAOTHER' }));
    await carried([row]);
    expect(row.heldForCredentialReaders?.ownerUserId).toBe('AIDASEEN');
    // Nothing reported: the warning names the exact check and no other command.
    shared = undefined;
    warn.mockClear();
    keyReads.mockImplementation(async () => undefined);
    const unread = entry();
    await carried([unread]);
    expect(unread.heldForCredentialReaders?.ownerUserId).toBeUndefined();
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('cannot tell which IAM user owns it');
    expect(text).toContain('aws iam get-user --user-name u');
    expect(text).toContain('aws iam list-access-keys --user-name u');
    expect(text).toContain('even if the key or that user is deleted');
    expect(text).toContain('stays until the stack is destroyed');
  });

  it("names the delete under the user the read found the key on, a renamed owner's new name", async () => {
    keyReads.mockImplementation(async () => ({ UserName: 'renamed', ownerUserId: 'AIDASEEN' }));
    await carried([entry()]);
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('aws iam delete-access-key --user-name renamed --access-key-id AKIAHELDEXAMPLE');
    expect(text).not.toContain('--user-name u --access-key-id');
  });

  it('a deploy carrying no held entry makes no read and no state listing', async () => {
    expect(await carried([plain])).toEqual([plain]);
    expect(keyReads).not.toHaveBeenCalled();
    expect(otherReads).not.toHaveBeenCalled();
    expect(listStacks).not.toHaveBeenCalled();
  });

  it('a live key is kept beside an importer-held entry the consumer check releases', async () => {
    const held = entry();
    const importerHeld = { ...plain, heldForConsumers: true as const };
    expect(await carried([held, importerHeld])).toEqual([importerHeld]);
    expect(listStacks).toHaveBeenCalled();
  });

  it('a reader AWS reports gone never releases the key: no reader is read at all', async () => {
    const held = entry();
    const host = { supersededResources: [held] };
    expect(await carried([held, plain], host)).toEqual([plain]);
    expect(otherReads).not.toHaveBeenCalled();
    expect(host.supersededResources).toEqual([held]);
  });

  it('a key IAM reports gone twice is dropped from state, never sent a delete', async () => {
    keyGone = true;
    const held = entry();
    const host = { supersededResources: [held, plain] };
    expect(await carried([held, plain], host)).toEqual([plain]);
    expect(host.supersededResources).toEqual([plain]);
    expect(keyReads).toHaveBeenCalledTimes(2);
    expect(String(info.mock.calls[0]?.[0])).toContain('is gone from IAM; cdkd dropped its record');
  });

  it.each([
    ['a NotFound the second read contradicts', () => keyReads.mockResolvedValueOnce(RESOURCE_NOT_FOUND).mockResolvedValueOnce({ UserName: 'u' })],
    ['a read that throws', () => keyReads.mockRejectedValue(new Error('throttled'))],
  ])('%s keeps the key and its record', async (_l, arrange) => {
    arrange();
    const held = entry();
    const host = { supersededResources: [held] };
    expect(await carried([held], host)).toEqual([]);
    expect(host.supersededResources).toEqual([held]);
  });

  it.each([
    ['no recorded route', { provisionedBy: undefined }],
    ['no physical id', { physicalId: undefined as never }],
  ])('a key with %s is never gone', async (_l, over) => {
    keyGone = true;
    const held = entry(undefined, over);
    const host = { supersededResources: [held] };
    expect(await carried([held], host)).toEqual([]);
    expect(host.supersededResources).toEqual([held]);
  });

  it("an old copy of the key's IAM user (any case) is kept while the key is, and the deploy after it drops", async () => {
    const held = entry();
    expect(await carried([held, oldUser('U'), oldUser('v')])).toEqual([
      oldUser('v'),
    ]);
    keyGone = true;
    const user = oldUser('u');
    const host = { supersededResources: [entry(), user] };
    // The run that drops the key keeps its user, which `cdkd diff` hid as held.
    expect(await carried([...host.supersededResources], host)).toEqual([]);
    expect(await carried([...host.supersededResources], host)).toEqual([user]);
  });

  it('a removed IAM user owning a kept key is held, by its name though no dependency names it', () => {
    const held = new Map<string, string>();
    const removal = (logicalId: string, physicalId: string) =>
      ({ logicalId, resourceType: 'AWS::IAM::User', dependencies: [], physicalId, remove: vi.fn() }) as never;
    holdRemovalsOfKeptRows([entry(undefined, { dependencies: [] })], {
      removals: [removal('User2', 'u'), removal('Other', 'v')],
      order: new Map(),
      unsent: vi.fn(),
      held,
    });
    expect([...held.keys()]).toEqual(['User2']);
    expect(heldKeyUserNames([entry(), plain])).toEqual(new Set(['u']));
  });

  describe('the warning, at the deploy start', () => {
    it('names the stack, key, key id, readers, IAM delete command and the two-key limit', async () => {
      await settleHeldCredentialCopies(engine(), 'MyStack', { supersededResources: [entry(), plain] });
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain('MyStack');
      expect(line).toContain('the replaced copy of Key (access key id AKIAHELDEXAMPLE) is kept');
      expect(line).toContain('Param may still read its secret');
      expect(line).toContain('aws iam delete-access-key --user-name u --access-key-id AKIAHELDEXAMPLE');
      expect(line).toContain('IAM allows two access keys per user');
      expect(line).not.toContain('/app/k');
      expect(keyReads).toHaveBeenCalledTimes(1);
    });

    it('skips a key IAM reports gone, and the cleanup reads IAM no more', async () => {
      keyGone = true;
      const held = entry();
      const host = { supersededResources: [held] };
      await settleHeldCredentialCopies(engine(), 'S', host);
      expect(warn).not.toHaveBeenCalled();
      expect(await carriedNotHeldByConsumers(engine(), 'S', [held], {}, host)).toEqual([]);
      expect(host.supersededResources ?? []).toEqual([]);
      expect(keyReads).toHaveBeenCalledTimes(2);
    });

    it('warns for a key whose read fails, and keeps it', async () => {
      keyReads.mockRejectedValue(new Error('throttled'));
      const host = { supersededResources: [entry()] };
      await settleHeldCredentialCopies(engine(), 'S', host);
      expect(warn).toHaveBeenCalledTimes(1);
      await carriedNotHeldByConsumers(engine(), 'S', [...host.supersededResources], {}, host);
      expect(host.supersededResources).toHaveLength(1);
    });

    it('a cleanup with no start read keeps every held key', async () => {
      keyGone = true;
      const host = { supersededResources: [entry()] };
      expect(await carriedNotHeldByConsumers(engine(), 'S', [...host.supersededResources], {}, host)).toEqual([]);
      expect(host.supersededResources).toHaveLength(1);
      expect(keyReads).not.toHaveBeenCalled();
    });

    it('names the kept IAM user', async () => {
      const held = entry();
      held.heldForCredentialReaders!.user = { logicalId: 'User2', userName: 'u' };
      await settleHeldCredentialCopies(engine(), 'S', { supersededResources: [held] });
      expect(String(warn.mock.calls[0]?.[0])).toContain('then deletes User2');
    });

    it.each([
      ['a null holder', [null]],
      ['holders not a list', 'x'],
    ])('%s is named as unknown, never throwing', async (_l, holders) => {
      await settleHeldCredentialCopies(engine(), 'S', { supersededResources: [entry(holders as never)] });
      expect(String(warn.mock.calls[0]?.[0])).toContain('a reader cdkd could not name');
    });

    it('neither reads nor warns for a held key that is still a current one (#9008)', async () => {
      const held = entry();
      await settleHeldCredentialCopies(engine(), 'S', { supersededResources: [held], resources: { Key: held.state } });
      expect(keyReads).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });

    it('warns nothing without a held entry', async () => {
      await settleHeldCredentialCopies(engine(), 'S', { supersededResources: [plain] });
      await settleHeldCredentialCopies(engine(), 'S', {});
      expect(warn).not.toHaveBeenCalled();
      expect(keyReads).not.toHaveBeenCalled();
    });
  });

  it('a held entry stamps schema v19; none leaves the version as it was', () => {
    expect(stateSchemaVersionFor({ resources: {}, supersededResources: [entry()] })).toBe(19);
    expect(STATE_SCHEMA_VERSION_CURRENT).toBe(19);
    expect(stateSchemaVersionFor({ resources: {}, supersededResources: [plain] })).toBe(16);
    expect(classifyStateRecordAccess(19, undefined)).toEqual({ kind: 'writable' });
  });

  it('the version reads each superseded entry once, in the record pass', () => {
    let reads = 0;
    const counted = (row: SupersededResourceRecord): SupersededResourceRecord => {
      const { heldForCredentialReaders: _h, ...rest } = row;
      return Object.defineProperty(rest, 'heldForCredentialReaders', {
        enumerable: true,
        get: () => {
          reads++;
          return undefined;
        },
      }) as SupersededResourceRecord;
    };
    stateSchemaVersionFor({ resources: {}, supersededResources: [counted(plain), counted(plain), counted(plain)] });
    expect(reads).toBe(3);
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
    expect(stateSchemaVersionFor({ resources: { R: attested }, supersededResources: [entry()] })).toBe(19);
  });
});
