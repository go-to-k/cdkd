import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import {
  looksLikeCdkdGeneratedName,
  withNameGeneration,
  withStackScope,
  generateResourceName,
} from '../../../src/provisioning/resource-name.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange } from '../../../src/types/state.js';
import { ccAlreadyExistsError } from '../_aws-sdk-error.js';

vi.mock('../../../src/utils/logger.js', () => {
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

describe('looksLikeCdkdGeneratedName (#1636)', () => {
  it('recognizes the plain `{stackName}-{logicalId}` derivation', () => {
    expect(looksLikeCdkdGeneratedName('MyStack-DurableFn', 'DurableFn', 'MyStack', undefined)).toBe(true);
  });

  it('recognizes it through a per-type sanitize (lowercase, dots)', () => {
    expect(looksLikeCdkdGeneratedName('mystack.databucket', 'DataBucket', 'MyStack', undefined)).toBe(true);
  });

  it('recognizes the TRUNCATED `{prefix}-{8 hex}` form', () => {
    expect(
      looksLikeCdkdGeneratedName('MyVeryLongStackName-Data-a1b2c3d4', 'DataBucket', 'MyVeryLongStackName', undefined)
    ).toBe(true);
  });

  it('rejects a TEMPLATE-supplied name (the safe default)', () => {
    expect(looksLikeCdkdGeneratedName('my-pipe', 'Pipe', 'MyStack', undefined)).toBe(false);
  });

  it('rejects a template name that merely SHARES the stack prefix', () => {
    expect(looksLikeCdkdGeneratedName('MyStack-my-pipe', 'Pipe', 'MyStack', undefined)).toBe(false);
  });

  it('rejects a truncated-LOOKING name whose prefix is not the derivation', () => {
    expect(looksLikeCdkdGeneratedName('totally-other-a1b2c3d4', 'DataBucket', 'MyStack', undefined)).toBe(
      false
    );
  });

  it('answers FALSE when the stack name is unresolvable', () => {
    expect(looksLikeCdkdGeneratedName('MyStack-DurableFn', 'DurableFn', undefined, undefined)).toBe(false);
  });
});

describe('DeployEngine replacement-collision message names the RIGHT name origin (#1636)', () => {
  let provider: ResourceProvider;
  let createFailures: Error[];
  let createdPhysicalId: string;

  // Type must be non-stateful, to avoid the stateful guard, and one whose nameless create cdkd
  // names verbatim, so the holder proof accepts the collider.
  const TYPE = 'AWS::Lambda::Function';
  const STACK = 'MyStack';

  const alreadyExists = (name: string) =>
    ccAlreadyExistsError(`CREATE failed for Pipe: Resource of type '${TYPE}' with identifier '${name}' already exists.`);

  beforeEach(() => {
    createFailures = [];
    createdPhysicalId = 'my-pipe';
    provider = {
      create: vi.fn().mockImplementation(async () => {
        const failure = createFailures.shift();
        if (failure) throw failure;
        return { physicalId: createdPhysicalId, attributes: {} };
      }),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    };
  });

  function makeEngine(): InstanceType<typeof DeployEngine> {
    const mockProviderRegistry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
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
   * Must run inside `withStackScope`, else the classifier takes the unresolvable branch and passes
   * wrongly.
   */
  async function collide(
    physicalId: string,
    opts: { stackInstanceId?: string; templateNamed?: boolean } = {}
  ): Promise<Error & { cause?: { message?: string } }> {
    const engine = makeEngine();
    createdPhysicalId = physicalId;
    createFailures = [alreadyExists(physicalId)];
    const templateNamed = opts.templateNamed ?? physicalId !== `${STACK}-Pipe`;
    const named = templateNamed ? { FunctionName: physicalId } : {};

    const change: ResourceChange = {
      logicalId: 'Pipe',
      changeType: 'UPDATE',
      resourceType: TYPE,
      currentProperties: { ...named, Source: 'arn:a' },
      desiredProperties: { ...named, Source: 'arn:b' },
      propertyChanges: [
        { path: 'Source', oldValue: 'arn:a', newValue: 'arn:b', requiresReplacement: true },
      ],
    };
    const stateResources = {
      Pipe: {
        physicalId,
        resourceType: TYPE,
        properties: { ...named, Source: 'arn:a' },
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk' as const,
      },
    };
    const template: CloudFormationTemplate = {
      Resources: { Pipe: { Type: TYPE, Properties: { ...named, Source: 'arn:b' } } },
    };
    return withStackScope({ stackName: STACK, stackInstanceId: opts.stackInstanceId, nameGenerations: new Map() }, () =>
      provisionResource(engine, 'Pipe', change, stateResources, STACK, template).then(
        () => {
          throw new Error('expected the collision refusal');
        },
        (e) => e as Error & { cause?: { message?: string } }
      )
    );
  }

  describe('a cdkd-GENERATED name', () => {
    it('says the name was generated, and does NOT claim the user supplied it', async () => {
      const err = await collide(`${STACK}-Pipe`);

      expect(err.cause?.message).toMatch(/GENERATED by cdkd/);
      expect(err.cause?.message).not.toMatch(/user-supplied physical name/);
    });

    it('prescribes renaming the CONSTRUCT, not "the resource"', async () => {
      const err = await collide(`${STACK}-Pipe`);

      expect(err.cause?.message).toMatch(/rename the CONSTRUCT/);
      expect(err.cause?.message).toMatch(/replaces the\s+resource/);
    });

    it('still offers --replace, which is the same escape hatch either way', async () => {
      const err = await collide(`${STACK}-Pipe`);

      expect(err.cause?.message).toMatch(/cdkd deploy --replace/);
    });

    it('still reports the CloudFormation-parity framing', async () => {
      const err = await collide(`${STACK}-Pipe`);

      expect(err.cause?.message).toMatch(/custom-named resource requires replacing/);
    });

    it('on a v13 stack the replacement asks for the NEXT generation, so a collision names its likely holder (go-to-k/cdkd#5064 phase 2)', async () => {
      const ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
      const at = (generation: number): string =>
        withStackScope({ stackName: STACK, stackInstanceId: ID, nameGenerations: new Map() }, () =>
          withNameGeneration({ logicalId: 'Pipe', generation }, () =>
            generateResourceName('Pipe', { maxLength: 64 })
          )
        );
      const err = await collide(at(0), { stackInstanceId: ID, templateNamed: false });

      expect(err.cause?.message).toContain(at(1));
      expect(err.cause?.message).toMatch(/interrupted earlier attempt of this replacement/);
      expect(err.cause?.message).toContain(`cdkd import ${STACK} --resource 'Pipe=${at(1)}'`);
      expect(err.cause?.message).not.toMatch(/user-supplied physical name/);
    });
  });

  describe('a TEMPLATE-supplied name (unchanged)', () => {
    it('keeps the user-supplied wording and the plain rename remedy', async () => {
      const err = await collide('my-pipe');

      expect(err.cause?.message).toMatch(/user-supplied physical name \(my-pipe\)/);
      expect(err.cause?.message).toMatch(/rename the resource in your CDK code/);
      expect(err.cause?.message).not.toMatch(/GENERATED by cdkd/);
    });
  });

  describe('the name-idempotent Create arm carries the same split', () => {
    it('does not claim a user-supplied name for a generated one', async () => {
      const engine = makeEngine();
      createdPhysicalId = `${STACK}-Pipe`;
      createFailures = [];

      const change: ResourceChange = {
        logicalId: 'Pipe',
        changeType: 'UPDATE',
        resourceType: TYPE,
        currentProperties: { Source: 'arn:a' },
        desiredProperties: { Source: 'arn:b' },
        propertyChanges: [
          { path: 'Source', oldValue: 'arn:a', newValue: 'arn:b', requiresReplacement: true },
        ],
      };
      const stateResources = {
        Pipe: {
          physicalId: `${STACK}-Pipe`,
          resourceType: TYPE,
          properties: { Source: 'arn:a' },
          attributes: {},
          dependencies: [],
          provisionedBy: 'sdk' as const,
        },
      };
      const template: CloudFormationTemplate = {
        Resources: { Pipe: { Type: TYPE, Properties: { Source: 'arn:b' } } },
      };
      const err = await withStackScope({ stackName: STACK, stackInstanceId: undefined, nameGenerations: new Map() }, () =>
        provisionResource(engine, 'Pipe', change, stateResources, STACK, template).then(
          () => {
            throw new Error('expected the idempotent-create refusal');
          },
          (e) => e as Error & { cause?: { message?: string } }
        )
      );

      expect(err.cause?.message).toMatch(/name-idempotent/);
      expect(err.cause?.message).toMatch(/GENERATED by cdkd/);
      expect(err.cause?.message).not.toMatch(/user-supplied physical name/);
    });
  });
});
