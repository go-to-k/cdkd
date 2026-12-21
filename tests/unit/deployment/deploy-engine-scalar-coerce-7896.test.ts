/**
 * go-to-k/cdkd#7896: the deploy sends every resolved scalar in its schema's
 * type, on the CREATE path and on the UPDATE path whose bag every replacement
 * route provisions from, records the converted bag in state, and refuses an
 * unconvertible value before the provider runs.
 *
 * Driven through `executeDeployment` with a recording provider, so each case
 * reads what the PROVIDER received and what the SAVE wrote, not what the
 * helper returns. The resolver is the identity: a resolved value is the
 * template's literal here, which is the shape a `Ref` to a parameter yields.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { executeDeployment } from '../../../src/deployment/deploy-engine/execute.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', async () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    // The identity, except for the secret reference below, which it resolves
    // as the real resolver does: the plaintext returned, the pair recorded.
    resolve: vi.fn().mockImplementation((value: unknown, context?: { recordedSecretValues?: Map<string, string> }) => {
      const bag = value as Record<string, unknown> | undefined;
      // A `Ref` to the `Number` parameter `Code`, resolved as the real
      // resolver does: to the parsed number.
      if (bag?.['AlarmDescription'] !== undefined && JSON.stringify(bag['AlarmDescription']) === '{"Ref":"Code"}') {
        return Promise.resolve({ ...bag, AlarmDescription: 7 });
      }
      if (bag?.['EvaluationPeriods'] !== SECRET_REF) return Promise.resolve(value);
      context?.recordedSecretValues?.set(SECRET_PLAINTEXT, SECRET_REF);
      return Promise.resolve({ ...bag, EvaluationPeriods: SECRET_PLAINTEXT });
    }),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

const ALARM = 'AWS::CloudWatch::Alarm';
const SECRET_REF = '{{resolve:secretsmanager:periods:SecretString:n}}';
const SECRET_PLAINTEXT = '54321';
const NO_SOURCE = { template: undefined, desiredProps: {} };
/** As a raw template may spell them: every scalar in the wrong JSON type. */
const MISTYPED = {
  AlarmName: 'a1',
  AlarmDescription: 123,
  EvaluationPeriods: '2',
  Threshold: '5.5',
  ActionsEnabled: 'FALSE',
  Dimensions: [{ Name: 'QueueName', Value: 42 }],
};
const SENT = {
  AlarmName: 'a1',
  AlarmDescription: '123',
  EvaluationPeriods: 2,
  Threshold: 5.5,
  ActionsEnabled: false,
  Dimensions: [{ Name: 'QueueName', Value: '42' }],
};

describe('the deploy sends and records schema-typed scalars (go-to-k/cdkd#7896)', () => {
  let provider: ResourceProvider;
  let saveState: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    provider = {
      create: vi.fn(async () => ({ physicalId: 'a2', attributes: {} })),
      update: vi.fn(async () => ({ physicalId: 'a1', wasReplaced: false, attributes: {} })),
      delete: vi.fn(async () => undefined),
      getAttribute: vi.fn(),
      disableOuterRetry: true,
    } as unknown as ResourceProvider;
    saveState = vi.fn().mockResolvedValue('etag');
  });

  function makeEngine(extraOptions: Record<string, unknown> = {}): InstanceType<typeof DeployEngine> {
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    };
    return new DeployEngine(
      {
        getState: vi.fn(),
        saveState,
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        saveRollbackJournal: vi.fn().mockResolvedValue(undefined),
        deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
      } as unknown as never,
      {} as unknown as never,
      { getDirectDependencies: () => [] } as unknown as never,
      {} as unknown as never,
      registry as unknown as never,
      { concurrency: 1, noRollback: true, ...extraOptions } as never,
      'us-east-1'
    );
  }

  async function run(
    desired: Record<string, unknown>,
    change: Omit<ResourceChange, 'logicalId' | 'resourceType' | 'desiredProperties'>,
    recorded?: Record<string, unknown>,
    provisionedBy: 'sdk' | 'cc-api' = 'sdk',
    engineOptions: Record<string, unknown> = {}
  ): Promise<void> {
    const template = {
      Parameters: { Code: { Type: 'Number' } },
      Resources: { A: { Type: ALARM, Properties: desired } },
    } as unknown as CloudFormationTemplate;
    const currentState = {
      version: 12,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources: recorded
        ? {
            A: {
              physicalId: 'a1',
              resourceType: ALARM,
              properties: recorded,
              attributes: {},
              dependencies: [],
              provisionedBy,
            } as ResourceState,
          }
        : {},
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const changes = new Map<string, ResourceChange>([
      [
        'A',
        {
          logicalId: 'A',
          resourceType: ALARM,
          desiredProperties: desired,
          ...change,
        } as unknown as ResourceChange,
      ],
    ]);
    await executeDeployment(
      makeEngine(engineOptions),
      template,
      currentState,
      changes,
      {} as never,
      [['A']],
      'MyStack',
      template,
      undefined,
      undefined,
      'etag-0'
    );
  }

  const lastSavedRecord = (): ResourceState | undefined => {
    const calls = saveState.mock.calls;
    for (let i = calls.length - 1; i >= 0; i--) {
      const state = calls[i]!.find(
        (arg: unknown) => typeof arg === 'object' && arg !== null && 'resources' in arg
      ) as StackState | undefined;
      if (state?.resources?.['A']) return state.resources['A'];
    }
    return undefined;
  };

  it('CREATE: the provider gets, and state records, the converted bag', async () => {
    await run(MISTYPED, { changeType: 'CREATE' });
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(vi.mocked(provider.create).mock.calls[0]![2]).toEqual(SENT);
    expect(lastSavedRecord()?.properties).toEqual(SENT);
  });

  // The engine's own wiring of the parameter text: the template and the
  // supplied parameters reach the conversion at the CREATE site.
  it("CREATE: a Ref to a Number parameter on a string member is sent as the supplied text", async () => {
    await run(
      { ...MISTYPED, AlarmDescription: { Ref: 'Code' } },
      { changeType: 'CREATE' },
      undefined,
      'sdk',
      { parameters: { Code: '007' } }
    );
    expect((vi.mocked(provider.create).mock.calls[0]![2] as Record<string, unknown>)['AlarmDescription']).toBe('007');
    expect(lastSavedRecord()?.properties?.['AlarmDescription']).toBe('007');
  });

  it("UPDATE: the same, at the update site", async () => {
    await run(
      { ...MISTYPED, AlarmDescription: { Ref: 'Code' } },
      {
        changeType: 'UPDATE',
        currentProperties: { ...SENT, AlarmDescription: 'old' },
        propertyChanges: [{ path: 'AlarmDescription', oldValue: 'old', newValue: 7 }],
      } as never,
      { ...SENT, AlarmDescription: 'old' },
      'sdk',
      { parameters: { Code: '007' } }
    );
    expect((vi.mocked(provider.update).mock.calls[0]![3] as Record<string, unknown>)['AlarmDescription']).toBe('007');
  });

  it('UPDATE in place: the provider gets the converted desired bag', async () => {
    await run(
      MISTYPED,
      {
        changeType: 'UPDATE',
        currentProperties: { ...SENT, AlarmDescription: 'old' },
        propertyChanges: [{ path: 'AlarmDescription', oldValue: 'old', newValue: 123 }],
      } as never,
      { ...SENT, AlarmDescription: 'old' }
    );
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(vi.mocked(provider.update).mock.calls[0]![3]).toEqual(SENT);
    expect(lastSavedRecord()?.properties).toEqual(SENT);
  });

  it('UPDATE by replacement: the new resource is created from the converted bag', async () => {
    const recorded = { ...SENT, AlarmName: 'a0' };
    await run(
      MISTYPED,
      {
        changeType: 'UPDATE',
        currentProperties: recorded,
        propertyChanges: [
          { path: 'AlarmName', oldValue: 'a0', newValue: 'a1', requiresReplacement: true },
        ],
      } as never,
      recorded
    );
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(vi.mocked(provider.create).mock.calls[0]![2]).toEqual(SENT);
  });

  // A record an older cdkd wrote as the template spelled it (or as an
  // `Fn::GetAtt` served it: an RDS `Endpoint.Port` is the string "3306") is the
  // same value as the converted template. A row the diff sends here for an
  // attribute alone must take the state-only path, never call the provider:
  // an SG ingress update over an unchanged port revokes and re-adds the rule.
  it('an attribute-only change over a record spelled as the template was: no provider call', async () => {
    const recorded = { ...SENT, EvaluationPeriods: '2', Threshold: '5.5', ActionsEnabled: 'false' };
    await run(
      MISTYPED,
      {
        changeType: 'UPDATE',
        currentProperties: recorded,
        propertyChanges: [],
        attributeChanges: [{ attribute: 'DeletionPolicy', oldValue: undefined, newValue: 'Retain' }],
      } as never,
      recorded
    );
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.create).not.toHaveBeenCalled();
  });

  it('...and so for a Cloud Control record, whose arm skips the SDK narrowing', async () => {
    const recorded = { ...SENT, EvaluationPeriods: '2', Threshold: '5.5', ActionsEnabled: 'false' };
    await run(
      MISTYPED,
      {
        changeType: 'UPDATE',
        currentProperties: recorded,
        propertyChanges: [],
        attributeChanges: [{ attribute: 'DeletionPolicy', oldValue: undefined, newValue: 'Retain' }],
      } as never,
      recorded,
      'cc-api'
    );
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.create).not.toHaveBeenCalled();
  });

  it('the #2790 refusal reads the record converted, as the diff compared it', async () => {
    // The record holds 5 where the schema says string and names the key as a
    // create-only drop no flag accepts now; the template asks for "5". Both
    // read "5", the unchanged-template case: the diff plans the replacement,
    // so the refusal must fire, not let a replacement run with no opt-in.
    const TYPE = 'AWS::S3Tables::Table';
    const KEY = 'StorageClassConfiguration';
    const base = {
      TableBucketARN: 'arn:aws:s3tables:us-east-1:123456789012:bucket/b',
      Namespace: 'ns',
      TableName: 't',
      OpenTableFormat: 'ICEBERG',
    };
    const desired = { ...base, [KEY]: { StorageClass: '5' } };
    const recorded = { ...base, [KEY]: { StorageClass: 5 } };
    const template = {
      Resources: { T: { Type: TYPE, Properties: desired } },
    } as unknown as CloudFormationTemplate;
    const currentState = {
      version: 12,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources: {
        T: {
          physicalId: 'ns|t',
          resourceType: TYPE,
          properties: recorded,
          attributes: {},
          dependencies: [],
          provisionedBy: 'sdk',
          acceptedCreateOnlyDrops: [KEY],
        } as ResourceState,
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const changes = new Map<string, ResourceChange>([
      [
        'T',
        {
          logicalId: 'T',
          resourceType: TYPE,
          changeType: 'UPDATE',
          currentProperties: recorded,
          desiredProperties: desired,
          propertyChanges: [
            { path: KEY, oldValue: undefined, newValue: desired[KEY], requiresReplacement: true },
          ],
        } as unknown as ResourceChange,
      ],
    ]);
    await expect(
      executeDeployment(
        makeEngine(),
        template,
        currentState,
        changes,
        {} as never,
        [['T']],
        'MyStack',
        template,
        undefined,
        undefined,
        'etag-0'
      )
    ).rejects.toThrow();
    expect(provider.create).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
    const { getLogger } = await import('../../../src/utils/logger.js');
    const logged = vi
      .mocked(getLogger().error)
      .mock.calls.map((c) => c.join(' '))
      .join('\n');
    // The #2790 refusal itself, not the stateful guard behind it.
    expect(logged).toContain(`${KEY} is create-only, and the state record holds it`);
  });

  // The engine's own wiring of the secret skip: the resolution records the
  // pair in the context, and the conversion must read THAT corpus, or the
  // plaintext becomes the number 54321 the state redaction cannot find.
  it('CREATE and UPDATE leave a secret-served value as resolved; others still convert', async () => {
    const desired = { ...MISTYPED, EvaluationPeriods: SECRET_REF };
    await run(desired, { changeType: 'CREATE' });
    const created = vi.mocked(provider.create).mock.calls[0]![2] as Record<string, unknown>;
    expect(created['EvaluationPeriods']).toBe(SECRET_PLAINTEXT);
    expect(created['Threshold']).toBe(5.5);
    expect(lastSavedRecord()?.properties?.['EvaluationPeriods']).not.toBe(Number(SECRET_PLAINTEXT));
    expect(JSON.stringify(lastSavedRecord()?.properties)).not.toContain(SECRET_PLAINTEXT);

    await run(
      desired,
      {
        changeType: 'UPDATE',
        currentProperties: { ...SENT, AlarmDescription: 'old' },
        propertyChanges: [{ path: 'AlarmDescription', oldValue: 'old', newValue: 123 }],
      } as never,
      { ...SENT, AlarmDescription: 'old' }
    );
    const updated = vi.mocked(provider.update).mock.calls[0]![3] as Record<string, unknown>;
    expect(updated['EvaluationPeriods']).toBe(SECRET_PLAINTEXT);
    expect(updated['AlarmDescription']).toBe('123');
    expect(JSON.stringify(lastSavedRecord()?.properties)).not.toContain(SECRET_PLAINTEXT);
  });

  // go-to-k/cdkd#8016: the PREVIOUS bag the in-place update hands the
  // provider is converted too (a record an older cdkd wrote as `'True'`),
  // while a value the resolution's recorded secret served stays as resolved.
  it('UPDATE in place: the provider gets the converted previous bag, a secret left alone', async () => {
    const desired = { ...MISTYPED, EvaluationPeriods: SECRET_REF };
    const recorded = { ...SENT, AlarmDescription: 'old', ActionsEnabled: 'True', EvaluationPeriods: SECRET_PLAINTEXT };
    await run(
      desired,
      {
        changeType: 'UPDATE',
        currentProperties: recorded,
        propertyChanges: [{ path: 'AlarmDescription', oldValue: 'old', newValue: 123 }],
      } as never,
      recorded
    );
    const previous = vi.mocked(provider.update).mock.calls[0]![4] as Record<string, unknown>;
    expect(previous['ActionsEnabled']).toBe(true);
    expect(previous['EvaluationPeriods']).toBe(SECRET_PLAINTEXT);
  });

  it('refuses an unconvertible value before the provider runs, value withheld', async () => {
    const bad = { ...MISTYPED, EvaluationPeriods: 'two-secret' };
    await expect(run(bad, { changeType: 'CREATE' })).rejects.toThrow();
    expect(provider.create).not.toHaveBeenCalled();
    const { getLogger } = await import('../../../src/utils/logger.js');
    const logged = vi
      .mocked(getLogger().error)
      .mock.calls.map((c) => c.join(' '))
      .join('\n');
    expect(logged).toContain('#/EvaluationPeriods: expected type: Integer, found: String');
    expect(logged).not.toContain('two-secret');
  });
});

/**
 * Coverage of every provisioning route rests on ONE conversion point per
 * resolution of a resource's desired bag. A new `resolver.resolve(desiredProps`
 * site in the engine would provision a bag the conversion never saw: this
 * fails on it until it goes through `coerceResolvedProperties` too.
 */
describe('every resolution of a desired bag is converted', () => {
  it('each engine site resolving desiredProps feeds coerceResolvedProperties', () => {
    const root = join(process.cwd(), 'src/deployment');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (name.endsWith('.ts')) files.push(path);
      }
    };
    walk(root);
    const sites: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      // Whitespace-tolerant: a formatter may break the call across lines.
      const re = /resolver\.resolve\(\s*desiredProps\b/g;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        const before = text.slice(Math.max(0, m.index - 300), m.index);
        sites.push(`${file.slice(root.length + 1)}:${/coerceResolvedProperties\(/.test(before)}`);
      }
    }
    // Floor: the create and the update resolution.
    expect(sites.sort()).toEqual([
      'deploy-engine/create.ts:true',
      'deploy-engine/update/resolve-inputs.ts:true',
    ]);
  });
});

/**
 * A key a secret served stays as resolved: the state redaction finds a secret
 * by its TEXT, so a secret `"5432"` converted to the number 5432 would be
 * persisted in the clear.
 */
describe('coerceResolvedProperties leaves a secret-served key alone', () => {
  it('converts every other key, never the one holding a recorded secret', async () => {
    const { coerceResolvedProperties } = await import(
      '../../../src/deployment/deploy-engine/coerce-resolved.js'
    );
    const engine = {
      secretsRun: { fingerprintNoEchoValues: undefined },
      options: {},
      logger: { debug: vi.fn() },
      noEchoRun: { noEchoConditions: undefined },
    };
    const secrets = new Map([['54321', '{{resolve:secretsmanager:db:SecretString:periods}}']]);
    const out = await coerceResolvedProperties(
      engine as never,
      'A',
      ALARM,
      { EvaluationPeriods: '54321', Threshold: '5.5', AlarmName: 'a' },
      secrets,
      NO_SOURCE
    );
    expect(out).toEqual({ EvaluationPeriods: '54321', Threshold: 5.5, AlarmName: 'a' });
    // ...and with no secret in the corpus the same key IS converted.
    const plain = await coerceResolvedProperties(
      engine as never,
      'A',
      ALARM,
      { EvaluationPeriods: '54321' },
      new Map(),
      NO_SOURCE
    );
    expect(plain).toEqual({ EvaluationPeriods: 54321 });
  });

  // The engine's two other corpora: a `NoEcho` parameter's value (a log-only
  // needle of the run's `fingerprintNoEchoValues`) and a nested child's
  // inherited secrets. Each holds "0042" on an integer member.
  it.each([
    ['a NoEcho parameter value', 'fingerprintNoEchoValues'],
    ['a Fn::Split piece of a NoEcho value', 'noEchoSplitPieces'],
    ['a nested child inherited secret', 'inheritedSecrets'],
  ] as const)('leaves %s unconverted', async (_what, corpus) => {
    const { coerceResolvedProperties } = await import(
      '../../../src/deployment/deploy-engine/coerce-resolved.js'
    );
    const { recordLogOnlyParameterValue } = await import(
      '../../../src/deployment/secret-redaction.js'
    );
    const bag = new Map<string, string>();
    recordLogOnlyParameterValue(bag, '0042');
    const engine = {
      secretsRun: {
        fingerprintNoEchoValues: corpus === 'fingerprintNoEchoValues' ? bag : undefined,
        noEchoSplitPieces: corpus === 'noEchoSplitPieces' ? bag : undefined,
      },
      options: corpus === 'inheritedSecrets' ? { inheritedSecrets: bag } : {},
      logger: { debug: vi.fn() },
      noEchoRun: { noEchoConditions: undefined },
    };
    const out = await coerceResolvedProperties(
      engine as never,
      'A',
      ALARM,
      { EvaluationPeriods: '0042', Threshold: '5.5' },
      new Map(),
      NO_SOURCE
    );
    expect(out).toEqual({ EvaluationPeriods: '0042', Threshold: 5.5 });
  });

  it("sends a Number parameter's text on a string member (Ref resolves to the parsed number)", async () => {
    const { coerceResolvedProperties } = await import(
      '../../../src/deployment/deploy-engine/coerce-resolved.js'
    );
    const engine = {
      secretsRun: { fingerprintNoEchoValues: undefined },
      options: { parameters: { Code: '007' } },
      logger: { debug: vi.fn() },
      noEchoRun: { noEchoConditions: undefined },
    };
    const out = await coerceResolvedProperties(
      engine as never,
      'A',
      ALARM,
      { AlarmDescription: 7, EvaluationPeriods: 7 },
      new Map(),
      {
        template: {
          Parameters: { Code: { Type: 'Number' } },
          Resources: {},
        } as never,
        desiredProps: { AlarmDescription: { Ref: 'Code' }, EvaluationPeriods: { Ref: 'Code' } },
      }
    );
    expect(out).toEqual({ AlarmDescription: '007', EvaluationPeriods: 7 });
  });
});

describe('the deploy skip corpus holds a NoEcho value split by a literal Fn::Split', () => {
  it('noEchoValueAndSplitPieceBag records the whole value and each piece', async () => {
    const { noEchoValueAndSplitPieceBag } = await import(
      '../../../src/deployment/deploy-engine/masking.js'
    );
    const { possiblyMaskedKeys } = await import(
      '../../../src/deployment/masked-property-fingerprints.js'
    );
    const template = {
      Parameters: { Pair: { Type: 'String', NoEcho: true } },
      Resources: {
        A: {
          Type: ALARM,
          Properties: {
            EvaluationPeriods: { 'Fn::Select': [0, { 'Fn::Split': [',', { Ref: 'Pair' }] }] },
          },
        },
      },
    };
    const bag = noEchoValueAndSplitPieceBag(template as never, { Pair: '0042,xyz' });
    // The piece the template selects is a key the conversion leaves alone.
    expect(possiblyMaskedKeys({ EvaluationPeriods: '0042' }, [bag])).toEqual(['EvaluationPeriods']);
  });

  it('the deploy sets it beside the fingerprint corpus', () => {
    const text = readFileSync(
      join(process.cwd(), 'src/deployment/deploy-engine/deploy-flow/parameters.ts'),
      'utf8'
    );
    expect(text).toMatch(
      /engine\.secretsRun\.noEchoSplitPieces = noEchoValueAndSplitPieceBag\(template, parameterValues\);/
    );
  });
});

