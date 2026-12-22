import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

// Issue #2274, end to end through the REAL `IntrinsicFunctionResolver` — the
// resolver is deliberately NOT mocked here, because the registration this
// feature turns on happens inside `resolveGetAtt` and a mocked resolver would
// only prove the mock.
//
// Two invariants, and they pull in opposite directions, which is the whole
// reason the design is a mask-only channel rather than masking at capture:
//
//   1. `Fn::GetAtt` must keep resolving to the REAL value. CloudFormation
//      delivers a `NoEcho` custom resource's `Data` to a dependent resource in
//      the clear (measured against real CFn on the issue thread), so masking at
//      capture would make a template feeding it into
//      `AWS::SecretsManager::Secret.SecretString` store the literal mask AS the
//      secret.
//   2. The plaintext must not reach `state.json` by ANY route — not just the
//      custom resource's own `attributes`, but the DEPENDENT's resolved
//      `properties`, which are persisted too.

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    // A NON-default identity (go-to-k/cdkd#3691), so a writer that keyed the
    // recovery store by a constant instead of the active clients' identity
    // records under the wrong one and the recovery assertions below miss.
    credentialConfig: { profile: 'create-only-8832' },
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
const STACK = 'create-only-stack';
const KEY_PROPS = { UserName: 'u' };
const SECRET_PROPS = {
  Name: 'k',
  SecretString: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] },
  Description: {
    'Fn::Join': ['', ['k=', { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] }]],
  },
};
const PARAM_PROPS = {
  Name: '/app/k',
  Type: 'String',
  Value: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] },
};

describe('DeployEngine - a create-only IAM AccessKey secret never reaches state (#8832)', () => {
  let mockProvider: Record<
    'create' | 'update' | 'delete' | 'getAttribute' | 'readCurrentState',
    ReturnType<typeof vi.fn>
  >;
  let mockStateBackend: Record<string, ReturnType<typeof vi.fn>>;
  let mockLockManager: Record<string, ReturnType<typeof vi.fn>>;
  let mockDagBuilder: Record<string, ReturnType<typeof vi.fn>>;
  let mockDiffCalculator: Record<string, ReturnType<typeof vi.fn>>;
  let mockProviderRegistry: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    mockProvider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
    mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['Key'], ['Secret', 'Param']]),
      getDirectDependencies: vi
        .fn()
        .mockImplementation((_dag: unknown, id: string) =>
          id === 'Secret' || id === 'Param' ? ['Key'] : []
        ),
    };
    mockDiffCalculator = {
      calculateDiff: vi.fn(),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi
        .fn()
        .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
          Array.from(changes.values()).filter((c) => c.changeType === type)
        ),
    };
    mockProviderRegistry = {
      getProvider: vi.fn().mockReturnValue(mockProvider),
      getProviderFor: vi.fn().mockReturnValue({ provider: mockProvider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    mockStateBackend = {
      getState: vi.fn().mockResolvedValue({ state: null, etag: undefined }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
    };
    mockProvider.create.mockImplementation((logicalId: string) => {
      if (logicalId === 'Key') {
        return Promise.resolve({
          physicalId: 'AKIAEXAMPLE',
          attributes: { SecretAccessKey: SECRET, Id: 'AKIAEXAMPLE' },
          noEchoAttributeNames: ['SecretAccessKey'],
        });
      }
      return Promise.resolve({
        physicalId: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${logicalId}`,
        attributes: {},
      });
    });
  });

  function makeEngine(): DeployEngine {
    return new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { dryRun: false },
      'us-east-1'
    );
  }

  const keyDef = { Type: 'AWS::IAM::AccessKey', Properties: KEY_PROPS };
  const secretDef = {
    Type: 'AWS::SecretsManager::Secret',
    Properties: SECRET_PROPS,
  };
  const paramDef = { Type: 'AWS::SSM::Parameter', Properties: PARAM_PROPS };

  const create = (
    logicalId: string,
    resourceType: string,
    desiredProperties: Record<string, unknown>
  ): [string, ResourceChange] => [
    logicalId,
    { logicalId, changeType: 'CREATE', resourceType, desiredProperties },
  ];

  const allSaves = (): StackState[] =>
    mockStateBackend['saveState']!.mock.calls.map((c) => c[2] as StackState);
  const savedState = (): StackState => allSaves().at(-1)!;

  function priorState(resources: Record<string, ResourceState>): {
    state: StackState;
    etag: string;
  } {
    return {
      state: {
        version: 9,
        stackName: STACK,
        region: 'us-east-1',
        resources,
        outputs: {},
        lastModified: Date.now(),
      },
      etag: 'etag-old',
    };
  }

  const maskedKey = (): ResourceState => ({
    physicalId: 'AKIAEXAMPLE',
    resourceType: 'AWS::IAM::AccessKey',
    properties: KEY_PROPS,
    attributes: { SecretAccessKey: SECRET_MASK, Id: 'AKIAEXAMPLE' },
    noEchoAttributeNames: ['SecretAccessKey'],
  });

  const failureOf = (p: Promise<unknown>): Promise<(Error & { code?: string }) | undefined> =>
    p.then(
      () => undefined,
      (e: unknown) => e as Error & { code?: string }
    );

  it('hands the REAL secret to the dependent but persists only the mask', async () => {
    mockDiffCalculator['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        create('Key', 'AWS::IAM::AccessKey', KEY_PROPS),
        create('Secret', 'AWS::SecretsManager::Secret', SECRET_PROPS),
      ])
    );

    const result = await makeEngine().deploy(STACK, {
      Resources: { Key: keyDef, Secret: secretDef },
    });
    expect(result.created).toBe(2);

    const secretCall = mockProvider.create.mock.calls.find((c) => c[0] === 'Secret')!;
    const sent = secretCall[2] as Record<string, unknown>;
    expect(sent['SecretString']).toBe(SECRET);
    expect(sent['Description']).toBe(`k=${SECRET}`);

    expect(allSaves().length).toBeGreaterThan(0);
    for (const state of allSaves()) expect(JSON.stringify(state)).not.toContain(SECRET);

    const state = savedState();
    const key = state.resources['Key']!;
    expect(key.attributes?.['SecretAccessKey']).toBe(SECRET_MASK);
    expect(key.attributes?.['Id']).toBe('AKIAEXAMPLE');
    expect(key.noEchoAttributeNames).toContain('SecretAccessKey');
    const props = state.resources['Secret']!.properties;
    expect(props['SecretString']).toBe(SECRET_MASK);
    expect(JSON.stringify(props['Description'])).not.toContain(SECRET);
  });

  it('masks a record an older binary wrote in plaintext on the next save', async () => {
    mockStateBackend['getState']!.mockResolvedValue(
      priorState({
        Key: {
          physicalId: 'AKIAEXAMPLE',
          resourceType: 'AWS::IAM::AccessKey',
          properties: KEY_PROPS,
          attributes: { SecretAccessKey: SECRET, Id: 'AKIAEXAMPLE' },
        },
        Secret: {
          physicalId: 'arn:secret',
          resourceType: 'AWS::SecretsManager::Secret',
          properties: {
            Name: 'k',
            SecretString: SECRET,
            Description: `k=${SECRET}`,
          },
        },
      })
    );
    mockDagBuilder['getExecutionLevels']!.mockReturnValue([['Key'], ['Secret'], ['Other']]);
    mockDagBuilder['getDirectDependencies']!.mockReturnValue([]);
    const noChange = (
      id: string,
      type: string,
      props: Record<string, unknown>
    ): [string, ResourceChange] => [
      id,
      {
        logicalId: id,
        changeType: 'NO_CHANGE',
        resourceType: type,
        desiredProperties: props,
        currentProperties: props,
      },
    ];
    mockDiffCalculator['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        noChange('Key', 'AWS::IAM::AccessKey', KEY_PROPS),
        noChange('Secret', 'AWS::SecretsManager::Secret', SECRET_PROPS),
        create('Other', 'AWS::SQS::Queue', { QueueName: 'q' }),
      ])
    );

    await makeEngine().deploy(STACK, {
      Resources: {
        Key: keyDef,
        Secret: secretDef,
        Other: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } },
      },
    });

    expect(allSaves().length).toBeGreaterThan(0);
    for (const state of allSaves()) {
      expect(JSON.stringify(state)).not.toContain(SECRET);
      expect(state.resources['Secret']!.properties['SecretString']).toBe(SECRET_MASK);
      expect(state.resources['Secret']!.properties['Description']).toBe(SECRET_MASK);
    }
    const key = savedState().resources['Key']!;
    expect(key.attributes?.['SecretAccessKey']).toBe(SECRET_MASK);
    expect(key.noEchoAttributeNames).toContain('SecretAccessKey');
    expect(mockProvider.create.mock.calls.map((c) => c[0])).toEqual(['Other']);
  });

  it('refuses at plan time a NEW reader of an already-masked credential', async () => {
    mockStateBackend['getState']!.mockResolvedValue(priorState({ Key: maskedKey() }));
    mockDagBuilder['getExecutionLevels']!.mockReturnValue([['Key'], ['Param']]);
    mockDiffCalculator['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Key',
          {
            logicalId: 'Key',
            changeType: 'NO_CHANGE',
            resourceType: 'AWS::IAM::AccessKey',
            desiredProperties: KEY_PROPS,
            currentProperties: KEY_PROPS,
          },
        ],
        create('Param', 'AWS::SSM::Parameter', PARAM_PROPS),
      ])
    );

    const failure = await failureOf(
      makeEngine().deploy(STACK, {
        Resources: { Key: keyDef, Param: paramDef },
      })
    );
    expect(failure).toBeDefined();
    expect(failure!.code).toBe('CREATE_ONLY_CREDENTIAL_UNAVAILABLE');
    expect(failure!.message).toContain('Param');
    expect(failure!.message).toContain('Key.SecretAccessKey');
    expect(mockProvider.create).not.toHaveBeenCalled();
    expect(mockProvider.update).not.toHaveBeenCalled();
  });

  it('rotates the key on a Serial bump: new key, readers get the new secret, old key deleted', async () => {
    // The documented remedy for a reader that needs the masked secret. The
    // replacement guard must let it through (an access key holds no data), and
    // the readers must be updated with the NEW key's secret in the same deploy.
    const NEW_SECRET = 'rotatedSecretValueEXAMPLEonlyForTests0001';
    mockStateBackend['getState']!.mockResolvedValue(
      priorState({
        Key: maskedKey(),
        Secret: {
          physicalId: 'arn:secret',
          resourceType: 'AWS::SecretsManager::Secret',
          properties: { Name: 'k', SecretString: SECRET_MASK, Description: SECRET_MASK },
          dependencies: ['Key'],
        },
        Param: {
          physicalId: '/app/k',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Name: '/app/k', Type: 'String', Value: SECRET_MASK },
          dependencies: ['Key'],
        },
      })
    );
    mockProvider.create.mockImplementation((logicalId: string) =>
      Promise.resolve({
        physicalId: 'AKIANEWEXAMPLE',
        attributes: { SecretAccessKey: NEW_SECRET, Id: 'AKIANEWEXAMPLE' },
        noEchoAttributeNames: ['SecretAccessKey'],
        logicalId,
      })
    );
    mockProvider.update.mockImplementation((_l: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
    );
    const rotated = { ...KEY_PROPS, Serial: 2 };
    const readerUpdate = (
      id: string,
      type: string,
      props: Record<string, unknown>,
      current: Record<string, unknown>,
      path: string
    ): [string, ResourceChange] => [
      id,
      {
        logicalId: id,
        changeType: 'UPDATE',
        resourceType: type,
        desiredProperties: props,
        currentProperties: current,
        propertyChanges: [
          { path, oldValue: SECRET_MASK, newValue: props[path], requiresReplacement: false },
        ],
      },
    ];
    mockDiffCalculator['calculateDiff']!.mockResolvedValue(
      new Map<string, ResourceChange>([
        [
          'Key',
          {
            logicalId: 'Key',
            changeType: 'UPDATE',
            resourceType: 'AWS::IAM::AccessKey',
            desiredProperties: rotated,
            currentProperties: KEY_PROPS,
            propertyChanges: [
              { path: 'Serial', oldValue: undefined, newValue: 2, requiresReplacement: true },
            ],
          },
        ],
        readerUpdate(
          'Secret',
          'AWS::SecretsManager::Secret',
          SECRET_PROPS,
          { Name: 'k', SecretString: SECRET_MASK, Description: SECRET_MASK },
          'SecretString'
        ),
        readerUpdate(
          'Param',
          'AWS::SSM::Parameter',
          PARAM_PROPS,
          { Name: '/app/k', Type: 'String', Value: SECRET_MASK },
          'Value'
        ),
      ])
    );

    await makeEngine().deploy(STACK, {
      Resources: {
        Key: { Type: 'AWS::IAM::AccessKey', Properties: rotated },
        Secret: secretDef,
        Param: paramDef,
      },
    });

    // New key created.
    expect(mockProvider.create.mock.calls.map((c) => c[0])).toEqual(['Key']);
    // Readers updated with the NEW secret.
    const sentTo = (id: string): Record<string, unknown> =>
      mockProvider.update.mock.calls.find((c) => c[0] === id)![3] as Record<string, unknown>;
    expect(sentTo('Secret')['SecretString']).toBe(NEW_SECRET);
    expect(sentTo('Secret')['Description']).toBe(`k=${NEW_SECRET}`);
    expect(sentTo('Param')['Value']).toBe(NEW_SECRET);
    // Old key deleted, after the readers moved off it.
    const deletes = mockProvider.delete.mock.calls.filter((c) => c[0] === 'Key');
    expect(deletes.map((c) => c[1])).toEqual(['AKIAEXAMPLE']);
    const deleteOrder = mockProvider.delete.mock.invocationCallOrder[
      mockProvider.delete.mock.calls.indexOf(deletes[0]!)
    ]!;
    for (const order of mockProvider.update.mock.invocationCallOrder) {
      expect(order).toBeLessThan(deleteOrder);
    }
    // State masked throughout, and the record points at the new key.
    for (const state of allSaves()) {
      expect(JSON.stringify(state)).not.toContain(NEW_SECRET);
      expect(JSON.stringify(state)).not.toContain(SECRET);
    }
    const key = savedState().resources['Key']!;
    expect(key.physicalId).toBe('AKIANEWEXAMPLE');
    expect(key.attributes?.['SecretAccessKey']).toBe(SECRET_MASK);
    expect(savedState().resources['Secret']!.properties['SecretString']).toBe(SECRET_MASK);
    expect(savedState().resources['Param']!.properties['Value']).toBe(SECRET_MASK);
  });
});
