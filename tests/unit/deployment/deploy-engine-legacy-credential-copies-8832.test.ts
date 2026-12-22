/**
 * go-to-k/cdkd#8832, end to end: a state an older cdkd wrote with an access
 * key's secret in the clear, deployed through the REAL `DeployEngine` and the
 * REAL `S3StateBackend` (over an in-memory S3), never sends that secret, or a
 * later rotated one, to S3 again: not in a `state.json` save, not in a
 * rollback-journal write, not in any other object. The deploy result's
 * outputs (stdout, `--outputs-file`) hold none either.
 *
 * The intrinsic resolver is real, so a reader's `Fn::Join` / `Fn::Base64`
 * resolves as it does in a deploy.
 */
import { PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { EXPORT_INDEX_VERSION, ExportIndexStore } from '../../../src/state/export-index-store.js';
import { resetCreateOnlyCredentialNeedles } from '../../../src/deployment/secret-redaction/create-only-credential-copies.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { JournalS3, type Proc } from '../state/_journal-s3.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return { getLogger: () => l };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    credentialConfig: { profile: 'legacy-copies-8832' },
  }),
}));

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

vi.mock('p-limit', () => ({
  default: vi.fn(
    () =>
      <T>(fn: () => T) =>
        fn()
  ),
}));

// Obvious fakes of an access key secret's length (40).
const OLD = 'fake/unit-test/secret/value/0123456789AB';
const NEW = 'fake/unit-test/rotated/value/0123456789Z';
const STACK = 'legacy-copies-stack';
const REGION = 'us-east-1';

const KEY_PROPS = { UserName: 'u' };
const GETATT = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };
const SECRET_PROPS = {
  Name: 'k',
  SecretString: GETATT,
  Description: { 'Fn::Join': ['', ['k=', GETATT]] },
};
const INST_PROPS = { UserData: { 'Fn::Base64': { 'Fn::Join': ['', ['export K=', GETATT]] } } };

/** The value and its base64 core at each byte alignment. */
function spellings(value: string): string[] {
  const out = [value];
  for (let pad = 0; pad < 3; pad++) {
    const b64 = Buffer.from(`${'a'.repeat(pad)}${value}`).toString('base64');
    out.push(b64.slice(Math.ceil((8 * pad) / 6), Math.floor((8 * (pad + value.length)) / 6)));
  }
  return out;
}

const legacyKey = (): ResourceState => ({
  physicalId: 'AKIAFAKEOLD',
  resourceType: 'AWS::IAM::AccessKey',
  properties: KEY_PROPS,
  attributes: { SecretAccessKey: OLD, Id: 'AKIAFAKEOLD' },
});
const legacySecret = (): ResourceState => ({
  physicalId: 'arn:fake:secret',
  resourceType: 'AWS::SecretsManager::Secret',
  properties: { Name: 'k', SecretString: OLD, Description: `k=${OLD}` },
  dependencies: ['Key'],
});
const legacyInstance = (): ResourceState => ({
  physicalId: 'i-fake',
  resourceType: 'AWS::EC2::Instance',
  properties: { UserData: Buffer.from(`export K=${OLD}`).toString('base64') },
  dependencies: ['Key'],
});

function legacyState(): StackState {
  return {
    version: 18,
    stackName: STACK,
    region: REGION,
    resources: { Key: legacyKey(), Secret: legacySecret(), Inst: legacyInstance() },
    outputs: {
      K: OLD,
      J: `x=${OLD}`,
      B: Buffer.from(OLD).toString('base64'),
      X: `x=${Buffer.from(OLD).toString('base64')}`,
    },
    orphans: [{ logicalId: 'Gone', state: legacySecret() }],
    lastModified: 1,
  } as unknown as StackState;
}

const template = (keyProps: Record<string, unknown> = KEY_PROPS): CloudFormationTemplate =>
  ({
    Resources: {
      Key: { Type: 'AWS::IAM::AccessKey', Properties: keyProps },
      Secret: { Type: 'AWS::SecretsManager::Secret', Properties: SECRET_PROPS },
      Inst: { Type: 'AWS::EC2::Instance', Properties: INST_PROPS },
    },
    Outputs: {
      K: { Value: GETATT },
      J: { Value: { 'Fn::Join': ['', ['x=', GETATT]] } },
      B: { Value: { 'Fn::Base64': GETATT } },
      X: { Value: { 'Fn::Join': ['', ['x=', { 'Fn::Base64': GETATT }]] } },
    },
  }) as unknown as CloudFormationTemplate;

describe('DeployEngine over a legacy plaintext credential state (go-to-k/cdkd#8832)', () => {
  let s3: JournalS3;
  let puts: Array<{ key: string; body: string }>;
  let backend: S3StateBackend;
  let provider: Record<
    'create' | 'update' | 'delete' | 'getAttribute' | 'readCurrentState',
    ReturnType<typeof vi.fn>
  >;
  let diff: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    resetCreateOnlyCredentialNeedles();
    s3 = new JournalS3(() => undefined);
    const proc: Proc = { id: 'p', dead: false, deletesFailed: 0 };
    const client = s3.clientFor(proc);
    puts = [];
    const send = client.send.bind(client) as (c: unknown) => Promise<unknown>;
    (client as unknown as { send: (c: unknown) => Promise<unknown> }).send = (command) => {
      if (command instanceof PutObjectCommand) {
        puts.push({ key: String(command.input.Key), body: String(command.input.Body) });
      }
      return send(command);
    };
    backend = new S3StateBackend(client as S3Client, {
      bucket: `legacy-${Math.random().toString(36).slice(2)}`,
      prefix: 'cdkd',
    });
    s3.objects.set(backend.getStateKey(STACK, REGION), {
      body: JSON.stringify(legacyState(), null, 2),
      etag: 900,
      lastModified: 1,
    });
    provider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
    diff = {
      calculateDiff: vi.fn(),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi
        .fn()
        .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
          Array.from(changes.values()).filter((c) => c.changeType === type)
        ),
    };
  });

  function engine(opts: Record<string, unknown> = {}, index?: ExportIndexStore): DeployEngine {
    return new DeployEngine(
      backend,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Key'], ['Secret', 'Inst']]),
        getDirectDependencies: vi
          .fn()
          .mockImplementation((_d: unknown, id: string) => (id === 'Key' ? [] : ['Key'])),
      } as never,
      diff as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false, ...opts },
      REGION,
      index
    );
  }

  const noChange = (id: string, type: string, props: Record<string, unknown>): [string, ResourceChange] => [
    id,
    { logicalId: id, changeType: 'NO_CHANGE', resourceType: type, desiredProperties: props, currentProperties: props },
  ];

  /** Every PutObject that carries any spelling of `values`, by key. */
  function leaks(...values: string[]): string[] {
    const forbidden = values.flatMap(spellings);
    return puts.filter((p) => forbidden.some((f) => p.body.includes(f))).map((p) => p.key);
  }
  const stateSaves = () => puts.filter((p) => p.key.endsWith(`/${STACK}/${REGION}/state.json`));
  const journalWrites = () => puts.filter((p) => p.key.endsWith('rollback-journal.json'));

  it('an unchanged template saves the legacy state exactly once, with no copy left', async () => {
    diff['hasChanges']!.mockReturnValue(false);
    diff['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        noChange('Key', 'AWS::IAM::AccessKey', KEY_PROPS),
        noChange('Secret', 'AWS::SecretsManager::Secret', SECRET_PROPS),
        noChange('Inst', 'AWS::EC2::Instance', INST_PROPS),
      ])
    );
    const result = await engine().deploy(STACK, template());
    expect(provider.create).not.toHaveBeenCalled();
    expect(provider.update).not.toHaveBeenCalled();
    expect(stateSaves()).toHaveLength(1);
    expect(leaks(OLD)).toEqual([]);
    const saved = JSON.parse(stateSaves()[0]!.body) as StackState;
    expect(saved.resources['Key']!.physicalId).toBe('AKIAFAKEOLD');
    expect(saved.resources['Key']!.attributes?.['SecretAccessKey']).toBe('***');
    expect(saved.resources['Inst']!.physicalId).toBe('i-fake');
    expect(saved.resources['Secret']!.properties['Name']).toBe('k');
    expect(JSON.stringify(result)).not.toContain(OLD);
    for (const s of spellings(OLD)) expect(JSON.stringify(result.outputs ?? {})).not.toContain(s);
  });

  it('an unchanged template also masks the exports index entry an older cdkd published in the clear', async () => {
    // An output another record's legacy copy feeds resolves to the value the
    // record already holds, so the outputs bag is unchanged and only the
    // plaintext-credential check makes the no-change path republish the index.
    const exported = {
      ...template(),
      Outputs: { Tag: { Value: { 'Fn::GetAtt': ['Inst', 'Tag'] }, Export: { Name: 'inst-tag' } } },
    } as unknown as CloudFormationTemplate;
    s3.objects.set(backend.getStateKey(STACK, REGION), {
      body: JSON.stringify(
        {
          ...legacyState(),
          resources: {
            ...legacyState().resources,
            Inst: { ...legacyInstance(), attributes: { Tag: `x=${OLD}` } },
          },
          outputs: { Tag: `x=${OLD}`, 'inst-tag': `x=${OLD}` },
          exportNames: ['inst-tag'],
        },
        null,
        2
      ),
      etag: 902,
      lastModified: 1,
    });
    const indexKey = `cdkd/_index/${REGION}/exports.json`;
    s3.objects.set(indexKey, {
      body: JSON.stringify({
        indexVersion: EXPORT_INDEX_VERSION,
        region: REGION,
        exports: {
          'inst-tag': { value: `x=${OLD}`, producerStack: STACK, producerRegion: REGION },
        },
        lastModified: 1,
      }),
      etag: 903,
      lastModified: 1,
    });
    const client = (backend as unknown as { s3Client: S3Client }).s3Client;
    const index = new ExportIndexStore(
      client,
      (backend as unknown as { config: { bucket: string } }).config.bucket,
      'cdkd',
      REGION,
      backend
    );
    diff['hasChanges']!.mockReturnValue(false);
    diff['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        noChange('Key', 'AWS::IAM::AccessKey', KEY_PROPS),
        noChange('Secret', 'AWS::SecretsManager::Secret', SECRET_PROPS),
        noChange('Inst', 'AWS::EC2::Instance', INST_PROPS),
      ])
    );
    await engine({}, index).deploy(STACK, exported);
    const indexBody = s3.objects.get(indexKey)!.body;
    for (const s of spellings(OLD)) expect(indexBody).not.toContain(s);
    expect(leaks(OLD)).toEqual([]);
  });

  it('a state whose ONLY change is the plaintext key attribute is still saved once', async () => {
    // Nothing else is pending (no reader, no output), so the save comes from
    // the no-change path's plaintext-credential check alone.
    s3.objects.set(backend.getStateKey(STACK, REGION), {
      body: JSON.stringify(
        { ...legacyState(), resources: { Key: legacyKey() }, outputs: {}, orphans: [] },
        null,
        2
      ),
      etag: 901,
      lastModified: 1,
    });
    diff['hasChanges']!.mockReturnValue(false);
    diff['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([noChange('Key', 'AWS::IAM::AccessKey', KEY_PROPS)])
    );
    await engine().deploy(STACK, {
      Resources: { Key: { Type: 'AWS::IAM::AccessKey', Properties: KEY_PROPS } },
    } as unknown as CloudFormationTemplate);
    expect(stateSaves()).toHaveLength(1);
    expect(leaks(OLD)).toEqual([]);
  });

  it('later unchanged deploys converge: the migrated state settles, and nothing leaks', async () => {
    diff['hasChanges']!.mockReturnValue(false);
    diff['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        noChange('Key', 'AWS::IAM::AccessKey', KEY_PROPS),
        noChange('Secret', 'AWS::SecretsManager::Secret', SECRET_PROPS),
        noChange('Inst', 'AWS::EC2::Instance', INST_PROPS),
      ])
    );
    await engine().deploy(STACK, template());
    expect(stateSaves()).toHaveLength(1);
    // A new process: no needle carried over. The migration masked each copy
    // WHOLE; with the key now masked, the positional NoEcho arms record their
    // own form (`noEchoLeaves`) once, then settle.
    resetCreateOnlyCredentialNeedles();
    await engine().deploy(STACK, template());
    expect(stateSaves().length).toBeLessThanOrEqual(2);
    const settled = stateSaves().length;
    resetCreateOnlyCredentialNeedles();
    const last = engine();
    await last.deploy(STACK, template());
    expect(stateSaves()).toHaveLength(settled);
    // Each output read the key held only as `***`: none is a plaintext the
    // recoverable-output store may serve (`x=Kioq` would be sent as a value).
    expect([...last.outputsRun.maskReadOutputs].sort()).toEqual(['B', 'J', 'K', 'X']);
    expect(leaks(OLD)).toEqual([]);
    // An output joining or encoding the key persists `***` whole, never
    // `x=***` or `Kioq` (the mask's base64): a later consumer would send it
    // to AWS as a value.
    for (const save of stateSaves()) {
      expect((JSON.parse(save.body) as StackState).outputs).toEqual({
        K: '***',
        J: '***',
        B: '***',
        X: '***',
      });
    }
    // The masked leaves never reach AWS as a value.
    expect(provider.create).not.toHaveBeenCalled();
    expect(provider.update).not.toHaveBeenCalled();
  });

  const rotation = (): Map<string, ResourceChange> =>
    new Map<string, ResourceChange>([
      [
        'Key',
        {
          logicalId: 'Key',
          changeType: 'UPDATE',
          resourceType: 'AWS::IAM::AccessKey',
          desiredProperties: { ...KEY_PROPS, Serial: 2 },
          currentProperties: KEY_PROPS,
          propertyChanges: [{ path: 'Serial', oldValue: undefined, newValue: 2, requiresReplacement: true }],
        } as ResourceChange,
      ],
      [
        'Secret',
        {
          logicalId: 'Secret',
          changeType: 'UPDATE',
          resourceType: 'AWS::SecretsManager::Secret',
          desiredProperties: SECRET_PROPS,
          currentProperties: legacySecret().properties,
          propertyChanges: [{ path: 'SecretString', oldValue: OLD, newValue: 'x', requiresReplacement: false }],
        } as ResourceChange,
      ],
      noChange('Inst', 'AWS::EC2::Instance', INST_PROPS),
    ]);

  function rotateThenFailReader(): void {
    diff['calculateDiff']!.mockResolvedValue(rotation());
    provider.create.mockResolvedValue({
      physicalId: 'AKIAFAKENEW',
      attributes: { SecretAccessKey: NEW, Id: 'AKIAFAKENEW' },
      noEchoAttributeNames: ['SecretAccessKey'],
    });
    provider.update.mockImplementation((id: string) =>
      id === 'Secret'
        ? Promise.reject(new Error('InvalidRequestException: the update was refused'))
        : Promise.resolve({ physicalId: 'arn:fake:secret', wasReplaced: false, attributes: {} })
    );
  }

  it('a Serial rotation whose reader update fails, rolled back: no save or journal write holds either secret', async () => {
    rotateThenFailReader();
    const outcome = await engine({ forceStatefulRecreation: true })
      .deploy(STACK, template({ ...KEY_PROPS, Serial: 2 }))
      .then(
        () => 'deployed',
        () => 'failed'
      );
    expect(outcome).toBe('failed');
    expect(provider.create).toHaveBeenCalled();
    expect(stateSaves().length + journalWrites().length).toBeGreaterThan(0);
    expect(leaks(OLD, NEW)).toEqual([]);
  });

  it('the same under --no-rollback: the journal and the saves hold neither secret', async () => {
    rotateThenFailReader();
    const outcome = await engine({ noRollback: true, forceStatefulRecreation: true })
      .deploy(STACK, template({ ...KEY_PROPS, Serial: 2 }))
      .then(
        () => 'deployed',
        () => 'failed'
      );
    expect(outcome).toBe('failed');
    expect(provider.create).toHaveBeenCalled();
    expect(journalWrites().length).toBeGreaterThan(0);
    expect(leaks(OLD, NEW)).toEqual([]);
    const saved = JSON.parse(stateSaves().at(-1)!.body) as StackState;
    expect(JSON.stringify(saved)).toContain('AKIAFAKE');
  });

  it('a reader update failing under --no-rollback without a rotation leaks nothing', async () => {
    const props = { ...SECRET_PROPS, KmsKeyId: 'alias/x' };
    diff['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        noChange('Key', 'AWS::IAM::AccessKey', KEY_PROPS),
        [
          'Secret',
          {
            logicalId: 'Secret',
            changeType: 'UPDATE',
            resourceType: 'AWS::SecretsManager::Secret',
            desiredProperties: props,
            currentProperties: legacySecret().properties,
            propertyChanges: [{ path: 'KmsKeyId', oldValue: undefined, newValue: 'alias/x', requiresReplacement: false }],
          } as ResourceChange,
        ],
        noChange('Inst', 'AWS::EC2::Instance', INST_PROPS),
      ])
    );
    provider.update.mockRejectedValue(new Error('AccessDenied on kms'));
    const t = template();
    (t.Resources['Secret'] as { Properties: unknown }).Properties = props;
    const outcome = await engine({ noRollback: true })
      .deploy(STACK, t)
      .then(
        () => 'deployed',
        () => 'failed'
      );
    expect(outcome).toBe('failed');
    expect(puts.length).toBeGreaterThan(0);
    expect(leaks(OLD)).toEqual([]);
  });
});
