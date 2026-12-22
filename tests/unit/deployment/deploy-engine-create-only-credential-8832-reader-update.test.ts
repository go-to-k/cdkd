import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { SecretsManagerSecretProvider } from '../../../src/provisioning/providers/secretsmanager-secret-provider.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type {
  PropertyChange,
  ResourceChange,
  ResourceState,
  StackState,
} from '../../../src/types/state.js';

// go-to-k/cdkd#8832 maintainer decision: a reader UPDATE whose credential-
// bearing property is unchanged goes ahead on the one route proven not to
// send it (the SDK AWS::SecretsManager::Secret provider skips an unchanged
// SecretString); every other reader UPDATE is refused at plan. Driven through
// the real engine, resolver and Secrets Manager provider (its client mocked),
// from a state the engine itself wrote at the key's create deploy.

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

const smSend = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    credentialConfig: { profile: 'create-only-8832-update' },
    secretsManager: { send: smSend },
  }),
}));

vi.mock('p-limit', () => ({
  default: vi.fn(
    () =>
      <T>(fn: () => T) =>
        fn()
  ),
}));

const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const STACK = 'reader-update-stack';
const KEY_PROPS = { UserName: 'u' };
const ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:k-AbCdEf';
const getAtt = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };

function secretProps(
  secretString: unknown,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return { Name: 'k', SecretString: secretString, Description: 'd1', ...extra };
}

describe('DeployEngine - a reader UPDATE of a masked access key secret (#8832)', () => {
  let keyProvider: Record<string, ReturnType<typeof vi.fn>>;
  let secretProvider: SecretsManagerSecretProvider;
  let stateBackend: Record<string, ReturnType<typeof vi.fn>>;
  let diffCalculator: Record<string, ReturnType<typeof vi.fn>>;
  let ccRouted: boolean;
  let liveTags: Array<{ Key: string; Value: string }>;

  beforeEach(() => {
    smSend.mockReset();
    liveTags = [];
    // The post-write tag capture reads the tags back (DescribeSecret).
    smSend.mockImplementation(() =>
      Promise.resolve({ ARN, Name: 'k', VersionId: 'v1', Tags: liveTags })
    );
    ccRouted = false;
    keyProvider = {
      create: vi.fn().mockResolvedValue({
        physicalId: 'AKIAEXAMPLE',
        attributes: { SecretAccessKey: SECRET, Id: 'AKIAEXAMPLE' },
        noEchoAttributeNames: ['SecretAccessKey'],
      }),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
    secretProvider = new SecretsManagerSecretProvider();
    stateBackend = {
      getState: vi.fn().mockResolvedValue({ state: null, etag: undefined }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
    };
    diffCalculator = {
      calculateDiff: vi.fn(),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi
        .fn()
        .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
          Array.from(changes.values()).filter((c) => c.changeType === type)
        ),
    };
  });

  function makeEngine(options: Record<string, unknown> = {}): DeployEngine {
    const providerOf = (type: string): unknown =>
      type === 'AWS::SecretsManager::Secret' ? secretProvider : keyProvider;
    const registry = {
      getProvider: vi.fn().mockImplementation(providerOf),
      getProviderFor: vi
        .fn()
        .mockImplementation((input: { resourceType: string }) => ({
          provider: providerOf(input.resourceType),
          provisionedBy:
            ccRouted && input.resourceType === 'AWS::SecretsManager::Secret' ? 'cc-api' : 'sdk',
        })),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    return new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Key'], ['Secret']]),
        getDirectDependencies: vi
          .fn()
          .mockImplementation((_dag: unknown, id: string) => (id === 'Secret' ? ['Key'] : [])),
      } as never,
      diffCalculator as never,
      registry as never,
      { dryRun: false, ...options },
      'us-east-1'
    );
  }

  const template = (props: Record<string, unknown>): CloudFormationTemplate => ({
    Resources: {
      Key: { Type: 'AWS::IAM::AccessKey', Properties: KEY_PROPS },
      Secret: { Type: 'AWS::SecretsManager::Secret', Properties: props },
    },
  });

  const lastSave = (): StackState =>
    stateBackend['saveState']!.mock.calls.at(-1)![2] as StackState;

  /** Deploy 1: the key and its reader are created; returns the state it saved. */
  async function createDeploy(props: Record<string, unknown>): Promise<StackState> {
    diffCalculator['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Key',
          {
            logicalId: 'Key',
            changeType: 'CREATE',
            resourceType: 'AWS::IAM::AccessKey',
            desiredProperties: KEY_PROPS,
          },
        ],
        [
          'Secret',
          {
            logicalId: 'Secret',
            changeType: 'CREATE',
            resourceType: 'AWS::SecretsManager::Secret',
            desiredProperties: props,
          },
        ],
      ])
    );
    await makeEngine().deploy(STACK, template(props));
    const saved = lastSave();
    expect(JSON.stringify(saved)).not.toContain(SECRET);
    return saved;
  }

  /** Deploy 2 from `saved`: the key unchanged, the reader updated by `rows`. */
  async function updateDeploy(
    saved: StackState,
    props: Record<string, unknown>,
    rows: PropertyChange[]
  ): Promise<(Error & { code?: string }) | undefined> {
    stateBackend['getState']!.mockResolvedValue({ state: saved, etag: 'etag-1' });
    stateBackend['saveState']!.mockClear();
    smSend.mockClear();
    const keyRecord = saved.resources['Key'] as ResourceState;
    const secretRecord = saved.resources['Secret'] as ResourceState;
    diffCalculator['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Key',
          {
            logicalId: 'Key',
            changeType: 'NO_CHANGE',
            resourceType: 'AWS::IAM::AccessKey',
            desiredProperties: KEY_PROPS,
            currentProperties: keyRecord.properties,
          },
        ],
        [
          'Secret',
          {
            logicalId: 'Secret',
            changeType: 'UPDATE',
            resourceType: 'AWS::SecretsManager::Secret',
            desiredProperties: props,
            currentProperties: secretRecord.properties,
            propertyChanges: rows,
          },
        ],
      ])
    );
    return makeEngine()
      .deploy(STACK, template(props))
      .then(
        () => undefined,
        (e: unknown) => e as Error & { code?: string }
      );
  }

  const commandsSent = (): Array<{ name: string; input: Record<string, unknown> }> =>
    smSend.mock.calls.map((c) => ({
      name: (c[0] as { constructor: { name: string } }).constructor.name,
      input: (c[0] as { input: Record<string, unknown> }).input,
    }));

  const descriptionRow: PropertyChange = {
    path: 'Description',
    oldValue: 'd1',
    newValue: 'd2',
    requiresReplacement: false,
  };

  it('creates the reader with the real secret and records SecretString masked, fingerprinted', async () => {
    const saved = await createDeploy(secretProps(getAtt));
    const create = commandsSent().find((c) => c.name === 'CreateSecretCommand')!;
    expect(create.input['SecretString']).toBe(SECRET);
    const record = saved.resources['Secret']!;
    expect(record.properties['SecretString']).toBe(SECRET_MASK);
    expect(record.maskedPropertyFingerprints?.['SecretString']).toBeDefined();
    expect(record.maskedPropertyInputFingerprints?.['SecretString']).toBeDefined();
  });

  it('allows a Description-only UPDATE: UpdateSecret carries no SecretString, the Description goes out', async () => {
    const saved = await createDeploy(secretProps(getAtt));
    const failure = await updateDeploy(saved, secretProps(getAtt, { Description: 'd2' }), [
      descriptionRow,
    ]);
    expect(failure).toBeUndefined();
    const updates = commandsSent().filter((c) => c.name === 'UpdateSecretCommand');
    expect(updates).toHaveLength(1);
    expect(updates[0]!.input).not.toHaveProperty('SecretString');
    expect(updates[0]!.input['Description']).toBe('d2');
    for (const call of smSend.mock.calls) expect(JSON.stringify(call[0])).not.toContain('***');
    expect(lastSave().resources['Secret']!.properties['SecretString']).toBe(SECRET_MASK);
    expect(JSON.stringify(lastSave())).not.toContain(SECRET);
  });

  it('rolls an allowed Description-only UPDATE back without SecretString when a later resource fails', async () => {
    const saved = await createDeploy(secretProps(getAtt));
    stateBackend['getState']!.mockResolvedValue({ state: saved, etag: 'etag-1' });
    stateBackend['saveState']!.mockClear();
    smSend.mockClear();
    const late = {
      create: vi.fn().mockRejectedValue(new Error('Late create rejected')),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
    const props = secretProps(getAtt, { Description: 'd2' });
    const keyRecord = saved.resources['Key'] as ResourceState;
    const secretRecord = saved.resources['Secret'] as ResourceState;
    diffCalculator['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Key',
          {
            logicalId: 'Key',
            changeType: 'NO_CHANGE',
            resourceType: 'AWS::IAM::AccessKey',
            desiredProperties: KEY_PROPS,
            currentProperties: keyRecord.properties,
          },
        ],
        [
          'Secret',
          {
            logicalId: 'Secret',
            changeType: 'UPDATE',
            resourceType: 'AWS::SecretsManager::Secret',
            desiredProperties: props,
            currentProperties: secretRecord.properties,
            propertyChanges: [descriptionRow],
          },
        ],
        [
          'Late',
          {
            logicalId: 'Late',
            changeType: 'CREATE',
            resourceType: 'AWS::SNS::Topic',
            desiredProperties: {},
          },
        ],
      ])
    );
    const registry = {
      getProvider: vi
        .fn()
        .mockImplementation((type: string) =>
          type === 'AWS::SecretsManager::Secret'
            ? secretProvider
            : type === 'AWS::SNS::Topic'
              ? late
              : keyProvider
        ),
      getProviderFor: vi.fn().mockImplementation((input: { resourceType: string }) => ({
        provider:
          input.resourceType === 'AWS::SecretsManager::Secret'
            ? secretProvider
            : input.resourceType === 'AWS::SNS::Topic'
              ? late
              : keyProvider,
        provisionedBy: 'sdk',
      })),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    const engine = new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Key'], ['Secret'], ['Late']]),
        getDirectDependencies: vi
          .fn()
          .mockImplementation((_dag: unknown, id: string) =>
            id === 'Secret' ? ['Key'] : id === 'Late' ? ['Secret'] : []
          ),
      } as never,
      diffCalculator as never,
      registry as never,
      { dryRun: false },
      'us-east-1'
    );
    const t = template(props);
    t.Resources['Late'] = { Type: 'AWS::SNS::Topic', Properties: {} };
    const failure = await engine.deploy(STACK, t).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(failure).toBeDefined();
    const updates = commandsSent().filter((c) => c.name === 'UpdateSecretCommand');
    // The forward update (d2) and its rollback (d1), neither sending SecretString.
    expect(updates.map((u) => u.input['Description'])).toEqual(['d2', 'd1']);
    for (const u of updates) expect(u.input).not.toHaveProperty('SecretString');
    for (const call of smSend.mock.calls) expect(JSON.stringify(call[0])).not.toContain('***');
    expect(lastSave().resources['Secret']!.properties['Description']).toBe('d1');
    expect(JSON.stringify(lastSave())).not.toContain(SECRET);
  });

  it('allows a Tags-only UPDATE: the tags go out, no SecretString', async () => {
    const saved = await createDeploy(secretProps(getAtt));
    liveTags = [{ Key: 'team', Value: 'a' }];
    const failure = await updateDeploy(
      saved,
      secretProps(getAtt, { Tags: [{ Key: 'team', Value: 'a' }] }),
      [{ path: 'Tags', oldValue: undefined, newValue: [{ Key: 'team', Value: 'a' }], requiresReplacement: false }]
    );
    expect(failure).toBeUndefined();
    const updates = commandsSent().filter((c) => c.name === 'UpdateSecretCommand');
    expect(updates.every((c) => !Object.hasOwn(c.input, 'SecretString'))).toBe(true);
    const tag = commandsSent().find((c) => c.name === 'TagResourceCommand');
    expect(tag?.input['Tags']).toEqual([{ Key: 'team', Value: 'a' }]);
  });

  it('refuses at plan an Fn::Join JSON SecretString even unchanged (the provision cannot prove it unsent)', async () => {
    const json = {
      'Fn::Join': ['', ['{"id":"', { Ref: 'Key' }, '","secret":"', getAtt, '"}']],
    };
    const saved = await createDeploy(secretProps(json));
    expect(saved.resources['Secret']!.properties['SecretString']).toBe(SECRET_MASK);
    const failure = await updateDeploy(saved, secretProps(json, { Description: 'd2' }), [
      descriptionRow,
    ]);
    expect(failure?.code).toBe('CREATE_ONLY_CREDENTIAL_UNAVAILABLE');
    expect(commandsSent()).toHaveLength(0);
  });

  it('refuses at plan when the SecretString changes (the diff names it)', async () => {
    const saved = await createDeploy(secretProps(getAtt));
    const grown = { 'Fn::Join': ['', ['{"secret":"', getAtt, '"}']] };
    const failure = await updateDeploy(saved, secretProps(grown), [
      { path: 'SecretString', oldValue: SECRET_MASK, newValue: grown, requiresReplacement: false },
    ]);
    expect(failure?.code).toBe('CREATE_ONLY_CREDENTIAL_UNAVAILABLE');
    expect(commandsSent()).toHaveLength(0);
  });

  it('refuses at the provision backstop when the fingerprint proves a move the plan did not see', async () => {
    // The record's input fingerprint no longer matches today's inputs (a
    // move the plan's diff row missed): the provision sees SecretString
    // moved, so the backstop refuses before any call.
    const saved = await createDeploy(secretProps(getAtt));
    const record = saved.resources['Secret']!;
    const bound = record.maskedPropertyInputFingerprints!['SecretString']!;
    const tampered: ResourceState = {
      ...record,
      maskedPropertyInputFingerprints: {
        ...record.maskedPropertyInputFingerprints,
        SecretString: bound.replace(/^inputs-sha256:[0-9a-f]+/, `inputs-sha256:${'0'.repeat(64)}`),
      },
    };
    const failure = await updateDeploy(
      { ...saved, resources: { ...saved.resources, Secret: tampered } },
      secretProps(getAtt, { Description: 'd2' }),
      [descriptionRow]
    );
    expect(failure).toBeDefined();
    expect(failure?.code).not.toBe('CREATE_ONLY_CREDENTIAL_UNAVAILABLE');
    const cause = (failure as { cause?: Error }).cause;
    expect(cause?.message).toContain('Key.SecretAccessKey');
    expect(commandsSent().filter((c) => c.name === 'UpdateSecretCommand')).toHaveLength(0);
  });

  it('refuses at plan when the Description reads the key too (the provider always sends it)', async () => {
    const props = secretProps(getAtt, {
      Description: { 'Fn::Join': ['', ['k=', getAtt]] },
    });
    const saved = await createDeploy(props);
    const failure = await updateDeploy(saved, { ...props, KmsKeyId: 'alias/x' }, [
      { path: 'KmsKeyId', oldValue: undefined, newValue: 'alias/x', requiresReplacement: false },
    ]);
    expect(failure?.code).toBe('CREATE_ONLY_CREDENTIAL_UNAVAILABLE');
    expect(commandsSent()).toHaveLength(0);
  });

  it('refuses at plan when the reader update routes to Cloud Control', async () => {
    const saved = await createDeploy(secretProps(getAtt));
    ccRouted = true;
    const failure = await updateDeploy(saved, secretProps(getAtt, { Description: 'd2' }), [
      descriptionRow,
    ]);
    expect(failure?.code).toBe('CREATE_ONLY_CREDENTIAL_UNAVAILABLE');
  });

  it('refuses at plan a record without the SecretString fingerprints (not proven unchanged)', async () => {
    const saved = await createDeploy(secretProps(getAtt));
    const record = { ...saved.resources['Secret']! };
    delete record.maskedPropertyFingerprints;
    delete record.maskedPropertyInputFingerprints;
    const failure = await updateDeploy(
      { ...saved, resources: { ...saved.resources, Secret: record } },
      secretProps(getAtt, { Description: 'd2' }),
      [descriptionRow]
    );
    expect(failure?.code).toBe('CREATE_ONLY_CREDENTIAL_UNAVAILABLE');
  });

  it('refuses at plan a reader replacement (a Name change)', async () => {
    const saved = await createDeploy(secretProps(getAtt));
    const failure = await updateDeploy(saved, secretProps(getAtt, { Name: 'k2' }), [
      { path: 'Name', oldValue: 'k', newValue: 'k2', requiresReplacement: true },
    ]);
    expect(failure?.code).toBe('CREATE_ONLY_CREDENTIAL_UNAVAILABLE');
  });

  it('refuses at plan a Secret whose Name is built from the key (identity), even at create', async () => {
    diffCalculator['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Key',
          {
            logicalId: 'Key',
            changeType: 'CREATE',
            resourceType: 'AWS::IAM::AccessKey',
            desiredProperties: KEY_PROPS,
          },
        ],
        [
          'Secret',
          {
            logicalId: 'Secret',
            changeType: 'CREATE',
            resourceType: 'AWS::SecretsManager::Secret',
            desiredProperties: { Name: { 'Fn::Sub': 'n-${Key.SecretAccessKey}' } },
          },
        ],
      ])
    );
    const failure = await makeEngine()
      .deploy(STACK, template({ Name: { 'Fn::Sub': 'n-${Key.SecretAccessKey}' } }))
      .then(
        () => undefined,
        (e: unknown) => e as Error & { code?: string }
      );
    expect(failure?.code).toBe('CREATE_ONLY_CREDENTIAL_IDENTITY');
    expect(failure?.message).toContain('Secret.Name');
    expect(keyProvider['create']).not.toHaveBeenCalled();
    expect(smSend).not.toHaveBeenCalled();
  });

  it('refuses at plan a --recreate-via target the diff calls NO_CHANGE (promoted to a replacement later)', async () => {
    const saved = await createDeploy(secretProps(getAtt));
    stateBackend['getState']!.mockResolvedValue({ state: saved, etag: 'etag-1' });
    smSend.mockClear();
    const unchanged = (id: string, type: string, props: Record<string, unknown>): ResourceChange => ({
      logicalId: id,
      changeType: 'NO_CHANGE',
      resourceType: type,
      desiredProperties: props,
      currentProperties: (saved.resources[id] as ResourceState).properties,
    });
    diffCalculator['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        ['Key', unchanged('Key', 'AWS::IAM::AccessKey', KEY_PROPS)],
        ['Secret', unchanged('Secret', 'AWS::SecretsManager::Secret', secretProps(getAtt))],
      ])
    );
    const failure = await makeEngine({
      recreateTargets: {
        stackName: STACK,
        viaCcApi: new Set<string>(),
        viaSdkProvider: new Set(['Secret']),
      },
    })
      .deploy(STACK, template(secretProps(getAtt)))
      .then(
        () => undefined,
        (e: unknown) => e as Error & { code?: string }
      );
    expect(failure?.code).toBe('CREATE_ONLY_CREDENTIAL_UNAVAILABLE');
    expect(smSend).not.toHaveBeenCalled();
  });

  it('follows an evaluated Fn::If: the branch not taken reads nothing', async () => {
    const saved = await createDeploy(secretProps(getAtt));
    const props = secretProps(getAtt, {
      Description: { 'Fn::If': ['Never', { 'Fn::Join': ['', ['k=', getAtt]] }, 'd2'] },
    });
    stateBackend['getState']!.mockResolvedValue({ state: saved, etag: 'etag-1' });
    smSend.mockClear();
    diffCalculator['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Key',
          {
            logicalId: 'Key',
            changeType: 'NO_CHANGE',
            resourceType: 'AWS::IAM::AccessKey',
            desiredProperties: KEY_PROPS,
          },
        ],
        [
          'Secret',
          {
            logicalId: 'Secret',
            changeType: 'UPDATE',
            resourceType: 'AWS::SecretsManager::Secret',
            desiredProperties: props,
            currentProperties: (saved.resources['Secret'] as ResourceState).properties,
            propertyChanges: [descriptionRow],
          },
        ],
      ])
    );
    const withCondition = (taken: boolean): CloudFormationTemplate => ({
      ...template(props),
      Conditions: { Never: { 'Fn::Equals': ['a', taken ? 'a' : 'b'] } },
    });
    expect(
      await makeEngine()
        .deploy(STACK, withCondition(false))
        .then(
          () => undefined,
          (e: unknown) => e as Error
        )
    ).toBeUndefined();
    const update = commandsSent().find((c) => c.name === 'UpdateSecretCommand');
    expect(update?.input['Description']).toBe('d2');
    expect(update?.input).not.toHaveProperty('SecretString');
    smSend.mockClear();
    const failure = await makeEngine()
      .deploy(STACK, withCondition(true))
      .then(
        () => undefined,
        (e: unknown) => e as Error & { code?: string }
      );
    expect(failure?.code).toBe('CREATE_ONLY_CREDENTIAL_UNAVAILABLE');
    expect(smSend).not.toHaveBeenCalled();
  });
});
