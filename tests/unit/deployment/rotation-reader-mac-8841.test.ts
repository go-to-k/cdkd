import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { carriedNotHeldByConsumers } from '../../../src/deployment/deploy-engine/consumer-held-superseded.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { stateSchemaVersionFor } from '../../../src/types/state.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { setCredentialRereadDelayMs } from '../../../src/deployment/rollback-executor/landed-credential-readers.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8841: a rotation's rollback whose reader update FAILED but
 * still landed in AWS. The deploy takes a KMS keyed MAC of the new key's
 * secret; the rollback MACs the failed reader's live value and keeps the new
 * key when it is the new secret, or when nothing proves it is not.
 */

const logs = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const rec = (...a: unknown[]): void => {
    logs.lines.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' '));
  };
  const l = { debug: rec, info: rec, warn: rec, error: rec, setLevel: vi.fn() };
  return { getLogger: () => ({ ...l, child: () => l }) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    credentialConfig: { profile: 'rotation-reader-mac-8841' },
  }),
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
const readScans = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../../src/deployment/credential-reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/credential-reads.js')>();
  return {
    ...actual,
    credentialReadsOf: (...args: Parameters<typeof actual.credentialReadsOf>) => {
      readScans.count++;
      return actual.credentialReadsOf(...args);
    },
  };
});

/** HMAC-SHA256 under a local key, standing in for kms:GenerateMac. */
const kms = vi.hoisted(() => ({
  calls: [] as Array<{ KeyId: string; Message: Uint8Array }>,
  keyArn: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
  secret: 'local-hmac-key-8841',
  fail: false,
  failFrom: undefined as number | undefined,
  /** From this many calls on, MACs come back under another key. */
  otherKeyFrom: undefined as number | undefined,
  /** A GenerateMac that answers only after this many ms: the journal must wait for it. */
  delayMs: 0,
}));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  const { createHmac: hmac } = await import('node:crypto');
  class FakeKMSClient {
    async send(command: { input: { KeyId: string; Message: Uint8Array } }): Promise<unknown> {
      kms.calls.push(command.input);
      if (kms.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, kms.delayMs));
      if (kms.fail || (kms.failFrom !== undefined && kms.calls.length > kms.failFrom)) {
        throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      }
      return {
        KeyId:
          kms.otherKeyFrom !== undefined && kms.calls.length > kms.otherKeyFrom
            ? kms.keyArn.replace('11111111', '99999999')
            : kms.keyArn,
        Mac: new Uint8Array(hmac('sha256', kms.secret).update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});
const sm = vi.hoisted(() => ({
  calls: [] as Array<Record<string, unknown>>,
  value: undefined as string | undefined,
  signals: [] as Array<AbortSignal | undefined>,
}));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    async send(
      command: { input: Record<string, unknown> },
      options?: { abortSignal?: AbortSignal }
    ): Promise<unknown> {
      sm.calls.push(command.input);
      sm.signals.push(options?.abortSignal);
      if (sm.value === undefined) {
        throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      }
      return { SecretString: sm.value };
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});

const NEW = 'rotatedSecretValueEXAMPLEonlyForTests0001';
const OLD = 'previousSecretValueEXAMPLEonlyForTests002';
const STACK = 'rotation-stack';
const KEY_PROPS = { UserName: 'u' };
const ROTATED = { ...KEY_PROPS, Serial: 2 };
const GETATT = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };

interface ReaderSpec {
  type: string;
  physicalId: string;
  leaf: string;
  desired: Record<string, unknown>;
  prior: Record<string, unknown>;
  provisionedBy?: 'cc-api';
}
const READERS: Record<string, ReaderSpec> = {
  Param: {
    type: 'AWS::SSM::Parameter',
    physicalId: '/app/k',
    leaf: 'Value',
    desired: { Name: '/app/k', Type: 'String', Value: GETATT },
    prior: { Name: '/app/k', Type: 'String', Value: SECRET_MASK },
  },
  CcParam: {
    type: 'AWS::SSM::Parameter',
    physicalId: '/app/cc',
    leaf: 'Value',
    desired: { Name: '/app/cc', Type: 'String', Value: GETATT },
    prior: { Name: '/app/cc', Type: 'String', Value: SECRET_MASK },
    provisionedBy: 'cc-api',
  },
  Secret: {
    type: 'AWS::SecretsManager::Secret',
    physicalId: 'arn:secret',
    leaf: 'SecretString',
    desired: { Name: 'k', SecretString: GETATT },
    prior: { Name: 'k', SecretString: SECRET_MASK },
  },
  Cond: {
    type: 'AWS::SSM::Parameter',
    physicalId: '/app/c',
    leaf: 'Value',
    desired: { Name: '/app/c', Type: 'String', Value: { 'Fn::If': ['Never', GETATT, 'plain'] } },
    prior: { Name: '/app/c', Type: 'String', Value: 'plain-old' },
  },
  /** A reader whose update succeeds: a completed reader of the rotated key. */
  Ok: {
    type: 'AWS::SSM::Parameter',
    physicalId: '/app/ok',
    leaf: 'Value',
    desired: { Name: '/app/ok', Type: 'String', Value: GETATT },
    prior: { Name: '/app/ok', Type: 'String', Value: SECRET_MASK },
  },
  /** A resource reading no key, whose update succeeds. */
  Plain: {
    type: 'AWS::SSM::Parameter',
    physicalId: '/app/plain',
    leaf: 'Value',
    desired: { Name: '/app/plain', Type: 'String', Value: 'new' },
    prior: { Name: '/app/plain', Type: 'String', Value: 'old' },
  },
  Joined: {
    type: 'AWS::SecretsManager::Secret',
    physicalId: 'arn:joined',
    leaf: 'SecretString',
    desired: { Name: 'j', SecretString: { 'Fn::Join': ['', ['{"k":"', GETATT, '"}']] } },
    prior: { Name: 'j', SecretString: SECRET_MASK },
  },
};

describe('rollback of a rotation whose reader update failed but landed (#8841)', () => {
  let provider: Record<string, ReturnType<typeof vi.fn>>;
  let ccProvider: Record<string, ReturnType<typeof vi.fn>>;
  let saves: StackState[];
  let segments: RollbackJournalSegment[];
  let backend: Record<string, ReturnType<typeof vi.fn>>;
  /** What AWS holds at each reader's leaf after the failed update. */
  let live: Record<string, string | undefined>;
  let liveType: string;
  let engineRef: DeployEngine | undefined;

  beforeEach(() => {
    setCredentialRereadDelayMs(0);
    logs.lines.length = 0;
    saves = [];
    segments = [];
    kms.calls.length = 0;
    kms.fail = false;
    kms.failFrom = undefined;
    kms.otherKeyFrom = undefined;
    kms.delayMs = 0;
    sm.calls.length = 0;
    sm.signals.length = 0;
    sm.value = NEW;
    live = { '/app/k': NEW, '/app/cc': NEW };
    liveType = 'String';
    const read = (physicalId: string): Promise<Record<string, unknown>> =>
      Promise.resolve(
        physicalId.startsWith('/app/')
          ? { Name: physicalId, Type: liveType, Value: live[physicalId] }
          : physicalId.startsWith('AKIA')
            ? { UserName: 'u', Status: 'Active' }
            : { Name: 'k' }
      );
    const make = (): Record<string, ReturnType<typeof vi.fn>> => ({
      create: vi.fn().mockImplementation((logicalId: string) =>
        logicalId === 'Key'
          ? Promise.resolve({
              physicalId: 'AKIANEWEXAMPLE',
              attributes: { SecretAccessKey: NEW, Id: 'AKIANEWEXAMPLE' },
              noEchoAttributeNames: ['SecretAccessKey'],
            })
          : Promise.reject(new Error('Other failed'))
      ),
      // Every reader update applies, then reports failure (a timeout after AWS applied it).
      update: vi.fn().mockImplementation((logicalId: string) =>
        logicalId === 'Key'
          ? // An in-place update keeps its id; the plaintext stands in for a pre-#8832 record's.
            Promise.resolve({ physicalId: 'AKIAOLDEXAMPLE', wasReplaced: false, attributes: { SecretAccessKey: NEW } })
          : logicalId === 'Ok' || logicalId === 'Plain'
            ? Promise.resolve({ physicalId: `/app/${logicalId.toLowerCase()}`, wasReplaced: false, attributes: {} })
            : Promise.reject(new Error('RequestTimeout after apply'))
      ),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockImplementation(read),
    });
    provider = make();
    ccProvider = make();
    backend = {
      getState: vi.fn(),
      saveState: vi.fn().mockImplementation((_s: string, _r: string, state: StackState) => {
        saves.push(structuredClone(state));
        return Promise.resolve('etag-new');
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi
        .fn()
        .mockImplementation((_s: string, _r: string, segment: RollbackJournalSegment) => {
          segments.push(structuredClone(segment));
          return Promise.resolve();
        }),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    };
  });

  const routed = (provisionedBy: unknown): Record<string, ReturnType<typeof vi.fn>> =>
    provisionedBy === 'cc-api' ? ccProvider : provider;

  function priorOf(readers: readonly string[]): Record<string, ResourceState> {
    return {
      Key: {
        physicalId: 'AKIAOLDEXAMPLE',
        resourceType: 'AWS::IAM::AccessKey',
        properties: KEY_PROPS,
        attributes: { SecretAccessKey: SECRET_MASK, Id: 'AKIAOLDEXAMPLE' },
        noEchoAttributeNames: ['SecretAccessKey'],
      } as ResourceState,
      ...Object.fromEntries(
        readers.map((id) => [
          id,
          {
            physicalId: READERS[id]!.physicalId,
            resourceType: READERS[id]!.type,
            properties: READERS[id]!.prior,
            dependencies: ['Key'],
            noEchoLeaves: [[READERS[id]!.leaf]],
            ...(READERS[id]!.provisionedBy && { provisionedBy: READERS[id]!.provisionedBy }),
          } as ResourceState,
        ])
      ),
    };
  }

  function deploy(
    readers: readonly string[],
    opts: { noRollback?: boolean; rotate?: boolean; keyChange?: 'CREATE' } = {}
  ): Promise<Error | undefined> {
    const rotate = opts.rotate !== false;
    const prior = priorOf(readers);
    if (opts.keyChange === 'CREATE') delete prior['Key'];
    backend['getState']!.mockResolvedValue({
      state: {
        version: 18,
        stackName: STACK,
        region: 'us-east-1',
        resources: structuredClone(prior),
        outputs: {},
        lastModified: Date.now(),
      },
      etag: 'etag-old',
    });
    const keyChange: ResourceChange =
      opts.keyChange === 'CREATE'
        ? {
            logicalId: 'Key',
            changeType: 'CREATE',
            resourceType: 'AWS::IAM::AccessKey',
            desiredProperties: ROTATED,
          }
        : {
            logicalId: 'Key',
            changeType: 'UPDATE',
            resourceType: 'AWS::IAM::AccessKey',
            desiredProperties: rotate ? ROTATED : { ...KEY_PROPS, Status: 'Inactive' },
            currentProperties: KEY_PROPS,
            propertyChanges: [
              rotate
                ? { path: 'Serial', oldValue: undefined, newValue: 2, requiresReplacement: true }
                : {
                    path: 'Status',
                    oldValue: undefined,
                    newValue: 'Inactive',
                    requiresReplacement: false,
                  },
            ],
          };
    const plan = new Map<string, ResourceChange>([
      ['Key', keyChange],
      ...readers.map((id): [string, ResourceChange] => [
        id,
        {
          logicalId: id,
          changeType: 'UPDATE',
          resourceType: READERS[id]!.type,
          desiredProperties: READERS[id]!.desired,
          currentProperties: READERS[id]!.prior,
          propertyChanges: [
            {
              path: READERS[id]!.leaf,
              oldValue: SECRET_MASK,
              newValue: READERS[id]!.desired[READERS[id]!.leaf],
              requiresReplacement: false,
            },
          ],
        },
      ]),
    ]);
    const engine = (engineRef = new DeployEngine(
      backend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Key'], [...readers]]),
        getDirectDependencies: vi
          .fn()
          .mockImplementation((_d: unknown, id: string) => (readers.includes(id) ? ['Key'] : [])),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(plan),
        hasChanges: vi.fn().mockReturnValue(true),
        filterByType: vi
          .fn()
          .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
            Array.from(changes.values()).filter((c) => c.changeType === type)
          ),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi
          .fn()
          .mockImplementation((args: { provisionedBy?: unknown }) => ({
            provider: routed(args?.provisionedBy),
            provisionedBy: args?.provisionedBy === 'cc-api' ? 'cc-api' : 'sdk',
          })),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      {
        dryRun: false,
        ...(opts.noRollback === true && { noRollback: true }),
        unsettledRevertWait: { timeoutMs: 20, pollMs: 5 },
      },
      'us-east-1'
    ));
    const template = {
      Conditions: { Never: { 'Fn::Equals': ['a', 'b'] } },
      Resources: {
        Key: { Type: 'AWS::IAM::AccessKey', Properties: rotate ? ROTATED : KEY_PROPS },
        ...Object.fromEntries(
          readers.map((id) => [id, { Type: READERS[id]!.type, Properties: READERS[id]!.desired }])
        ),
      },
    };
    return engine.deploy(STACK, template as never).then(
      () => undefined,
      (e: Error) => e
    );
  }

  const deletedNewKey = (): boolean =>
    [...provider.delete.mock.calls, ...ccProvider.delete.mock.calls].some(
      (c) => c[0] === 'Key' && c[1] === 'AKIANEWEXAMPLE'
    );
  /** The GenerateMac calls taken at the rollback (one per message). */
  const macCalls = (): number => kms.calls.length;

  function replayCtx(extra: Partial<RollbackExecutorContext> = {}): RollbackExecutorContext {
    const push = (m: unknown): void => {
      logs.lines.push(String(m));
    };
    const logger = {
      debug: push,
      info: push,
      warn: push,
      error: push,
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    return {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: (args: { provisionedBy?: unknown }) => ({
          provider: routed(args?.provisionedBy),
          provisionedBy: args?.provisionedBy === 'cc-api' ? 'cc-api' : 'sdk',
        }),
        getProvider: () => provider,
      } as unknown as RollbackExecutorContext['providerRegistry'],
      ...extra,
    };
  }

  /** `cdkd rollback` after `--no-rollback`: the journal's segment, replayed. */
  async function journaled(readers: readonly string[]): Promise<{
    ops: CompletedOperation[];
    failed: FailedOperation[];
    state: Record<string, ResourceState>;
  }> {
    const err = await deploy(readers, { noRollback: true });
    expect(err).toBeDefined();
    expect(deletedNewKey()).toBe(false);
    const ops = segments.flatMap((s) => s.operations) as CompletedOperation[];
    const failed = segments.flatMap((s) => s.failedOperations ?? []) as FailedOperation[];
    expect(ops.map((o) => o.logicalId)).toEqual(['Key']);
    expect(failed.map((o) => o.logicalId).sort()).toEqual([...readers].sort());
    logs.lines.length = 0;
    return { ops, failed, state: structuredClone(saves.at(-1)!.resources) };
  }

  function expectKeptFor(reader: string, why: RegExp): void {
    expect(deletedNewKey()).toBe(false);
    const line = logs.lines.find((l) => l.includes('keeping its new resource') && l.includes(reader));
    expect(line, logs.lines.join('\n')).toBeDefined();
    expect(line).toMatch(why);
    for (const l of logs.lines) {
      expect(l).not.toContain(NEW);
      expect(l).not.toContain(OLD);
    }
  }

  const LANDED = /already holds its new credential/;
  const UNCONFIRMED = /could not rule it out/;

  describe('the journal records only positions and the MAC', () => {
    it('a MAC answered late is still in the journal written at the failure', async () => {
      kms.delayMs = 30;
      const { ops } = await journaled(['Param']);
      expect(ops[0]!.newCredentialMacs?.['SecretAccessKey']).toMatch(/^kms-hmac-sha256:arn:aws:kms:/);
    });

    it('a completed reader of the rotated key journals its template position', async () => {
      expect(await deploy(['Param', 'Ok'], { noRollback: true })).toBeDefined();
      const ops = segments.flatMap((seg) => seg.operations) as CompletedOperation[];
      expect(ops.find((op) => op.logicalId === 'Ok')?.credentialReads).toEqual([
        { producer: 'Key', attribute: 'SecretAccessKey', path: ['Value'], property: 'Value' },
      ]);
      expect(ops.find((op) => op.logicalId === 'Key')?.credentialReads).toBeUndefined();
    });

    it('the key op carries a MAC and the failed reader its bare position; no plaintext', async () => {
      const { ops, failed } = await journaled(['Secret', 'Joined']);
      const mac = ops[0]!.newCredentialMacs?.['SecretAccessKey'];
      expect(mac).toMatch(/^kms-hmac-sha256:arn:aws:kms:/);
      const byId = Object.fromEntries(failed.map((f) => [f.logicalId, f.credentialReads]));
      expect(byId['Secret']).toEqual([
        { producer: 'Key', attribute: 'SecretAccessKey', path: ['SecretString'], property: 'SecretString' },
      ]);
      expect(byId['Joined']).toEqual([
        { producer: 'Key', attribute: 'SecretAccessKey', property: 'SecretString' },
      ]);
      for (const segment of segments) expect(JSON.stringify(segment)).not.toContain(NEW);
      for (const state of saves) expect(JSON.stringify(state)).not.toContain(NEW);
      // The MAC binds the new key's id under its own domain.
      const message = Buffer.from(kms.calls[0]!.Message).toString('utf8');
      expect(
        message.startsWith('cdkd-credential-mac/v1\0["rotation-stack","us-east-1","Key","AKIANEWEXAMPLE"]\0')
      ).toBe(true);
      expect(ops[0]!.newCredentialMacBinding).toEqual({ stackName: STACK, region: 'us-east-1', logicalId: 'Key' });
    });
  });

  describe('automatic rollback', () => {
    it('landed: the readable reader holds the new secret, so the new key is kept and the reader named', async () => {
      const err = await deploy(['Param']);
      expect(err).toBeDefined();
      expectKeptFor('Param', LANDED);
      const final = saves.at(-1)! as StackState & {
        supersededResources?: Array<{ state: ResourceState }>;
      };
      expect(final.supersededResources?.map((s) => s.state.physicalId)).toContain(
        'AKIANEWEXAMPLE'
      );
      for (const state of saves) expect(JSON.stringify(state)).not.toContain(NEW);
    });

    it('landed: the kept copy is held for its readers (MAC, binding, position), which stamps v19', async () => {
      await deploy(['Param']);
      const final = saves.at(-1)!;
      const entry = final.supersededResources?.find((s) => s.state.physicalId === 'AKIANEWEXAMPLE');
      expect(entry?.heldForCredentialReaders).toEqual({
        macs: { SecretAccessKey: expect.stringMatching(/^kms-hmac-sha256:arn:aws:kms:/) },
        binding: { stackName: STACK, region: 'us-east-1', logicalId: 'Key' },
        holders: [
          {
            logicalId: 'Param',
            resourceType: 'AWS::SSM::Parameter',
            physicalId: '/app/k',
            attribute: 'SecretAccessKey',
            path: ['Value'],
            properties: ['Value'],
          },
        ],
      });
      expect(stateSchemaVersionFor(final)).toBe(19);
    });

    it('without --revert-failed: the re-adopt keep is held for the landed reader', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      const host: Pick<StackState, 'supersededResources'> = {};
      await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        ...segmentCleanupOptions(false, host),
      });
      expect(host.supersededResources?.[0]?.heldForCredentialReaders?.holders.map((h) => h.logicalId)).toEqual(['Param']);
      const kept = logs.lines.find((l) => l.includes('keeping its new resource'));
      expect(kept).toContain('aws iam delete-access-key --user-name u --access-key-id AKIANEWEXAMPLE');
      expect(kept).not.toContain('deletes it once nothing uses it');
    });

    it('rejected: no copy is held', async () => {
      live['/app/k'] = OLD;
      await deploy(['Param']);
      expect(
        saves.flatMap((state) => state.supersededResources ?? []).some((e) => e.heldForCredentialReaders !== undefined)
      ).toBe(false);
    });

    it('rejected: the reader still holds the old secret, so the rotation reverses', async () => {
      live['/app/k'] = OLD;
      const err = await deploy(['Param']);
      expect(err).toBeDefined();
      expect(deletedNewKey()).toBe(true);
      expect(saves.at(-1)!.resources['Key']!.physicalId).toBe('AKIAOLDEXAMPLE');
    });

    it('landed through Cloud Control: the routed provider is read', async () => {
      const err = await deploy(['CcParam']);
      expect(err).toBeDefined();
      expect(ccProvider.readCurrentState.mock.calls.some((c) => c[0] === '/app/cc')).toBe(true);
      expectKeptFor('CcParam', LANDED);
    });

    it('landed Secret: GetSecretValue (AWSCURRENT) is read, only for the failed reader', async () => {
      const err = await deploy(['Secret']);
      expect(err).toBeDefined();
      expect(sm.calls).toEqual([{ SecretId: 'arn:secret', VersionStage: 'AWSCURRENT' }]);
      expectKeptFor('Secret', LANDED);
    });

    it('rejected Secret: the old secret reverses the rotation', async () => {
      sm.value = OLD;
      const err = await deploy(['Secret']);
      expect(err).toBeDefined();
      expect(deletedNewKey()).toBe(true);
    });

    it('the automatic rollback persists the MAC and the reader position before it runs', async () => {
      sm.value = OLD;
      kms.delayMs = 30;
      expect(await deploy(['Secret'])).toBeDefined();
      expect(deletedNewKey()).toBe(true);
      const persisted = JSON.parse(JSON.stringify(segments)) as RollbackJournalSegment[];
      const withMac = persisted.filter(
        (seg) =>
          (seg.failedOperations ?? []).some(
            (f) => f.logicalId === 'Secret' && (f as FailedOperation).credentialReads?.some((r) => r.producer === 'Key')
          ) &&
          seg.operations.some(
            (op) =>
              op.logicalId === 'Key' &&
              op.previousState?.physicalId === 'AKIAOLDEXAMPLE' &&
              /^kms-hmac-sha256:arn:aws:kms:/.test((op as CompletedOperation).newCredentialMacs?.['SecretAccessKey'] ?? '')
          )
      );
      expect(withMac.length, JSON.stringify(persisted.map((s) => s.reason))).toBeGreaterThan(0);
    });

    it.each([
      ['the mask', SECRET_MASK],
      ['an empty value', ''],
    ])('unreadable: a live value that is %s keeps the new key', async (_label, value) => {
      sm.value = value;
      const err = await deploy(['Secret']);
      expect(err).toBeDefined();
      expectKeptFor('Secret', UNCONFIRMED);
    });

    it('a MAC answered late is still waited for: landed keeps the new key', async () => {
      kms.delayMs = 30;
      const err = await deploy(['Param']);
      expect(err).toBeDefined();
      expectKeptFor('Param', LANDED);
    });

    it('composite: a Secret embedding the key is kept without any read', async () => {
      const err = await deploy(['Joined']);
      expect(err).toBeDefined();
      expect(sm.calls).toEqual([]);
      expectKeptFor('Joined', UNCONFIRMED);
    });

    it('unreadable: a failed read keeps the new key', async () => {
      sm.value = undefined;
      const err = await deploy(['Secret']);
      expect(err).toBeDefined();
      expectKeptFor('Secret', UNCONFIRMED);
    });

    it('unreadable: a provider read that throws keeps the new key', async () => {
      provider.readCurrentState.mockImplementation((id: string) =>
        id === '/app/k' ? Promise.reject(new Error('AccessDenied')) : Promise.resolve({})
      );
      const err = await deploy(['Param']);
      expect(err).toBeDefined();
      expectKeptFor('Param', UNCONFIRMED);
    });

    it('missing MAC: a GenerateMac failure at create keeps the new key, and the deploy is not failed by it', async () => {
      kms.fail = true;
      live['/app/k'] = OLD;
      const err = await deploy(['Param']);
      expect(err?.message).not.toMatch(/kms|mac/i);
      expectKeptFor('Param', UNCONFIRMED);
    });

    it('KMS error at the rollback keeps the new key', async () => {
      kms.failFrom = 1;
      live['/app/k'] = OLD;
      const err = await deploy(['Param']);
      expect(err).toBeDefined();
      expectKeptFor('Param', UNCONFIRMED);
    });

    it('a MAC under another KMS key keeps the new key', async () => {
      kms.otherKeyFrom = 1;
      live['/app/k'] = OLD;
      const err = await deploy(['Param']);
      expect(err).toBeDefined();
      expectKeptFor('Param', UNCONFIRMED);
    });
  });

  describe('cdkd rollback from the journal', () => {
    it('without --revert-failed: landed keeps the new key and records it superseded', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      const host: Pick<StackState, 'supersededResources'> = {};
      const result = await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        ...segmentCleanupOptions(false, host),
      });
      expect(result.failures).toBe(0);
      expectKeptFor('Param', LANDED);
      expect(host.supersededResources?.map((s) => s.state.physicalId)).toEqual(['AKIANEWEXAMPLE']);
    });

    /** The old key's delete was not confirmed and AWS reports it gone: the old key is re-created. */
    async function oldKeyGone(ops: CompletedOperation[]): Promise<void> {
      (ops[0] as { oldResourceMaySurvive?: string }).oldResourceMaySurvive = 'unconfirmed';
      const { RESOURCE_NOT_FOUND } = await import('../../../src/types/resource/read-state.js');
      const read = provider.readCurrentState.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.readCurrentState.mockImplementation((id: string, ...rest: unknown[]) =>
        id === 'AKIAOLDEXAMPLE' ? Promise.resolve(RESOURCE_NOT_FOUND) : read(id, ...rest)
      );
      provider.create.mockImplementation(() =>
        Promise.resolve({
          physicalId: 'AKIAREMADEEXAMPLE',
          attributes: { Id: 'AKIAREMADEEXAMPLE' },
          noEchoAttributeNames: ['SecretAccessKey'],
        })
      );
    }

    /** A host whose every assignment of `supersededResources` is snapshotted. */
    function snapshottingHost(): {
      host: Pick<StackState, 'supersededResources'>;
      firstRecorded: Array<StackState['supersededResources']>;
    } {
      const firstRecorded: Array<StackState['supersededResources']> = [];
      let list: StackState['supersededResources'];
      const host = {} as Pick<StackState, 'supersededResources'>;
      Object.defineProperty(host, 'supersededResources', {
        get: () => list,
        set: (v: StackState['supersededResources']) => {
          list = v;
          firstRecorded.push(structuredClone(v));
        },
        enumerable: true,
        configurable: true,
      });
      return { host, firstRecorded };
    }

    /**
     * A completed CREATE of a reader of the new key whose record a later attempt replaced: its
     * replay settles as a skip-mismatch, after the key's step, so it holds the new copy too.
     */
    function laterReader(
      ops: CompletedOperation[],
      state: Record<string, ResourceState>
    ): void {
      ops.unshift({
        logicalId: 'Later',
        changeType: 'UPDATE',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        physicalId: '/app/later-failed-deploy',
        wasReplaced: true,
        previousState: {
          physicalId: '/app/later-before',
          resourceType: 'AWS::SSM::Parameter',
          provisionedBy: 'sdk',
          properties: { Name: '/app/later-before', Type: 'String', Value: SECRET_MASK },
          dependencies: ['Key'],
        },
      } as CompletedOperation);
      state['Later'] = {
        physicalId: '/app/later-replaced',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        properties: { Name: '/app/later-replaced', Type: 'String', Value: SECRET_MASK },
        dependencies: ['Key'],
      } as ResourceState;
    }

    it('a reader settled after the re-create joins the hold of the deferred new key', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      await oldKeyGone(ops);
      laterReader(ops, state);
      const { host, firstRecorded } = snapshottingHost();
      const persisted: Array<StackState['supersededResources']> = [];
      const result = await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        ...segmentCleanupOptions(true, host),
        afterOp: () => {
          persisted.push(structuredClone(host.supersededResources));
        },
      });
      expect(result.failures).toBe(0);
      expect(deletedNewKey()).toBe(false);
      const holdersIn = (entries: StackState['supersededResources']): string[] | undefined =>
        entries
          ?.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE')
          ?.heldForCredentialReaders?.holders.map((h) => h.logicalId);
      // Later is held by the resource its op wrote and by the one its record names now.
      const all = ['Later', 'Later', 'Param'];
      // The first save already holds Later, whose revert had not run: a force quit there keeps it.
      expect(holdersIn(firstRecorded[0])).toEqual(all);
      expect(holdersIn(host.supersededResources)).toEqual(all);
      // What a kill after the keep leaves in S3: the last save carries every holder.
      expect(holdersIn(persisted.at(-1))).toEqual(all);
      const kept = logs.lines.find((l) => l.includes('was not deleted: Later, Param'));
      expect(kept).toContain('IAM allows two access keys per user');
      expect(kept).toContain('aws iam delete-access-key --user-name u --access-key-id AKIANEWEXAMPLE');
      expect(kept).not.toContain('retries the delete');
    });

    it('a deploy with no rotation reads no completed op for credential reads', async () => {
      readScans.count = 0;
      await deploy(['Plain'], { noRollback: true, rotate: false });
      const ops = segments.flatMap((seg) => seg.operations) as CompletedOperation[];
      expect(provider.update.mock.calls.some((c) => c[0] === 'Plain')).toBe(true);
      expect(ops.every((op) => op.credentialReads === undefined)).toBe(true);
      expect(readScans.count).toBe(0);
    });

    it("a completed reader's journaled position stays with that op's resource, not a later record", async () => {
      const { ops, failed, state } = await journaled(['Param']);
      await oldKeyGone(ops);
      laterReader(ops, state);
      ops[0]!.credentialReads = [
        { producer: 'Key', attribute: 'SecretAccessKey', path: ['Value'], property: 'Value' },
      ];
      const { host } = snapshottingHost();
      await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        ...segmentCleanupOptions(true, host),
      });
      const entry = host.supersededResources?.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE');
      const later = entry?.heldForCredentialReaders?.holders.filter((h) => h.logicalId === 'Later');
      // The op wrote /app/later-failed-deploy; the record now names another parameter.
      expect(later?.map((h) => [h.physicalId, h.path])).toEqual([
        ['/app/later-failed-deploy', undefined],
        ['/app/later-replaced', undefined],
      ]);
    });

    it('a completed reader whose only link to the key is its journaled read still holds it', async () => {
      // Param's failed update did not land: only Later can hold the new key.
      live['/app/k'] = OLD;
      const { ops, failed, state } = await journaled(['Param']);
      await oldKeyGone(ops);
      laterReader(ops, state);
      ops[0]!.credentialReads = [
        { producer: 'Key', attribute: 'SecretAccessKey', path: ['Value'], property: 'Value' },
      ];
      // Neither the record before the deploy nor the one a later attempt left names the key.
      ops[0]!.previousState!.dependencies = [];
      state['Later']!.dependencies = [];
      const { host, firstRecorded } = snapshottingHost();
      const result = await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        ...segmentCleanupOptions(true, host),
      });
      expect(result.failures).toBe(0);
      expect(deletedNewKey()).toBe(false);
      // The first save, before Later's step ran, already holds the copy for it.
      const first = firstRecorded[0]?.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE');
      expect(first?.heldForCredentialReaders?.holders.map((h) => h.logicalId)).toContain('Later');
      const entry = host.supersededResources?.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE');
      expect(entry?.heldForCredentialReaders?.holders.map((h) => h.physicalId)).toContain(
        '/app/later-failed-deploy'
      );
    });

    it('an older journal: the record naming another resource going away keeps the copy for the op\'s own', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      await oldKeyGone(ops);
      laterReader(ops, state);
      const { host } = snapshottingHost();
      await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        ...segmentCleanupOptions(true, host),
      });
      const entry = host.supersededResources!.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE')!;
      expect(
        entry.heldForCredentialReaders!.holders.filter((h) => h.logicalId === 'Later').map((h) => h.physicalId)
      ).toEqual(['/app/later-failed-deploy', '/app/later-replaced']);
      const { RESOURCE_NOT_FOUND } = await import('../../../src/types/resource/read-state.js');
      // Every holder is gone but the parameter the op itself wrote.
      const gone = new Set(['/app/k', '/app/later-replaced']);
      const read = provider.readCurrentState.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.readCurrentState.mockImplementation((id: string, ...rest: unknown[]) =>
        gone.has(id) ? Promise.resolve(RESOURCE_NOT_FOUND) : read(id, ...rest)
      );
      const toDelete = await carriedNotHeldByConsumers(engineRef!, STACK, [entry], state, host);
      expect(toDelete).toEqual([]);
    });

    it('a force quit right after the first save: the next deploy still keeps the copy for Later', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      await oldKeyGone(ops);
      laterReader(ops, state);
      const { host, firstRecorded } = snapshottingHost();
      await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        ...segmentCleanupOptions(true, host),
      });
      // Only the first save reached S3; Param then moved off the key, which releases nothing.
      const restored = { supersededResources: structuredClone(firstRecorded[0]) };
      const entry = restored.supersededResources!.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE')!;
      live['/app/k'] = OLD;
      provider['delete']!.mockClear();
      const toDelete = await carriedNotHeldByConsumers(engineRef!, STACK, [entry], state, restored);
      expect(toDelete).toEqual([]);
      expect(deletedNewKey()).toBe(false);
      const left = restored.supersededResources!.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE');
      expect(left?.heldForCredentialReaders?.holders.map((h) => h.logicalId)).toEqual([
        'Later',
        'Later',
        'Param',
      ]);
    });

    /** A completed in-place update of a reader of the new key whose revert AWS refuses. */
    function failingReader(
      ops: CompletedOperation[],
      state: Record<string, ResourceState>
    ): void {
      const record = {
        physicalId: '/app/later',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        properties: { Name: '/app/later', Type: 'String', Value: SECRET_MASK },
        dependencies: ['Key'],
      } as ResourceState;
      ops.unshift({
        logicalId: 'Later',
        changeType: 'UPDATE',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        physicalId: '/app/later',
        previousState: { ...record, properties: { ...record.properties, Description: 'before' } },
      } as CompletedOperation);
      state['Later'] = record;
      const update = provider.update.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.update.mockImplementation((logicalId: string, ...rest: unknown[]) =>
        logicalId === 'Later' ? Promise.reject(new Error('AccessDenied')) : update(logicalId, ...rest)
      );
    }

    it.each([
      ['its revert fails', false],
      ['the rollback is interrupted', true],
    ])('a reader blocking the deferred delete (%s) joins its hold', async (_label, interrupt) => {
      const { ops, failed, state } = await journaled(['Param']);
      await oldKeyGone(ops);
      failingReader(ops, state);
      const host: Pick<StackState, 'supersededResources'> = {};
      let steps = 0;
      await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        ...segmentCleanupOptions(true, host),
        ...(interrupt && { isInterrupted: () => ++steps > 2 }),
      });
      expect(deletedNewKey()).toBe(false);
      const kept = host.supersededResources?.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE');
      expect(kept?.heldForCredentialReaders?.holders.map((h) => h.logicalId)).toContain('Later');
    });

    it('a reader held provisionally at the first save is dropped once its revert succeeds', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      await oldKeyGone(ops);
      const record = {
        physicalId: '/app/later',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        properties: { Name: '/app/later', Type: 'String', Value: SECRET_MASK },
        dependencies: ['Key'],
      } as ResourceState;
      ops.unshift({
        logicalId: 'Later',
        changeType: 'UPDATE',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        physicalId: '/app/later',
        // Before the deploy it read no key, so its revert restores a plain value.
        previousState: { ...record, properties: { Name: '/app/later', Type: 'String', Value: 'plain-old' } },
      } as CompletedOperation);
      state['Later'] = record;
      const update = provider.update.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.update.mockImplementation((logicalId: string, ...rest: unknown[]) =>
        logicalId === 'Later'
          ? Promise.resolve({ physicalId: '/app/later', wasReplaced: false, attributes: {} })
          : update(logicalId, ...rest)
      );
      const { host, firstRecorded } = snapshottingHost();
      const persisted: Array<StackState['supersededResources']> = [];
      await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        ...segmentCleanupOptions(true, host),
        afterOp: () => {
          persisted.push(structuredClone(host.supersededResources));
        },
      });
      expect(deletedNewKey()).toBe(false);
      const holdersIn = (entries: StackState['supersededResources']): string[] | undefined =>
        entries
          ?.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE')
          ?.heldForCredentialReaders?.holders.map((h) => h.logicalId);
      expect(holdersIn(firstRecorded[0])).toEqual(['Later', 'Param']);
      expect(holdersIn(host.supersededResources)).toEqual(['Param']);
      expect(holdersIn(persisted.at(-1))).toEqual(['Param']);
    });

    it('a failed delete of the new key keeps only the readers left on it once every revert ran', async () => {
      live['/app/k'] = OLD;
      const { ops, failed, state } = await journaled(['Param']);
      await oldKeyGone(ops);
      const record = {
        physicalId: '/app/later',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        properties: { Name: '/app/later', Type: 'String', Value: SECRET_MASK },
        dependencies: ['Key'],
      } as ResourceState;
      ops.unshift({
        logicalId: 'Later',
        changeType: 'UPDATE',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        physicalId: '/app/later',
        previousState: { ...record, properties: { Name: '/app/later', Type: 'String', Value: 'plain-old' } },
      } as CompletedOperation);
      state['Later'] = record;
      const update = provider.update.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.update.mockImplementation((logicalId: string, ...rest: unknown[]) =>
        logicalId === 'Later'
          ? Promise.resolve({ physicalId: '/app/later', wasReplaced: false, attributes: {} })
          : update(logicalId, ...rest)
      );
      provider.delete.mockImplementation(async (logicalId: string) => {
        if (logicalId === 'Key') throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
      });
      const { host, firstRecorded } = snapshottingHost();
      const persisted: Array<StackState['supersededResources']> = [];
      await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        ...segmentCleanupOptions(true, host),
        afterOp: () => {
          persisted.push(structuredClone(host.supersededResources));
        },
      });
      const keyEntry = (entries: StackState['supersededResources']) =>
        entries?.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE');
      expect(keyEntry(firstRecorded[0])?.heldForCredentialReaders?.holders.length).toBeGreaterThan(0);
      // Both readers moved off the new key: the retry deletes it as an ordinary superseded copy.
      expect(keyEntry(host.supersededResources)).toBeDefined();
      expect(keyEntry(host.supersededResources)?.heldForCredentialReaders).toBeUndefined();
      expect(keyEntry(persisted.at(-1))?.heldForCredentialReaders).toBeUndefined();
    });

    it('a re-created old key leaves the new one recorded held from its first record', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      await oldKeyGone(ops);
      const { host, firstRecorded } = snapshottingHost();
      const result = await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        ...segmentCleanupOptions(true, host),
      });
      expect(result.failures).toBe(0);
      expect(deletedNewKey()).toBe(false);
      for (const entries of [firstRecorded[0], host.supersededResources]) {
        const kept = entries?.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE');
        expect(kept?.heldForCredentialReaders?.holders).toEqual([
          expect.objectContaining({ logicalId: 'Param', path: ['Value'] }),
        ]);
      }
    });

    it('without --revert-failed: rejected reverses', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      live['/app/k'] = OLD;
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
      expect(deletedNewKey()).toBe(true);
      expect(state['Key']!.physicalId).toBe('AKIAOLDEXAMPLE');
    });

    it('cdkd rollback: a journaled write that may still apply proves nothing (keeps the key)', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      live['/app/k'] = OLD;
      const moving = failed.map((op) => ({ ...op, updateMayStillApply: true as const }));
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: moving });
      expect(deletedNewKey()).toBe(false);
    });

    it('a kept key records a holder whose failed update may still land as mayStillApply', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      live['/app/k'] = OLD;
      const moving = failed.map((op) => ({ ...op, updateMayStillApply: true as const }));
      const host: Pick<StackState, 'supersededResources'> = {};
      await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: moving,
        ...segmentCleanupOptions(false, host),
      });
      const kept = host.supersededResources?.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE');
      expect(kept?.heldForCredentialReaders?.holders).toEqual([
        expect.objectContaining({ logicalId: 'Param', mayStillApply: true }),
      ]);
    });

    it('an older journal recording nothing masked still holds its reader, without properties', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      const older = failed.map((op) => {
        const { credentialReads: _r, previousState: _p, ...rest } = op as typeof op & {
          credentialReads?: unknown;
        };
        return { ...rest, attemptedProperties: { Name: '/app/k', Type: 'String', Value: 'clear' } };
      });
      state['Param'] = {
        physicalId: '/app/k',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        properties: { Name: '/app/k', Type: 'String', Value: 'clear' },
      } as ResourceState;
      const host: Pick<StackState, 'supersededResources'> = {};
      await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: older as never,
        ...segmentCleanupOptions(false, host),
      });
      const kept = host.supersededResources?.find((e) => e.state.physicalId === 'AKIANEWEXAMPLE');
      expect(kept?.heldForCredentialReaders?.holders).toEqual([
        expect.objectContaining({ logicalId: 'Param' }),
      ]);
      expect(kept?.heldForCredentialReaders?.holders[0]).not.toHaveProperty('properties');
    });

    it('cdkd rollback: a reader record still marked unsettled proves nothing (keeps the key)', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      live['/app/k'] = OLD;
      state['Param'] = { ...state['Param']!, unsettledProperties: ['Value'] } as never;
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
      expect(deletedNewKey()).toBe(false);
    });

    it('--revert-failed: the reader is re-sent what AWS holds, then landed keeps the key', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      provider.update.mockImplementation((_l: string, physicalId: string) =>
        Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
      );
      const ctx = replayCtx();
      await replayFailedOperations(failed, state, STACK, ctx);
      await replayRollback(ops, state, STACK, ctx, {
        failedOperations: failed,
        ...segmentCleanupOptions(false, {}),
      });
      expectKeptFor('Param', LANDED);
    });

    it('--revert-failed: rejected Secret reverses via an unequal MAC', async () => {
      const { ops, failed, state } = await journaled(['Secret']);
      sm.value = OLD;
      provider.update.mockImplementation((_l: string, physicalId: string) =>
        Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
      );
      const ctx = replayCtx();
      await replayFailedOperations(failed, state, STACK, ctx);
      await replayRollback(ops, state, STACK, ctx, { failedOperations: failed });
      expect(deletedNewKey()).toBe(true);
    });

    it("a nested child's revert keeps the key for a landed reader", async () => {
      const { ops, failed, state } = await journaled(['Secret']);
      await replayRollback(
        ops,
        state,
        STACK,
        replayCtx({ nestedChildRevert: true, nestedChildStack: `${STACK}~Child` }),
        { failedOperations: failed }
      );
      expect(deletedNewKey()).toBe(false);
      expect(logs.lines.some((l) => l.includes('Secret'))).toBe(true);
    });

    it('the journaled binding is used: another replay stack name and region still prove a difference', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      live['/app/k'] = OLD;
      await replayRollback(ops, state, `${STACK}~Other`, replayCtx({ region: 'eu-west-1' }), {
        failedOperations: failed,
      });
      expect(deletedNewKey()).toBe(true);
    });

    it('the journaled binding is used: landed still matches under another replay stack name', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      await replayRollback(ops, state, `${STACK}~Other`, replayCtx(), { failedOperations: failed });
      expect(deletedNewKey()).toBe(false);
    });

    it('a MAC without its journaled binding keeps the key', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      live['/app/k'] = OLD;
      delete ops[0]!.newCredentialMacBinding;
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
      expect(deletedNewKey()).toBe(false);
    });

    it('a truncated MAC under the same key keeps the key', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      live['/app/k'] = OLD;
      const mac = ops[0]!.newCredentialMacs!['SecretAccessKey']!;
      ops[0]!.newCredentialMacs = { SecretAccessKey: `${mac.slice(0, mac.lastIndexOf(':'))}:AQ==` };
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
      expect(deletedNewKey()).toBe(false);
    });

    it('a SecureString reads back as ciphertext: no difference is proven', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      live['/app/k'] = OLD;
      liveType = 'SecureString';
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
      expect(deletedNewKey()).toBe(false);
    });

    it('a reader update still settling proves nothing yet: the key is kept', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      live['/app/k'] = OLD;
      await replayRollback(ops, state, STACK, replayCtx(), {
        failedOperations: failed,
        failedUpdateUnsettled: (id) => id === 'Param',
      });
      expect(deletedNewKey()).toBe(false);
    });

    it('a difference must hold on a second read', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      live['/app/k'] = OLD;
      let reads = 0;
      provider.readCurrentState.mockImplementation((id: string) => {
        reads++;
        return Promise.resolve({ Name: id, Type: 'String', Value: reads === 1 ? OLD : NEW });
      });
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
      expect(deletedNewKey()).toBe(false);
    });

    it('the secret read carries an abort signal', async () => {
      const { ops, failed, state } = await journaled(['Secret']);
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: failed });
      expect(sm.signals.length).toBeGreaterThan(0);
      expect(sm.signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    });

    it("a nested child's revert keeps a key an Output reads (the parent's reader is not visible)", async () => {
      const { ops, state } = await journaled(['Param']);
      ops[0]!.newCredentialOutputReads = ['KeySecret'];
      await replayRollback(ops, state, STACK, replayCtx({ nestedChildRevert: true }), { failedOperations: [] });
      expect(deletedNewKey()).toBe(false);
    });

    it('outside a nested revert an Output read alone does not keep the key', async () => {
      const { ops, state } = await journaled(['Param']);
      ops[0]!.newCredentialOutputReads = ['KeySecret'];
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: [] });
      expect(deletedNewKey()).toBe(true);
    });

    it('a reader update whose call is still running proves nothing: the automatic rollback keeps the key', async () => {
      live['/app/k'] = OLD;
      provider.update.mockImplementation((logicalId: string) => {
        if (logicalId === 'Key') {
          return Promise.resolve({ physicalId: 'AKIAOLDEXAMPLE', wasReplaced: false, attributes: { SecretAccessKey: NEW } });
        }
        engineRef!.inFlightBodies.set(logicalId, new Promise<boolean>(() => undefined));
        return Promise.reject(new Error('RequestTimeout after apply'));
      });
      await deploy(['Param']);
      expect(deletedNewKey()).toBe(false);
    });

    it('a read in an Fn::If branch the deploy does not take is not journaled', async () => {
      await deploy(['Cond'], { noRollback: true });
      const failed = segments.flatMap((s) => s.failedOperations ?? []) as FailedOperation[];
      const cond = failed.find((op) => op.logicalId === 'Cond');
      expect(cond).toBeDefined();
      expect(cond!.credentialReads ?? []).toEqual([]);
    });

    it('an older journal without positions keeps the key for a failed reader of it', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      live['/app/k'] = OLD;
      const legacy = failed.map(({ credentialReads: _r, ...rest }) => rest as FailedOperation);
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: legacy });
      expect(deletedNewKey()).toBe(false);
    });

    it('an older journal without positions does not count an update neither depending on the key nor sending a masked value', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      const unrelated = failed.map(({ credentialReads: _r, previousState, ...rest }) => ({
        ...rest,
        attemptedProperties: { Name: '/app/k', Type: 'String', Value: 'plain' },
        previousState: { ...previousState!, dependencies: [] },
      })) as FailedOperation[];
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: unrelated });
      expect(logs.lines.some((l) => UNCONFIRMED.test(l))).toBe(false);
    });

    it('an older journal without positions counts an update newly reading the key (a masked value sent, no edge before)', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      const newly = failed.map(({ credentialReads: _r, previousState, ...rest }) => ({
        ...rest,
        previousState: { ...previousState!, dependencies: [] },
      })) as FailedOperation[];
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: newly });
      expect(deletedNewKey()).toBe(false);
    });

    it('a failed reader journaled without its attempted bag (refused before sending) is not read', async () => {
      const { ops, failed, state } = await journaled(['Param']);
      const refused = failed.map(({ attemptedProperties: _a, ...rest }) => rest as FailedOperation);
      const reads = provider.readCurrentState.mock.calls.length;
      await replayRollback(ops, state, STACK, replayCtx(), { failedOperations: refused });
      expect(provider.readCurrentState.mock.calls.filter((c) => c[0] === '/app/k').length).toBe(
        provider.readCurrentState.mock.calls.slice(0, reads).filter((c) => c[0] === '/app/k').length
      );
      expect(deletedNewKey()).toBe(true);
    });
  });

  describe('no new AWS call where nothing was rotated', () => {
    it('an ordinary update of the key makes no GenerateMac call', async () => {
      await deploy(['Param'], { rotate: false });
      expect(macCalls()).toBe(0);
      expect(sm.calls).toEqual([]);
    });

    it('a first create of the key makes no GenerateMac call', async () => {
      await deploy(['Param'], { keyChange: 'CREATE' });
      expect(macCalls()).toBe(0);
    });

    it('a rotation nothing reads the secret of makes no GenerateMac call', async () => {
      await deploy([]);
      expect(macCalls()).toBe(0);
    });
  });
});
