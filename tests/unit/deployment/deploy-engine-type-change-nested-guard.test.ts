import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  equalIdNamesSameResource,
  findNestedStackTypeChanges,
  renderNestedStackTypeChangeRefusal,
} from '../../../src/deployment/type-change-guard.js';
import {
  isMarkedNonRetryable,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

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

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

const NESTED = 'AWS::CloudFormation::Stack';
const STACK_NAME = 'MyStack';
const LOGICAL_ID = 'Thing';
const OLD_PHYSICAL_ID = 'arn:aws:sns:us-east-1:111122223333:old-topic';

/**
 * The bags must differ: the UPDATE arm skips the provider when they match, making "no provider
 * call" assertions vacuous.
 */
const RECORDED_PROPS = { Marker: 'old' } as const;
const TEMPLATE_PROPS = { Marker: 'new' } as const;

function stateRecord(resourceType: string, physicalId = OLD_PHYSICAL_ID): ResourceState {
  return {
    physicalId,
    resourceType,
    properties: { ...RECORDED_PROPS },
    attributes: {},
    dependencies: [],
  } as unknown as ResourceState;
}

function updateChange(resourceType: string, recordedType = 'AWS::SNS::Topic'): ResourceChange {
  const propertyChanges =
    recordedType === resourceType
      ? [
          {
            path: 'Marker',
            oldValue: RECORDED_PROPS.Marker,
            newValue: TEMPLATE_PROPS.Marker,
            requiresReplacement: false,
          },
        ]
      : [
          {
            path: 'Type',
            oldValue: recordedType,
            newValue: resourceType,
            requiresReplacement: true,
          },
        ];
  return {
    logicalId: LOGICAL_ID,
    changeType: 'UPDATE',
    resourceType,
    currentProperties: { ...RECORDED_PROPS },
    desiredProperties: { ...TEMPLATE_PROPS },
    propertyChanges,
  } as unknown as ResourceChange;
}

describe('equalIdNamesSameResource (#2668)', () => {
  const CR = 'AWS::CloudFormation::CustomResource';
  it.each([
    ['one type', 'AWS::SQS::Queue', 'AWS::SQS::Queue', 'sdk', true],
    ['one type, even on Cloud Control', 'AWS::SQS::Queue', 'AWS::SQS::Queue', 'cc-api', true],
    ['two custom types', 'Custom::Foo', 'Custom::Bar', 'sdk', true],
    ['custom and the generic custom type', 'Custom::Foo', CR, 'sdk', true],
    ['custom types with no recorded layer', CR, 'Custom::Bar', undefined, true],
    ['two custom types created through Cloud Control', 'Custom::Foo', 'Custom::Bar', 'cc-api', false],
    ['custom on ONE side only', 'Custom::Foo', 'AWS::SQS::Queue', 'sdk', false],
    ['custom on the OTHER side only', 'AWS::SQS::Queue', 'Custom::Foo', 'sdk', false],
    ['two types one provider instance serves', 'AWS::IAM::User', 'AWS::IAM::Group', 'sdk', false],
  ] as const)('%s', (_label, oldType, newType, createLayer, expected) => {
    expect(equalIdNamesSameResource({ oldType, newType, createLayer })).toBe(expected);
  });
});

describe('findNestedStackTypeChanges (#2668)', () => {
  it('flags a Type change INTO AWS::CloudFormation::Stack', () => {
    const found = findNestedStackTypeChanges({
      changes: new Map([[LOGICAL_ID, updateChange(NESTED)]]),
      stateResources: { [LOGICAL_ID]: stateRecord('AWS::SNS::Topic') },
    });
    expect(found).toEqual([
      {
        logicalId: LOGICAL_ID,
        currentType: 'AWS::SNS::Topic',
        desiredType: NESTED,
        physicalId: OLD_PHYSICAL_ID,
        direction: 'into-nested-stack',
      },
    ]);
  });

  it('flags a Type change OUT OF AWS::CloudFormation::Stack', () => {
    const found = findNestedStackTypeChanges({
      changes: new Map([[LOGICAL_ID, updateChange('AWS::SNS::Topic')]]),
      stateResources: { [LOGICAL_ID]: stateRecord(NESTED, 'MyStack~Thing') },
    });
    expect(found).toEqual([
      {
        logicalId: LOGICAL_ID,
        currentType: NESTED,
        desiredType: 'AWS::SNS::Topic',
        physicalId: 'MyStack~Thing',
        direction: 'out-of-nested-stack',
      },
    ]);
  });

  it('does NOT flag an ordinary nested-stack UPDATE (the type on BOTH sides)', () => {
    expect(
      findNestedStackTypeChanges({
        changes: new Map([[LOGICAL_ID, updateChange(NESTED, NESTED)]]),
        stateResources: { [LOGICAL_ID]: stateRecord(NESTED, 'MyStack~Thing') },
      })
    ).toEqual([]);
  });

  it('does NOT flag a Type change between two ordinary types', () => {
    expect(
      findNestedStackTypeChanges({
        changes: new Map([[LOGICAL_ID, updateChange('AWS::SQS::Queue')]]),
        stateResources: { [LOGICAL_ID]: stateRecord('AWS::SNS::Topic') },
      })
    ).toEqual([]);
  });

  it('does NOT flag a CREATE of a nested stack (no state record to mis-route)', () => {
    expect(
      findNestedStackTypeChanges({
        changes: new Map([
          [
            LOGICAL_ID,
            {
              logicalId: LOGICAL_ID,
              changeType: 'CREATE',
              resourceType: NESTED,
              desiredProperties: {},
            } as unknown as ResourceChange,
          ],
        ]),
        stateResources: {},
      })
    ).toEqual([]);
  });

  it('does NOT flag a CREATE at a logical id that names an Object.prototype member', () => {
    for (const inheritedName of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
      expect(
        findNestedStackTypeChanges({
          changes: new Map([
            [
              inheritedName,
              {
                logicalId: inheritedName,
                changeType: 'CREATE',
                resourceType: NESTED,
                desiredProperties: {},
              } as unknown as ResourceChange,
            ],
          ]),
          stateResources: {},
        }),
        `${inheritedName} was reported as a Type change`
      ).toEqual([]);
    }
  });

  it('does NOT flag — or throw on — an OWN state key whose record is missing', () => {
    expect(
      findNestedStackTypeChanges({
        changes: new Map([[LOGICAL_ID, updateChange(NESTED)]]),
        stateResources: { [LOGICAL_ID]: null as unknown as ResourceState },
      })
    ).toEqual([]);
  });

  it('reports every offending row, and only those', () => {
    const changes = new Map<string, ResourceChange>([
      ['IntoNested', { ...updateChange(NESTED), logicalId: 'IntoNested' } as ResourceChange],
      [
        'OutOfNested',
        { ...updateChange('AWS::SQS::Queue'), logicalId: 'OutOfNested' } as ResourceChange,
      ],
      [
        'OrdinaryTypeChange',
        { ...updateChange('AWS::SQS::Queue'), logicalId: 'OrdinaryTypeChange' } as ResourceChange,
      ],
      [
        'UnchangedChild',
        { ...updateChange(NESTED, NESTED), logicalId: 'UnchangedChild' } as ResourceChange,
      ],
    ]);
    const found = findNestedStackTypeChanges({
      changes,
      stateResources: {
        IntoNested: stateRecord('AWS::SNS::Topic'),
        OutOfNested: stateRecord(NESTED, 'MyStack~OutOfNested'),
        OrdinaryTypeChange: stateRecord('AWS::SNS::Topic'),
        UnchangedChild: stateRecord(NESTED, 'MyStack~UnchangedChild'),
      },
    });
    expect(found.map((f) => f.logicalId)).toEqual(['IntoNested', 'OutOfNested']);
    expect(found.map((f) => f.direction)).toEqual(['into-nested-stack', 'out-of-nested-stack']);
  });
});

describe('renderNestedStackTypeChangeRefusal (#2668)', () => {
  it('names the logical id, BOTH types, the physical id, the derived child stack, and the remedy', () => {
    const message = renderNestedStackTypeChangeRefusal(
      findNestedStackTypeChanges({
        changes: new Map([[LOGICAL_ID, updateChange(NESTED)]]),
        stateResources: { [LOGICAL_ID]: stateRecord('AWS::SNS::Topic') },
      }),
      STACK_NAME
    );
    expect(message).toContain(LOGICAL_ID);
    expect(message).toContain('AWS::SNS::Topic');
    expect(message).toContain(NESTED);
    expect(message).toContain(OLD_PHYSICAL_ID);
    expect(message).toContain(`${STACK_NAME}~${LOGICAL_ID}`);
    expect(message).toContain(
      `  - ${LOGICAL_ID}: Type changes from AWS::SNS::Topic to ${NESTED} ` +
        `(the existing AWS::SNS::Topic is ${OLD_PHYSICAL_ID}).`
    );
    expect(message).toMatch(/Replacing a single resource BY a nested stack/);
    expect(message).toMatch(/would deploy a whole child stack/);
    expect(message).not.toMatch(/ignores the physical id/);
    expect(message).not.toMatch(/left behind/);
    expect(message).toContain(
      `Refusing to deploy ${STACK_NAME}: a resource changes its Type into or out of ${NESTED},`
    );
    expect(message).toMatch(/DIFFERENT logical id/);
    expect(message).toMatch(/no flag that overrides this refusal/);
    expect(message).not.toMatch(/TARGET would be wrong/);
    expect(message).not.toMatch(/#\d/);
  });

  it('renders the PLURAL arm when more than one row offends', () => {
    const message = renderNestedStackTypeChangeRefusal(
      findNestedStackTypeChanges({
        changes: new Map<string, ResourceChange>([
          ['First', { ...updateChange(NESTED), logicalId: 'First' } as ResourceChange],
          ['Second', { ...updateChange(NESTED), logicalId: 'Second' } as ResourceChange],
        ]),
        stateResources: {
          First: stateRecord('AWS::SNS::Topic'),
          Second: stateRecord('AWS::SQS::Queue'),
        },
      }),
      STACK_NAME
    );
    expect(message).toContain('2 resources change their Type');
    expect(message).not.toContain('resources change its Type');
    expect(message).toContain('First');
    expect(message).toContain('Second');
    expect(message).toContain('AWS::SQS::Queue');
  });

  it('describes the OUT-OF direction as an orphaned child stack, not a destroyed one', () => {
    const message = renderNestedStackTypeChangeRefusal(
      findNestedStackTypeChanges({
        changes: new Map([[LOGICAL_ID, updateChange('AWS::SQS::Queue')]]),
        stateResources: { [LOGICAL_ID]: stateRecord(NESTED, 'MyStack~Thing') },
      }),
      STACK_NAME
    );
    expect(message).toContain('AWS::SQS::Queue');
    expect(message).toMatch(/left behind/);
    expect(message).toMatch(/Replacing a nested stack BY a single resource/);
    expect(message).not.toMatch(/would deploy a whole child stack/);
  });
});

describe('DeployEngine refuses a nested-stack Type change before provisioning (#2668)', () => {
  let mockStateBackend: { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };
  let mockLockManager: {
    acquireLockWithRetry: ReturnType<typeof vi.fn>;
    listRetiringExports: ReturnType<typeof vi.fn>;
    releaseLock: ReturnType<typeof vi.fn>;
  };
  let mockDagBuilder: {
    buildGraph: ReturnType<typeof vi.fn>;
    getExecutionLevels: ReturnType<typeof vi.fn>;
    getDirectDependencies: ReturnType<typeof vi.fn>;
  };
  let mockDiffCalculator: {
    calculateDiff: ReturnType<typeof vi.fn>;
    hasChanges: ReturnType<typeof vi.fn>;
    filterByType: ReturnType<typeof vi.fn>;
  };
  let provider: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    getAttribute: ReturnType<typeof vi.fn>;
  };
  let mockProviderRegistry: {
    getProvider: ReturnType<typeof vi.fn>;
    getProviderFor: ReturnType<typeof vi.fn>;
    getRegisteredTypes: ReturnType<typeof vi.fn>;
    validateResourceTypes: ReturnType<typeof vi.fn>;
    validateResourceProperties: ReturnType<typeof vi.fn>;
  };
  let mockExportIndexStore: {
    updateForStack: ReturnType<typeof vi.fn>;
    prefetch: ReturnType<typeof vi.fn>;
    lookup: ReturnType<typeof vi.fn>;
    loadCount: 1,
    patchEntry: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      listRetiringExports: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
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
    provider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'new-pid', attributes: {} }),
      update: vi.fn().mockResolvedValue({ physicalId: OLD_PHYSICAL_ID }),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    };
    mockProviderRegistry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    mockStateBackend = {
      getState: vi.fn(),
      saveState: vi.fn().mockResolvedValue('etag-new'),
    };
    mockExportIndexStore = {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      loadCount: 1,
      patchEntry: vi.fn().mockResolvedValue(undefined),
    };
  });

  function makeEngine(options: Record<string, unknown> = {}) {
    return new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { dryRun: false, ...options } as never,
      'us-east-1',
      mockExportIndexStore as never
    );
  }

  function arrange(recordedType: string, templateType: string): CloudFormationTemplate {
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: 'us-east-1',
      stackName: STACK_NAME,
      resources: {
        [LOGICAL_ID]: stateRecord(
          recordedType,
          recordedType === NESTED ? `${STACK_NAME}~${LOGICAL_ID}` : OLD_PHYSICAL_ID
        ),
      },
      outputs: {},
      lastModified: 0,
    };
    mockStateBackend.getState.mockResolvedValue({ state, etag: 'etag-old' });
    mockDiffCalculator.calculateDiff.mockResolvedValue(
      new Map<string, ResourceChange>([[LOGICAL_ID, updateChange(templateType, recordedType)]])
    );
    return {
      Resources: { [LOGICAL_ID]: { Type: templateType, Properties: { ...TEMPLATE_PROPS } } },
    } as CloudFormationTemplate;
  }

  async function deployAndCatch(
    engine: InstanceType<typeof DeployEngine>,
    template: CloudFormationTemplate,
    stackName: string = STACK_NAME
  ): Promise<unknown> {
    return engine.deploy(stackName, template).then(
      () => undefined,
      (e: unknown) => e
    );
  }

  for (const [label, recorded, desired] of [
    ['INTO a nested stack', 'AWS::SNS::Topic', NESTED],
    ['OUT OF a nested stack', NESTED, 'AWS::SQS::Queue'],
  ] as const) {
    it(`refuses a Type change ${label}, before any provider call`, async () => {
      const template = arrange(recorded, desired);
      const err = (await deployAndCatch(makeEngine(), template)) as
        | { message: string; code?: string }
        | undefined;

      expect(err, 'the deploy did not throw').toBeDefined();
      expect(err!.code).toBe('TYPE_CHANGE_NESTED_STACK');
      expect(err!.message).toContain(LOGICAL_ID);
      expect(err!.message).toContain(recorded);
      expect(err!.message).toContain(desired);

      expect(provider.delete).not.toHaveBeenCalled();
      expect(provider.create).not.toHaveBeenCalled();
      expect(provider.update).not.toHaveBeenCalled();
      expect(mockStateBackend.saveState).not.toHaveBeenCalled();
      expect(mockLockManager.releaseLock).toHaveBeenCalledWith(STACK_NAME, 'us-east-1');
    });

    it(`refuses the same change under --dry-run (${label})`, async () => {
      const template = arrange(recorded, desired);
      const err = (await deployAndCatch(makeEngine({ dryRun: true }), template)) as
        | { code?: string }
        | undefined;
      expect(err?.code).toBe('TYPE_CHANGE_NESTED_STACK');
    });
  }

  it('does NOT refuse an ordinary Type change between two non-nested types', async () => {
    // Use an unguarded old type to isolate the nested-stack check.
    const template = arrange('AWS::IAM::Role', 'AWS::SQS::Queue');
    const err = await deployAndCatch(makeEngine(), template);
    expect(err).toBeUndefined();
    expect(mockStateBackend.saveState).toHaveBeenCalled();
    expect(provider.create).toHaveBeenCalled();
    expect(provider.delete).toHaveBeenCalled();
  });

  it('does NOT refuse an ordinary nested-stack update', async () => {
    const template = arrange(NESTED, NESTED);
    const err = await deployAndCatch(makeEngine(), template);
    expect(err).toBeUndefined();
    expect(mockStateBackend.saveState).toHaveBeenCalled();
    expect(provider.update).toHaveBeenCalled();
  });

  it('refuses inside a nested CHILD deploy, naming the grandchild stack', async () => {
    const childStack = `${STACK_NAME}~Child`;
    const template = arrange('AWS::SNS::Topic', NESTED);
    const err = (await deployAndCatch(makeEngine(), template, childStack)) as
      | { message: string; code?: string }
      | undefined;
    expect(err?.code).toBe('TYPE_CHANGE_NESTED_STACK');
    expect(err!.message).toContain(`${childStack}~${LOGICAL_ID}`);
    expect(provider.delete).not.toHaveBeenCalled();
  });

  it('marks the refusal NON-RETRYABLE', async () => {
    const template = arrange('AWS::SNS::Topic', NESTED);
    const err = await deployAndCatch(makeEngine(), template);
    expect(isMarkedNonRetryable(err)).toBe(true);
  });

  it('a refusal message quoting a retryable pattern is still not retried', async () => {
    const template = arrange('AWS::SNS::Topic', NESTED);
    const err = await deployAndCatch(makeEngine(), template);
    const poisoned = new Error(
      `${(err as Error).message}\nRate exceeded`
    ) as Error & { cause?: unknown };
    poisoned.cause = err;
    expect(isRetryableTransientError(poisoned, poisoned.message)).toBe(false);
  });
});
