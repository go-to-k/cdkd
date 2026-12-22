import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  getPropertyCoverage,
  withoutAcceptedSdkUnwiredProperties,
  withoutSdkUnwiredProperties,
} from '../../../src/provisioning/property-coverage.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { ccUpdateUnsupportedRejection } from '../_cc-unsupported-action.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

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

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

describe('DeployEngine - an SDK-unwired property is NOT recorded (#2750)', () => {
  const stackName = 'sdk-unwired-record-stack';
  const RESOURCE_TYPE = 'AWS::Logs::LogGroup';
  const DROPPED = 'ResourcePolicyDocument';
  const PHYSICAL_ID = 'sdk-unwired-record-stack-log-group';

  const WRITTEN = {
    LogGroupName: PHYSICAL_ID,
    LogGroupClass: 'STANDARD',
    RetentionInDays: 1,
  };
  const POLICY = {
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: { Service: 'delivery.logs.amazonaws.com' },
        Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        Resource: '*',
      },
    ],
  };
  const DESIRED = { ...WRITTEN, [DROPPED]: POLICY };

  it('PREMISE: the fixture keys are classified as this file assumes', () => {
    const coverage = getPropertyCoverage(RESOURCE_TYPE);
    if (!coverage) throw new Error(`${RESOURCE_TYPE} lost its property-coverage record`);
    expect(coverage.sdkUnwired.has(DROPPED)).toBe(true);
    for (const key of Object.keys(WRITTEN)) {
      expect(coverage.handled.has(key)).toBe(true);
    }
  });

  let mockProvider: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    getAttribute: ReturnType<typeof vi.fn>;
    readCurrentState: ReturnType<typeof vi.fn>;
  };
  let mockStateBackend: { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };
  let mockLockManager: {
    acquireLockWithRetry: ReturnType<typeof vi.fn>;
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
  let mockProviderRegistry: {
    hasProvider: ReturnType<typeof vi.fn>;
    getProvider: ReturnType<typeof vi.fn>;
    getProviderFor: ReturnType<typeof vi.fn>;
    getRegisteredTypes: ReturnType<typeof vi.fn>;
    validateResourceTypes: ReturnType<typeof vi.fn>;
    validateResourceProperties: ReturnType<typeof vi.fn>;
    getAllowedUnsupportedProperties: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();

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
      getExecutionLevels: vi.fn().mockReturnValue([['MyLogGroup']]),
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
    mockProviderRegistry = {
      hasProvider: vi.fn().mockReturnValue(true),
      getProvider: vi.fn().mockReturnValue(mockProvider),
      getProviderFor: vi.fn().mockReturnValue({ provider: mockProvider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      getAllowedUnsupportedProperties: vi
        .fn()
        .mockReturnValue(new Set([`${RESOURCE_TYPE}:${DROPPED}`])),
    };
    mockStateBackend = { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag-new') };
  });

  function makeEngine(options: Record<string, unknown> = {}) {
    return new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { dryRun: false, ...options },
      'us-east-1'
    );
  }

  const template: CloudFormationTemplate = {
    Resources: { MyLogGroup: { Type: RESOURCE_TYPE, Properties: DESIRED } },
  };

  function changeMap(changeType: 'CREATE' | 'UPDATE'): Map<string, ResourceChange> {
    return new Map<string, ResourceChange>([
      [
        'MyLogGroup',
        {
          logicalId: 'MyLogGroup',
          changeType,
          resourceType: RESOURCE_TYPE,
          desiredProperties: DESIRED,
          ...(changeType === 'UPDATE' ? { currentProperties: recordedByOldBinary() } : {}),
        } as unknown as ResourceChange,
      ],
    ]);
  }

  function recordedByOldBinary(): Record<string, unknown> {
    return { ...DESIRED, RetentionInDays: 3 };
  }

  function priorState(provisionedBy: 'sdk' | 'cc-api' = 'sdk'): StackState {
    return {
      version: 7,
      region: 'us-east-1',
      stackName,
      resources: {
        MyLogGroup: {
          physicalId: PHYSICAL_ID,
          resourceType: RESOURCE_TYPE,
          properties: recordedByOldBinary(),
          attributes: {},
          provisionedBy,
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
  }

  function savedRecord() {
    const savedState = mockStateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    return savedState.resources['MyLogGroup']!;
  }

  describe('CREATE path', () => {
    it('records only what the SDK route wrote', async () => {
      mockStateBackend.getState.mockResolvedValue({ state: null, etag: undefined });
      mockProvider.create.mockResolvedValue({ physicalId: PHYSICAL_ID, attributes: {} });
      mockDiffCalculator.calculateDiff.mockResolvedValue(changeMap('CREATE'));

      await makeEngine().deploy(stackName, template);

      expect(savedRecord().properties).not.toHaveProperty(DROPPED);
      expect(savedRecord().properties).toEqual(WRITTEN);
    });

    it('records the FULL bag on the Cloud Control route', async () => {
      mockProviderRegistry.getProviderFor.mockReturnValue({
        provider: mockProvider,
        provisionedBy: 'cc-api',
      });
      mockStateBackend.getState.mockResolvedValue({ state: null, etag: undefined });
      mockProvider.create.mockResolvedValue({ physicalId: PHYSICAL_ID, attributes: {} });
      mockDiffCalculator.calculateDiff.mockResolvedValue(changeMap('CREATE'));

      await makeEngine().deploy(stackName, template);

      expect(savedRecord().properties).toHaveProperty(DROPPED);
      expect(savedRecord().properties).toEqual(DESIRED);
    });

    it('composes with effectiveProperties — the provider narrows first, the route second', async () => {
      mockStateBackend.getState.mockResolvedValue({ state: null, etag: undefined });
      mockProvider.create.mockResolvedValue({
        physicalId: PHYSICAL_ID,
        attributes: {},
        effectiveProperties: { ...DESIRED, RetentionInDays: 30 },
      });
      mockDiffCalculator.calculateDiff.mockResolvedValue(changeMap('CREATE'));

      await makeEngine().deploy(stackName, template);

      expect(savedRecord().properties).toEqual({ ...WRITTEN, RetentionInDays: 30 });
    });
  });

  describe('UPDATE path', () => {
    it('records only what the SDK route wrote', async () => {
      mockStateBackend.getState.mockResolvedValue({ state: priorState(), etag: 'etag-old' });
      mockProvider.update.mockResolvedValue({
        physicalId: PHYSICAL_ID,
        wasReplaced: false,
        attributes: {},
      });
      mockDiffCalculator.calculateDiff.mockResolvedValue(changeMap('UPDATE'));

      await makeEngine().deploy(stackName, template);

      expect(savedRecord().properties).not.toHaveProperty(DROPPED);
      expect(savedRecord().properties).toEqual(WRITTEN);
    });

    it('hands the provider a previous side with the never-written key removed', async () => {
      mockProviderRegistry.getProviderFor.mockReturnValue({
        provider: mockProvider,
        provisionedBy: 'cc-api',
      });
      mockStateBackend.getState.mockResolvedValue({ state: priorState('sdk'), etag: 'etag-old' });
      mockProvider.update.mockResolvedValue({
        physicalId: PHYSICAL_ID,
        wasReplaced: false,
        attributes: {},
      });
      mockDiffCalculator.calculateDiff.mockResolvedValue(changeMap('UPDATE'));

      await makeEngine().deploy(stackName, template);

      const previousProperties = mockProvider.update.mock.calls.at(-1)![4] as Record<
        string,
        unknown
      >;
      expect(previousProperties).not.toHaveProperty(DROPPED);
      expect(previousProperties['RetentionInDays']).toBe(3);

      expect(savedRecord().properties).toHaveProperty(DROPPED);
      expect(savedRecord().provisionedBy).toBe('cc-api');
    });

    it('does not skip the resource when the ONLY difference is the never-written key', async () => {
      mockProviderRegistry.getAllowedUnsupportedProperties.mockReturnValue(new Set());
      mockProviderRegistry.getProviderFor.mockReturnValue({
        provider: mockProvider,
        provisionedBy: 'cc-api',
      });
      const poisoned = { ...DESIRED };
      mockStateBackend.getState.mockResolvedValue({
        state: {
          version: 7,
          region: 'us-east-1',
          stackName,
          resources: {
            MyLogGroup: {
              physicalId: PHYSICAL_ID,
              resourceType: RESOURCE_TYPE,
              properties: poisoned,
              attributes: {},
              provisionedBy: 'sdk',
            },
          },
          outputs: {},
          lastModified: 0,
        } as unknown as StackState,
        etag: 'etag-old',
      });
      mockProvider.update.mockResolvedValue({
        physicalId: PHYSICAL_ID,
        wasReplaced: false,
        attributes: {},
      });
      mockDiffCalculator.calculateDiff.mockResolvedValue(
        new Map<string, ResourceChange>([
          [
            'MyLogGroup',
            {
              logicalId: 'MyLogGroup',
              changeType: 'UPDATE',
              resourceType: RESOURCE_TYPE,
              desiredProperties: DESIRED,
              currentProperties: poisoned,
            } as unknown as ResourceChange,
          ],
        ])
      );

      await makeEngine().deploy(stackName, template);

      expect(mockProvider.update).toHaveBeenCalled();
      const previousProperties = mockProvider.update.mock.calls.at(-1)![4] as Record<
        string,
        unknown
      >;
      expect(previousProperties).not.toHaveProperty(DROPPED);
    });

    it('leaves the previous side ALONE for a record already on Cloud Control', async () => {
      mockProviderRegistry.getProviderFor.mockReturnValue({
        provider: mockProvider,
        provisionedBy: 'cc-api',
      });
      mockStateBackend.getState.mockResolvedValue({
        state: priorState('cc-api'),
        etag: 'etag-old',
      });
      mockProvider.update.mockResolvedValue({
        physicalId: PHYSICAL_ID,
        wasReplaced: false,
        attributes: {},
      });
      mockDiffCalculator.calculateDiff.mockResolvedValue(changeMap('UPDATE'));

      await makeEngine().deploy(stackName, template);

      const previousProperties = mockProvider.update.mock.calls.at(-1)![4] as Record<
        string,
        unknown
      >;
      expect(previousProperties).toHaveProperty(DROPPED);
    });

    it('the update-failure REPLACEMENT FALLBACK records only what was written', async () => {
      mockStateBackend.getState.mockResolvedValue({ state: priorState(), etag: 'etag-old' });
      mockProvider.update.mockImplementation(async (logicalId: string, _pid, resourceType) => {
        throw ccUpdateUnsupportedRejection(resourceType, logicalId);
      });
      mockProvider.create.mockResolvedValue({ physicalId: `${PHYSICAL_ID}-2`, attributes: {} });
      mockDiffCalculator.calculateDiff.mockResolvedValue(changeMap('UPDATE'));

      // A log group is a stateful type, so replacing it needs the opt-in.
      await makeEngine({ forceStatefulRecreation: true }).deploy(stackName, template);

      expect(mockProvider.create).toHaveBeenCalled();
      expect(savedRecord().properties).not.toHaveProperty(DROPPED);
    });

    it('the property-driven REPLACEMENT inside UPDATE records only what was written', async () => {
      mockStateBackend.getState.mockResolvedValue({ state: priorState(), etag: 'etag-old' });
      mockProvider.create.mockResolvedValue({ physicalId: `${PHYSICAL_ID}-2`, attributes: {} });
      mockDiffCalculator.calculateDiff.mockResolvedValue(
        new Map<string, ResourceChange>([
          [
            'MyLogGroup',
            {
              logicalId: 'MyLogGroup',
              changeType: 'UPDATE',
              resourceType: RESOURCE_TYPE,
              desiredProperties: DESIRED,
              currentProperties: recordedByOldBinary(),
              propertyChanges: [
                { propertyPath: 'LogGroupName', changeType: 'MODIFY', requiresReplacement: true },
              ],
            } as unknown as ResourceChange,
          ],
        ])
      );

      // A log group is a stateful type, so replacing it needs the opt-in.
      await makeEngine({ forceStatefulRecreation: true }).deploy(stackName, template);

      expect(mockProvider.create).toHaveBeenCalled();
      expect(savedRecord().properties).not.toHaveProperty(DROPPED);
    });
  });

  describe('the no-change re-check narrows its DESIRED side too (#2809)', () => {
    function recordState(
      logicalId: string,
      resourceType: string,
      physicalId: string,
      properties: Record<string, unknown>,
      provisionedBy: 'sdk' | 'cc-api' | undefined,
      deletionPolicy?: 'Delete' | 'Retain'
    ): StackState {
      return {
        version: 7,
        region: 'us-east-1',
        stackName,
        resources: {
          [logicalId]: {
            physicalId,
            resourceType,
            properties,
            attributes: {},
            ...(provisionedBy !== undefined && { provisionedBy }),
            ...(deletionPolicy !== undefined && { deletionPolicy }),
          },
        },
        outputs: {},
        lastModified: 0,
      } as unknown as StackState;
    }

    function updateOf(
      logicalId: string,
      resourceType: string,
      desiredProperties: Record<string, unknown>,
      currentProperties: Record<string, unknown>,
      extra: Record<string, unknown> = {}
    ): Map<string, ResourceChange> {
      return new Map<string, ResourceChange>([
        [
          logicalId,
          {
            logicalId,
            changeType: 'UPDATE',
            resourceType,
            desiredProperties,
            currentProperties,
            ...extra,
          } as unknown as ResourceChange,
        ],
      ]);
    }

    it('skips the provider when the ONLY difference is the allow-listed drop', async () => {
      mockStateBackend.getState.mockResolvedValue({
        state: recordState('MyLogGroup', RESOURCE_TYPE, PHYSICAL_ID, WRITTEN, 'sdk'),
        etag: 'etag-old',
      });
      mockDiffCalculator.calculateDiff.mockResolvedValue(
        updateOf('MyLogGroup', RESOURCE_TYPE, DESIRED, WRITTEN)
      );

      await makeEngine().deploy(stackName, template);

      expect(mockProvider.update).not.toHaveBeenCalled();
      expect(mockProvider.create).not.toHaveBeenCalled();
      expect(mockProvider.delete).not.toHaveBeenCalled();
    });

    it('also skips for a record with NO provisionedBy marker, which counts as SDK', async () => {
      mockStateBackend.getState.mockResolvedValue({
        state: recordState('MyLogGroup', RESOURCE_TYPE, PHYSICAL_ID, WRITTEN, undefined),
        etag: 'etag-old',
      });
      mockDiffCalculator.calculateDiff.mockResolvedValue(
        updateOf('MyLogGroup', RESOURCE_TYPE, DESIRED, WRITTEN)
      );

      await makeEngine().deploy(stackName, template);

      expect(mockProvider.update).not.toHaveBeenCalled();
      expect(mockProvider.create).not.toHaveBeenCalled();
      expect(mockProvider.delete).not.toHaveBeenCalled();
    });

    it('still skips on the Cloud Control route, where the record DOES hold the key', async () => {
      mockStateBackend.getState.mockResolvedValue({
        state: recordState('MyLogGroup', RESOURCE_TYPE, PHYSICAL_ID, DESIRED, 'cc-api'),
        etag: 'etag-old',
      });
      mockDiffCalculator.calculateDiff.mockResolvedValue(
        updateOf('MyLogGroup', RESOURCE_TYPE, DESIRED, DESIRED)
      );

      await makeEngine().deploy(stackName, template);

      expect(mockProvider.update).not.toHaveBeenCalled();
      expect(mockProvider.create).not.toHaveBeenCalled();
      expect(mockProvider.delete).not.toHaveBeenCalled();
    });

    it('compares the FULL desired bag when the registry double has no allow-set method', async () => {
      delete (mockProviderRegistry as Partial<typeof mockProviderRegistry>)
        .getAllowedUnsupportedProperties;
      mockProvider.update.mockResolvedValue({
        physicalId: PHYSICAL_ID,
        wasReplaced: false,
        attributes: {},
      });
      mockStateBackend.getState.mockResolvedValue({
        state: recordState('MyLogGroup', RESOURCE_TYPE, PHYSICAL_ID, WRITTEN, 'sdk'),
        etag: 'etag-old',
      });
      mockDiffCalculator.calculateDiff.mockResolvedValue(
        updateOf('MyLogGroup', RESOURCE_TYPE, DESIRED, WRITTEN)
      );

      await makeEngine().deploy(stackName, template);

      expect(mockProvider.update).toHaveBeenCalledTimes(1);
    });

    describe('an attribute-only flip on a type whose update() RE-CREATES', () => {
      const SUB_TYPE = 'AWS::SNS::Subscription';
      const SUB_DROPPED = 'Region';
      // CDK sets `Region` only for a topic in another region, hence us-west-2 while the queue
      // stays in us-east-1.
      const SUB_ARN = 'arn:aws:sns:us-west-2:123456789012:orders:5f2c0b44';
      const SUB_WRITTEN = {
        Protocol: 'sqs',
        TopicArn: 'arn:aws:sns:us-west-2:123456789012:orders',
        Endpoint: 'arn:aws:sqs:us-east-1:123456789012:orders-queue',
      };
      const SUB_DESIRED = { ...SUB_WRITTEN, [SUB_DROPPED]: 'us-west-2' };

      it('PREMISE: Region is a REMOVABLE SDK-unwired property for this type', () => {
        const coverage = getPropertyCoverage(SUB_TYPE);
        if (!coverage) throw new Error(`${SUB_TYPE} lost its property-coverage record`);
        expect(coverage.sdkUnwired.has(SUB_DROPPED)).toBe(true);
        for (const key of Object.keys(SUB_WRITTEN)) {
          expect(coverage.handled.has(key)).toBe(true);
        }
        // The drop must be removable: a create-only drop stays on both sides, and this case would
        // pass vacuously.
        expect(withoutSdkUnwiredProperties(SUB_TYPE, SUB_DESIRED)).toEqual(SUB_WRITTEN);
        expect(
          withoutAcceptedSdkUnwiredProperties(
            SUB_TYPE,
            SUB_DESIRED,
            new Set([`${SUB_TYPE}:${SUB_DROPPED}`])
          )
        ).toEqual(SUB_WRITTEN);
      });

      it('refreshes DeletionPolicy in state and never reaches the provider', async () => {
        mockProviderRegistry.getAllowedUnsupportedProperties.mockReturnValue(
          new Set([`${SUB_TYPE}:${SUB_DROPPED}`])
        );
        mockDagBuilder.getExecutionLevels.mockReturnValue([['MySub']]);
        mockStateBackend.getState.mockResolvedValue({
          state: recordState('MySub', SUB_TYPE, SUB_ARN, SUB_WRITTEN, 'sdk', 'Delete'),
          etag: 'etag-old',
        });
        const subTemplate = {
          Resources: {
            MySub: { Type: SUB_TYPE, Properties: SUB_DESIRED, DeletionPolicy: 'Retain' },
          },
        } as unknown as CloudFormationTemplate;
        mockDiffCalculator.calculateDiff.mockResolvedValue(
          updateOf('MySub', SUB_TYPE, SUB_DESIRED, SUB_WRITTEN, {
            attributeChanges: [
              { attribute: 'DeletionPolicy', oldValue: 'Delete', newValue: 'Retain' },
            ],
          })
        );

        await makeEngine().deploy(stackName, subTemplate);

        expect(mockProvider.update).not.toHaveBeenCalled();
        expect(mockProvider.delete).not.toHaveBeenCalled();
        expect(mockProvider.create).not.toHaveBeenCalled();
        const saved = (mockStateBackend.saveState.mock.calls.at(-1)![2] as StackState)
          .resources['MySub']!;
        expect(saved.deletionPolicy).toBe('Retain');
        expect(saved.physicalId).toBe(SUB_ARN);
        expect(saved.properties).toEqual(SUB_WRITTEN);
        // `toEqual` ignores `undefined`-valued own keys; `toStrictEqual` rejects the persisted
        // null-prototype bag.
        expect(Reflect.ownKeys(saved.properties).map(String).sort()).toEqual(
          Object.keys(SUB_WRITTEN).sort()
        );
      });
    });
  });

  describe('the engine WIRES the allow set into the diff', () => {
    it("passes the registry's allow set as calculateDiff's 5th argument", async () => {
      mockStateBackend.getState.mockResolvedValue({ state: priorState(), etag: 'etag-old' });
      mockProvider.update.mockResolvedValue({
        physicalId: PHYSICAL_ID,
        wasReplaced: false,
        attributes: {},
      });
      mockDiffCalculator.calculateDiff.mockResolvedValue(changeMap('UPDATE'));

      await makeEngine().deploy(stackName, template);

      const call = mockDiffCalculator.calculateDiff.mock.calls.at(-1)!;
      expect(call[4]).toBeInstanceOf(Set);
      expect(Array.from(call[4] as Set<string>)).toEqual([`${RESOURCE_TYPE}:${DROPPED}`]);
      expect(mockProviderRegistry.getAllowedUnsupportedProperties).toHaveBeenCalled();
    });
  });
});
