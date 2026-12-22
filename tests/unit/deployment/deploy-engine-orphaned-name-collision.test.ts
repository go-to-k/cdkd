import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import { withStackScope, generateResourceName } from '../../../src/provisioning/resource-name.js';
import { markAuxiliaryFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ChangeType, ResourceChange } from '../../../src/types/state.js';
import { awsSdkError } from '../_aws-sdk-error.js';
import { PASTE_PAYLOADS, spansThatRun, withPasteDir } from '../utils/paste-harness.js';

const { loggerFns } = vi.hoisted(() => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => fns,
  };
  return { loggerFns: fns };
});

vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => loggerFns }));

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((value: unknown) => Promise.resolve(value)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

describe('plain-CREATE collision on a cdkd-derived name (#2902)', () => {
  const TYPE = 'AWS::Pipes::Pipe';
  const STACK = 'MyStack';
  const LOGICAL = 'Pipe';

  let provider: ResourceProvider;
  let createError: Error;
  let providerHasImport: boolean;
  let desired: Record<string, unknown>;
  let preferSdkRoute: string[];

  // The error's logical id must match the one `attempt()` uses: name-collision classification is
  // anchored on it.
  const collisionError = (physicalId: string | undefined, logicalId: string = LOGICAL) =>
    new ProvisioningError(
      `Failed to create IAM role ${logicalId}: Role with name ${physicalId ?? '?'} already exists.`,
      TYPE,
      logicalId,
      physicalId,
      awsSdkError(
        `Role with name ${physicalId ?? '?'} already exists.`,
        'EntityAlreadyExistsException'
      )
    );

  beforeEach(() => {
    vi.clearAllMocks();
    providerHasImport = true;
    desired = { Source: 'arn:b' };
    preferSdkRoute = [];
    createError = collisionError(`${STACK}-${LOGICAL}`);
    provider = {
      create: vi.fn().mockImplementation(async () => {
        throw createError;
      }),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    };
  });

  function makeEngine(): InstanceType<typeof DeployEngine> {
    const providerForRegistry = (): ResourceProvider =>
      providerHasImport
        ? ({ ...provider, import: vi.fn() } as unknown as ResourceProvider)
        : provider;
    const mockProviderRegistry = {
      getProvider: vi.fn().mockImplementation(providerForRegistry),
      getProviderFor: vi
        .fn()
        .mockImplementation((input: { properties?: Record<string, unknown> }) =>
          input.properties?.['CcOnly'] !== undefined
            ? {
                provider: { ...provider, import: vi.fn() },
                provisionedBy: 'cc-api' as const,
                ccRouteReason: { properties: ['CcOnly'] },
              }
            : { provider: providerForRegistry(), provisionedBy: 'sdk' as const }
        ),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      getAllowedUnsupportedProperties: () => new Set(preferSdkRoute),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    return new DeployEngine(
      { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag-2') } as unknown as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as unknown as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as unknown as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(new Map<string, ResourceChange>()),
        hasChanges: vi.fn().mockReturnValue(false),
        filterByType: vi.fn().mockReturnValue([]),
      } as unknown as never,
      mockProviderRegistry as unknown as never,
      {},
      'us-east-1'
    );
  }

  /**
   * Must run inside `withStackScope`, or `looksLikeCdkdGeneratedName` can't resolve and every
   * negative case passes vacuously.
   */
  async function attempt(
    changeType: ChangeType = 'CREATE',
    stackName: string = STACK,
    physicalIdOverride?: string,
    logicalIdOverride?: string,
    stackInstanceId?: string
  ): Promise<string[]> {
    const id = logicalIdOverride ?? LOGICAL;
    if (physicalIdOverride !== undefined || logicalIdOverride !== undefined) {
      createError = collisionError(physicalIdOverride ?? `${STACK}-${LOGICAL}`, id);
    }
    const engine = makeEngine();
    const change: ResourceChange = {
      logicalId: id,
      changeType,
      resourceType: TYPE,
      desiredProperties: desired,
      propertyChanges: [],
      ...(changeType === 'CREATE' ? {} : { currentProperties: { Source: 'arn:a' } }),
    } as ResourceChange;
    const template: CloudFormationTemplate = {
      Resources: { [id]: { Type: TYPE, Properties: desired } },
    };
    await withStackScope({ stackName: stackName, stackInstanceId, nameGenerations: new Map() }, () =>
      provisionResource(engine, id, change, {}, stackName, template).then(
        () => {
          throw new Error('expected the create to fail');
        },
        () => undefined
      )
    );
    return loggerFns.error.mock.calls.map((c: unknown[]) => String(c[0]));
  }

  const adviceIn = (lines: string[]): string | undefined =>
    lines.find((l) => l.includes('is one cdkd DERIVED from'));
  const replayAdviceIn = (lines: string[]): string | undefined =>
    lines.find((l) => l.includes('resource THIS create made'));

  it('names the collision as cdkd’s own orphan and gives an import command', async () => {
    const advice = adviceIn(await attempt());

    expect(advice).toBeDefined();
    expect(advice).toContain(`${STACK}-${LOGICAL}`);
    expect(advice).toContain('DeletionPolicy: Retain');
    expect(advice).toContain(`cdkd import ${STACK} --resource '${LOGICAL}=${STACK}-${LOGICAL}'`);
  });

  it('also names a v13 suffixed name as cdkd’s own orphan', async () => {
    const ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
    const suffixedName = withStackScope({ stackName: STACK, stackInstanceId: ID, nameGenerations: new Map() }, () =>
      generateResourceName(LOGICAL, { maxLength: 64 })
    );
    const advice = adviceIn(await attempt('CREATE', STACK, suffixedName, undefined, ID));

    expect(advice).toBeDefined();
    expect(advice).toContain(suffixedName);
  });

  it('names CloudFormation as the DIFFERENCE, not as doing the same thing', async () => {
    const advice = adviceIn(await attempt());

    expect(advice).toBeDefined();
    expect(advice).toContain('what differs is the name');
    expect(advice).toContain('CloudFormation would generate a fresh one');
    expect(advice).not.toContain('CloudFormation does the same');
  });

  it('leaves the raw AWS sentence intact on its own line', async () => {
    const lines = await attempt();
    expect(lines.some((l) => l.includes('already exists.') && !l.includes('cdkd DERIVED'))).toBe(
      true
    );
  });

  it('says nothing for a name the TEMPLATE supplied', async () => {
    createError = collisionError('a-name-the-user-chose');
    expect(adviceIn(await attempt())).toBeUndefined();
  });

  it('says nothing when the failure is not a name collision', async () => {
    // The message must be non-retryable: a retryable one spends real backoff and times the test
    // out.
    createError = new ProvisioningError(
      `Failed to create ${LOGICAL}: Member must satisfy constraint: [Source is required]`,
      TYPE,
      LOGICAL,
      `${STACK}-${LOGICAL}`
    );
    expect(adviceIn(await attempt())).toBeUndefined();
  });

  it('gives the REPLAY diagnosis after an auxiliary failure (#3972, #3984)', async () => {
    const collision = createError;
    let calls = 0;
    provider.create = vi.fn().mockImplementation(async () => {
      if (calls++ > 0) throw collision;
      throw markAuxiliaryFailure(
        new ProvisioningError(
          `Failed to create ${LOGICAL}: Rate exceeded`,
          TYPE,
          LOGICAL,
          `${STACK}-${LOGICAL}`,
          awsSdkError('Rate exceeded', 'ThrottlingException')
        ),
        LOGICAL
      );
    });
    const lines = await attempt();

    expect(calls).toBe(2);
    expect(adviceIn(lines)).toBeUndefined();
    expect(replayAdviceIn(lines)).toBeDefined();
    expect(provider.delete).not.toHaveBeenCalled();
  });

  it('says nothing, and prints no `undefined`, when the error carries no id', async () => {
    createError = collisionError(undefined);
    const lines = await attempt();

    expect(adviceIn(lines)).toBeUndefined();
    expect(lines.some((l) => l.includes('undefined'))).toBe(false);
  });

  it('leaves a REPLACEMENT collision to its own RENAME advice', async () => {
    // Needs a real state record to reach the replacement path, and a nameless Lambda so the old
    // holder's generated name is provable.
    const REPLACED_TYPE = 'AWS::Lambda::Function';
    const engine = makeEngine();
    const change: ResourceChange = {
      logicalId: LOGICAL,
      changeType: 'UPDATE',
      resourceType: REPLACED_TYPE,
      currentProperties: { Source: 'arn:a' },
      desiredProperties: { Source: 'arn:b' },
      propertyChanges: [
        { path: 'Source', oldValue: 'arn:a', newValue: 'arn:b', requiresReplacement: true },
      ],
    };
    const stateResources = {
      [LOGICAL]: {
        physicalId: `${STACK}-${LOGICAL}`,
        resourceType: REPLACED_TYPE,
        properties: { Source: 'arn:a' },
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk' as const,
      },
    };
    const template: CloudFormationTemplate = {
      Resources: { [LOGICAL]: { Type: REPLACED_TYPE, Properties: { Source: 'arn:b' } } },
    };
    await withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () =>
      provisionResource(engine, LOGICAL, change, stateResources, STACK, template).then(
        () => {
          throw new Error('expected the replacement collision refusal');
        },
        () => undefined
      )
    );
    const lines = loggerFns.error.mock.calls.map((c: unknown[]) => String(c[0]));

    expect(lines.some((l) => l.includes('requires replacement'))).toBe(true);
    expect(lines.some((l) => l.includes('rename the CONSTRUCT'))).toBe(true);
    expect(adviceIn(lines)).toBeUndefined();
    expect(lines.some((l) => l.includes('cdkd import'))).toBe(false);
  });

  it('fires for the TRUNCATED name form the issue actually reported', async () => {
    const truncated = `${STACK.slice(0, 12).toLowerCase()}-19184149`;
    createError = collisionError(truncated);
    const advice = adviceIn(await attempt());

    expect(advice).toBeDefined();
    expect(advice).toContain(truncated);
  });

  it('HOLES a name carrying shell metacharacters in the pasteable command (go-to-k/cdkd#4205)', async () => {
    // Use `$()`, not `$(id)`: added letters change the alphanumeric skeleton and the
    // generated-name guard refuses first.
    const hostile = `${STACK}-${LOGICAL}$()`;
    createError = collisionError(hostile);
    const advice = adviceIn(await attempt());

    expect(advice).toBeDefined();
    expect(advice!.split('\n').at(-1)).toBe(
      `Adopt with: cdkd import ${STACK} --resource '<logicalId=physicalId>'`
    );
    expect(advice).not.toContain(`'${LOGICAL}=${hostile}'`);
    expect(advice).toContain('the name AWS reports as taken (a name that cannot be shown safely here)');
    expect(advice).toContain('delete it in AWS');
    expect(advice).not.toContain('$()');
    expect(advice).toContain('prints a quoted hole in place of a value cdkd will not name');
  });

  it('describes a non-inert LOGICAL id in the prose, and holes the pair (go-to-k/cdkd#4205)', async () => {
    const id = `${LOGICAL}$()`;
    const advice = adviceIn(await attempt('CREATE', STACK, `${STACK}-${LOGICAL}`, id));
    expect(advice).toBeDefined();
    expect(advice).toMatch(/^A resource whose logical id cannot be shown safely here: the name AWS/);
    expect(advice).not.toContain('$()');
    expect(advice!.split('\n').at(-1)).toBe(
      `Adopt with: cdkd import ${STACK} --resource '<logicalId=physicalId>'`
    );
  });

  it('names clean values in the prose and prints no hole note', async () => {
    const advice = adviceIn(await attempt());
    expect(advice).toMatch(new RegExp(`^${LOGICAL}: the name AWS reports as taken \\(${STACK}-${LOGICAL}\\)`));
    expect(advice).toContain(`delete ${STACK}-${LOGICAL} in AWS`);
    expect(advice).not.toContain('quoted hole');
  });

  it('holes a payload STACK name, and no pasted span runs (go-to-k/cdkd#4205)', async () => {
    const messages: Array<[string, string]> = [];
    for (const { label, value } of PASTE_PAYLOADS) {
      loggerFns.error.mockClear();
      const skeleton = value.replace(/[^A-Za-z0-9]/g, '');
      const advice = adviceIn(await attempt('CREATE', value, `${skeleton}-${LOGICAL}`));
      expect(advice, label).toBeDefined();
      expect(advice!.split('\n').at(-1), label).toBe(
        `Adopt with: cdkd import '<stack>' --resource '${LOGICAL}=${skeleton}-${LOGICAL}'`
      );
      expect(advice, label).toContain('prints a quoted hole in place of a value cdkd will not name');
      messages.push([label, advice!]);
    }
    withPasteDir((dir) => {
      for (const [label, message] of messages) expect(spansThatRun(message, dir), label).toEqual([]);
    });
  }, 120_000);

  it('withholds the command when sanitising CHANGES the name', async () => {
    createError = collisionError(`${STACK}-${LOGICAL}\u0007`);
    const advice = adviceIn(await attempt());

    expect(advice).toBeDefined();
    expect(advice).not.toContain('--resource');
    expect(advice).not.toContain('\u0007');
  });

  it('withholds the command when sanitising changes the LOGICAL id', async () => {
    const advice = adviceIn(
      await attempt('CREATE', STACK, `${STACK}-${LOGICAL}`, `${LOGICAL}\u0007`)
    );

    expect(advice).toBeDefined();
    expect(advice).not.toContain('--resource');
  });

  it('withholds the command when sanitising changes the STACK name', async () => {
    // Keep the physical id clean so only the stack-name comparison can refuse.
    const advice = adviceIn(await attempt('CREATE', `${STACK}\u0007`, `${STACK}-${LOGICAL}`));

    expect(advice).toBeDefined();
    expect(advice).not.toContain('--resource');
  });

  it('takes the delete-only arm inside a nested-stack child', async () => {
    const nested = `Parent~${STACK}`;
    createError = collisionError(`${nested}-${LOGICAL}`);
    const advice = adviceIn(await attempt('CREATE', nested));

    expect(advice).toBeDefined();
    // Assert on `--resource`, not `cdkd import`: this arm's prose mentions `cdkd import` while
    // withholding the command.
    expect(advice).not.toContain('--resource');
  });

  it('tells the reader to confirm ownership before adopting', async () => {
    const advice = adviceIn(await attempt());

    expect(advice).toContain('CONFIRM IT IS YOURS FIRST');
    expect(advice).toContain('another account');
  });

  it('does not offer import for a type whose provider cannot import', async () => {
    providerHasImport = false;
    const advice = adviceIn(await attempt());

    expect(advice).toBeDefined();
    expect(advice).toContain('implements no import');
    expect(advice).not.toContain('--resource');
  });

  it('offers import when the template routes to Cloud Control, whose import adopts the id', async () => {
    providerHasImport = false;
    desired = { Source: 'arn:b', CcOnly: 'x' };
    const advice = adviceIn(await attempt());

    expect(advice).toBeDefined();
    expect(advice).not.toContain('implements no import');
    expect(advice!.split('\n').at(-1)).toBe(
      `Adopt with: cdkd import ${STACK} --resource '${LOGICAL}=${STACK}-${LOGICAL}'`
    );
  });

  it("carries the deploy's --prefer-sdk-route into the advised import", async () => {
    preferSdkRoute = ['AWS::Pipes::Pipe:CcOnly'];
    desired = { Source: 'arn:b', CcOnly: 'x' };
    const advice = adviceIn(await attempt());

    expect(advice!.split('\n').at(-1)).toBe(
      `Adopt with: cdkd import ${STACK} --resource '${LOGICAL}=${STACK}-${LOGICAL}' ` +
        `--prefer-sdk-route AWS::Pipes::Pipe:CcOnly`
    );
  });

  describe('a create replayed after an ambiguous attempt (#3984)', () => {
    const serverFault = (): ProvisioningError => {
      const sdk = new Error('UnknownError');
      sdk.name = 'InternalFailure';
      Object.assign(sdk, {
        $fault: 'server',
        $metadata: { httpStatusCode: 500, requestId: 'req-5xx', attempts: 3 },
      });
      return new ProvisioningError(
        `Failed to create ${LOGICAL}: UnknownError`,
        TYPE,
        LOGICAL,
        `${STACK}-${LOGICAL}`,
        sdk
      );
    };

    const failFirstWith = (first: Error, then: () => Error): (() => number) => {
      let calls = 0;
      provider.create = vi.fn().mockImplementation(async () => {
        throw calls++ === 0 ? first : then();
      });
      return () => calls;
    };

    it('says this create most likely made the resource, and issues no delete', async () => {
      const calls = failFirstWith(serverFault(), () => createError);
      const lines = await attempt();

      expect(calls()).toBe(2);
      const advice = replayAdviceIn(lines);
      expect(advice).toBeDefined();
      expect(advice).toContain(`${STACK}-${LOGICAL}`);
      expect(advice).toContain('ended without a clear verdict');
      expect(advice).toContain('confirm it is yours before deleting or importing it');
      expect(advice).toContain('no rollback or cdkd destroy will remove it');
      expect(advice).toContain('CONFIRM IT IS YOURS FIRST');
      expect(advice!.split('\n').at(-1)).toBe(
        `Adopt with: cdkd import ${STACK} --resource '${LOGICAL}=${STACK}-${LOGICAL}'`
      );
      expect(advice).not.toContain('Retain');
      expect(adviceIn(lines)).toBeUndefined();
      expect(provider.delete).not.toHaveBeenCalled();
    });

    it('takes the delete-only arm for a type whose provider cannot import', async () => {
      providerHasImport = false;
      failFirstWith(serverFault(), () => createError);
      const advice = replayAdviceIn(await attempt());

      expect(advice).toBeDefined();
      expect(advice).toContain('implements no import');
      expect(advice).not.toContain('--resource');
    });

    it('says nothing when the replay fails on something other than a collision', async () => {
      failFirstWith(
        serverFault(),
        () =>
          new ProvisioningError(
            `Failed to create ${LOGICAL}: Member must satisfy constraint: [Source is required]`,
            TYPE,
            LOGICAL,
            `${STACK}-${LOGICAL}`,
            awsSdkError('Member must satisfy constraint: [Source is required]', 'ValidationException')
          )
      );
      const lines = await attempt();

      expect(replayAdviceIn(lines)).toBeUndefined();
      expect(adviceIn(lines)).toBeUndefined();
    });

    it('says nothing for a replayed name the TEMPLATE supplied', async () => {
      createError = collisionError('a-name-the-user-chose');
      failFirstWith(serverFault(), () => createError);
      const lines = await attempt();

      expect(replayAdviceIn(lines)).toBeUndefined();
      expect(adviceIn(lines)).toBeUndefined();
    });

    it('says nothing when the replay collides on a PROVIDER-marked auxiliary object', async () => {
      failFirstWith(serverFault(), () =>
        markAuxiliaryFailure(
          new ProvisioningError(
            `Failed to create ${LOGICAL}: Policy already exists.`,
            TYPE,
            LOGICAL,
            `${STACK}-${LOGICAL}`,
            awsSdkError('Policy already exists.', 'EntityAlreadyExistsException')
          ),
          LOGICAL
        )
      );
      const lines = await attempt();

      expect(replayAdviceIn(lines)).toBeUndefined();
      expect(adviceIn(lines)).toBeUndefined();
    });
  });
});
