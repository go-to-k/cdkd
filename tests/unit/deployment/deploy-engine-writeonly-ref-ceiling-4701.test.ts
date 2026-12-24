/**
 * go-to-k/cdkd#4701, end to end through `DeployEngine.deploy` with the REAL
 * `DiffCalculator`, `DagBuilder` and resolver: a reader holding a REPLACED
 * resource as a plain `Ref` in a create-only property the schema also lists
 * WRITE-ONLY (`AWS::ApplicationAutoScaling::ScalingPolicy.ScalingTargetId`)
 * gets a replacement ceiling, and the engine settles it by comparing the
 * resolved value with the record, never by reading the write-only property
 * back: replaced when the value moved, updated in place when it did not.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import type { StackState } from '../../../src/types/state.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { DeployEngineOptions } from '../../../src/deployment/deploy-engine/options.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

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

// The live schemas, trimmed to the top-level keys this file reads.
vi.mock('../../../src/utils/aws-clients.js', () => {
  const live: Record<string, { createOnly: string[]; writeOnly: string[] }> = {
    'AWS::ApplicationAutoScaling::ScalingPolicy': {
      createOnly: ['PolicyName', 'ScalingTargetId'],
      writeOnly: ['ScalingTargetId'],
    },
    'AWS::ApplicationAutoScaling::ScalableTarget': {
      createOnly: ['ResourceId', 'ScalableDimension', 'ServiceNamespace'],
      writeOnly: ['RoleARN'],
    },
    'AWS::DataSync::LocationS3': {
      createOnly: ['S3BucketArn', 'Subdirectory'],
      writeOnly: ['S3BucketArn'],
    },
  };
  return {
    getAwsClients: () => ({
      cloudFormation: {
        send: vi.fn((command: { input?: { TypeName?: string } }) => {
          const schema = live[command.input?.TypeName ?? ''];
          if (schema === undefined) {
            return Promise.reject(
              Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
                name: 'AccessDeniedException',
                $metadata: { httpStatusCode: 403 },
              })
            );
          }
          return Promise.resolve({
            Schema: JSON.stringify({
              createOnlyProperties: schema.createOnly.map((key) => `/properties/${key}`),
              writeOnlyProperties: schema.writeOnly.map((key) => `/properties/${key}`),
            }),
          });
        }),
      },
      sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    }),
  };
});

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const STACK = 'writeonly-ref-ceiling-stack';
const REGION = 'us-east-1';
const DIMENSION = 'dynamodb:table:ReadCapacityUnits';
const OLD_TARGET = `table/t-a|${DIMENSION}|dynamodb`;
const NEW_TARGET = `table/t-b|${DIMENSION}|dynamodb`;

/** The target's create-only `ResourceId` changes, so the target is replaced. */
function template(): CloudFormationTemplate {
  return {
    Resources: {
      Target: {
        Type: 'AWS::ApplicationAutoScaling::ScalableTarget',
        Properties: {
          ResourceId: 'table/t-b',
          ScalableDimension: DIMENSION,
          ServiceNamespace: 'dynamodb',
          MinCapacity: 5,
          MaxCapacity: 10,
        },
      },
      Policy: {
        Type: 'AWS::ApplicationAutoScaling::ScalingPolicy',
        Properties: {
          PolicyName: 'p',
          PolicyType: 'TargetTrackingScaling',
          ScalingTargetId: { Ref: 'Target' },
          TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
        },
      },
    },
  };
}

function priorState(): StackState {
  const policy = {
    PolicyName: 'p',
    PolicyType: 'TargetTrackingScaling',
    ScalingTargetId: OLD_TARGET,
    TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
  };
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: {
      Target: {
        physicalId: OLD_TARGET,
        resourceType: 'AWS::ApplicationAutoScaling::ScalableTarget',
        properties: {
          ResourceId: 'table/t-a',
          ScalableDimension: DIMENSION,
          ServiceNamespace: 'dynamodb',
          MinCapacity: 5,
          MaxCapacity: 10,
        },
        attributes: {},
        dependencies: [],
      },
      Policy: {
        physicalId: `arn:aws:autoscaling:us-east-1:123456789012:scalingPolicy:x|${DIMENSION}`,
        resourceType: 'AWS::ApplicationAutoScaling::ScalingPolicy',
        properties: policy,
        observedProperties: policy,
        attributes: {},
        dependencies: ['Target'],
      },
    },
    outputs: {},
    lastModified: 0,
  };
}

describe('DeployEngine - a write-only create-only plain reference to a replaced resource (go-to-k/cdkd#4701)', () => {
  let provider: Record<string, ReturnType<typeof vi.fn>>;
  let stateBackend: { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    provider = {
      create: vi.fn(),
      update: vi.fn((_id: string, physicalId: string) =>
        Promise.resolve({ physicalId, wasReplaced: false })
      ),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
    stateBackend = {
      getState: vi.fn().mockResolvedValue({ state: priorState(), etag: 'etag-old' }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
    };
  });

  /** The new target comes back under `targetId`. */
  function targetCreatesAs(targetId: string): void {
    provider.create.mockImplementation((logicalId: string) =>
      Promise.resolve({ physicalId: logicalId === 'Target' ? targetId : `${logicalId}-new` })
    );
  }

  function makeEngine(options: Partial<DeployEngineOptions> = {}): DeployEngine {
    return new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false, ...options },
      REGION,
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
  }

  const callsFor = (fn: ReturnType<typeof vi.fn>, id: string): unknown[][] =>
    fn.mock.calls.filter((c) => c[0] === id);

  it('REPLACES the policy onto the new target when the target id moved', async () => {
    targetCreatesAs(NEW_TARGET);

    await makeEngine().deploy(STACK, template());

    const creates = callsFor(provider.create, 'Policy');
    expect(creates).toHaveLength(1);
    // (logicalId, resourceType, properties)
    expect((creates[0]![2] as Record<string, unknown>)['ScalingTargetId']).toBe(NEW_TARGET);
    expect(callsFor(provider.update, 'Policy')).toHaveLength(0);
  });

  /**
   * The lowering itself, on a write-only key: `Up` is replaced (its
   * create-only `QueueName` changed), and the location reads `Up.Label`
   * through a plain `Fn::GetAtt`. Whether the location must go too depends on
   * what the new `Up` reports.
   */
  describe('a plain Fn::GetAtt whose value the new upstream may or may not move', () => {
    const LOCATION_S3 = 'AWS::DataSync::LocationS3';
    function locationTemplate(): CloudFormationTemplate {
      return {
        Resources: {
          Up: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q-2' } },
          Location: {
            Type: LOCATION_S3,
            Properties: {
              S3BucketArn: { 'Fn::GetAtt': ['Up', 'Label'] },
              S3Config: { BucketAccessRoleArn: 'arn:role' },
              Tags: [{ Key: 'k', Value: 'v2' }],
            },
          },
        },
      };
    }
    function locationState(): StackState {
      const location = {
        S3BucketArn: 'label-1',
        S3Config: { BucketAccessRoleArn: 'arn:role' },
        Tags: [{ Key: 'k', Value: 'v1' }],
      };
      return {
        ...priorState(),
        resources: {
          Up: {
            physicalId: 'https://sqs/q-1',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'q-1' },
            attributes: { Label: 'label-1' },
            dependencies: [],
          },
          Location: {
            physicalId: 'arn:aws:datasync:us-east-1:123456789012:location/loc-1',
            resourceType: LOCATION_S3,
            properties: location,
            observedProperties: location,
            attributes: {},
            dependencies: ['Up'],
          },
        },
      };
    }
    function upCreates(label: string): void {
      provider.create.mockImplementation((logicalId: string) =>
        Promise.resolve(
          logicalId === 'Up'
            ? { physicalId: 'https://sqs/q-2', attributes: { Label: label } }
            : { physicalId: `${logicalId}-new` }
        )
      );
    }

    it('updates the location IN PLACE when the new upstream reports the same value', async () => {
      stateBackend.getState.mockResolvedValue({ state: locationState(), etag: 'e' });
      upCreates('label-1');

      await makeEngine().deploy(STACK, locationTemplate());

      expect(callsFor(provider.create, 'Up')).toHaveLength(1);
      expect(callsFor(provider.create, 'Location')).toHaveLength(0);
      const updates = callsFor(provider.update, 'Location');
      expect(updates).toHaveLength(1);
      expect((updates[0]![3] as Record<string, unknown>)['Tags']).toEqual([
        { Key: 'k', Value: 'v2' },
      ]);
    });

    it('REPLACES it when the new upstream reports a different value (the control)', async () => {
      stateBackend.getState.mockResolvedValue({ state: locationState(), etag: 'e' });
      upCreates('label-2');

      await makeEngine().deploy(STACK, locationTemplate());

      const creates = callsFor(provider.create, 'Location');
      expect(creates).toHaveLength(1);
      expect((creates[0]![2] as Record<string, unknown>)['S3BucketArn']).toBe('label-2');
      expect(callsFor(provider.update, 'Location')).toHaveLength(0);
    });
  });

  /**
   * go-to-k/cdkd#9079: the upstream is updated IN PLACE and its attribute moves
   * (or not). `Label` repeats the upstream's own property.
   */
  describe('an attribute of an upstream that is updated in place (go-to-k/cdkd#9079)', () => {
    const UP = 'AWS::Test::Up';
    const recorded = (label: string): StackState => {
      const location = { S3BucketArn: label, S3Config: { BucketAccessRoleArn: 'arn:role' } };
      return {
        ...priorState(),
        resources: {
          Up: {
            physicalId: 'up-1',
            resourceType: UP,
            properties: { Label: label, Size: 1 },
            attributes: { Label: label },
            dependencies: [],
          },
          Location: {
            physicalId: 'arn:aws:datasync:us-east-1:123456789012:location/loc-1',
            resourceType: 'AWS::DataSync::LocationS3',
            properties: location,
            observedProperties: location,
            attributes: {},
            dependencies: ['Up'],
          },
        },
      };
    };
    const desired = (label: unknown): CloudFormationTemplate => ({
      Parameters: { Hidden: { Type: 'String', NoEcho: true, Default: 'made-up-hidden' } },
      Resources: {
        Up: { Type: UP, Properties: { Label: label, Size: 2 } },
        Location: {
          Type: 'AWS::DataSync::LocationS3',
          Properties: {
            S3BucketArn: { 'Fn::GetAtt': ['Up', 'Label'] },
            S3Config: { BucketAccessRoleArn: 'arn:role' },
          },
        },
      },
    });
    const upReports = (label: string): void => {
      provider.update.mockImplementation((_id: string, physicalId: string) =>
        Promise.resolve({ physicalId, wasReplaced: false, attributes: { Label: label } })
      );
      provider.create.mockResolvedValue({ physicalId: 'loc-2' });
    };

    it('REPLACES the reader when the attribute moved', async () => {
      stateBackend.getState.mockResolvedValue({ state: recorded('label-1'), etag: 'e' });
      upReports('label-2');

      await makeEngine().deploy(STACK, desired('label-2'));

      expect(callsFor(provider.create, 'Location')).toHaveLength(1);
    });

    it('keeps the reader when the update leaves the attribute as it was', async () => {
      stateBackend.getState.mockResolvedValue({ state: recorded('label-1'), etag: 'e' });
      upReports('label-1');

      await makeEngine().deploy(STACK, desired('label-1'));

      expect(callsFor(provider.create, 'Location')).toHaveLength(0);
    });

    it('never replaces the reader for a NoEcho value AWS cannot confirm', async () => {
      stateBackend.getState.mockResolvedValue({ state: recorded('***'), etag: 'e' });
      upReports('made-up-hidden');

      await makeEngine().deploy(STACK, desired({ Ref: 'Hidden' }));

      expect(callsFor(provider.create, 'Location')).toHaveLength(0);
    });

    it('nor for one that reaches it through an attribute of another name', async () => {
      const NFS = 'AWS::DataSync::LocationNFS';
      const state = recorded('nfs://h/***');
      state.resources['Up'] = {
        physicalId: 'up-1',
        resourceType: NFS,
        properties: { ServerHostname: 'h', Subdirectory: '***' },
        attributes: { LocationUri: 'nfs://h/***' },
        dependencies: [],
      };
      stateBackend.getState.mockResolvedValue({ state, etag: 'e' });
      provider.update.mockImplementation((_id: string, physicalId: string) =>
        Promise.resolve({
          physicalId,
          wasReplaced: false,
          attributes: { LocationUri: 'nfs://h/made-up-hidden' },
        })
      );
      const template = desired('unused');
      template.Resources['Up'] = {
        Type: NFS,
        Properties: { ServerHostname: 'h', Subdirectory: { Ref: 'Hidden' } },
      };
      template.Resources['Location']!.Properties!['S3BucketArn'] = {
        'Fn::GetAtt': ['Up', 'LocationUri'],
      };

      await makeEngine().deploy(STACK, template);

      expect(callsFor(provider.create, 'Location')).toHaveLength(0);
    });

    it('tells the provider a hidden create-only value is unchanged, or it refuses the update', async () => {
      const state = recorded('***');
      state.resources['Location']!.properties = {
        ...state.resources['Location']!.properties,
        Tags: [{ Key: 'k', Value: 'a' }],
      };
      stateBackend.getState.mockResolvedValue({ state, etag: 'e' });
      upReports('made-up-hidden');
      const template = desired({ Ref: 'Hidden' });
      template.Resources['Location']!.Properties!['Tags'] = [{ Key: 'k', Value: 'b' }];

      await makeEngine().deploy(STACK, template);

      const [, , , sent, previous] = callsFor(provider.update, 'Location')[0] as unknown[] as [
        string,
        string,
        string,
        Record<string, unknown>,
        Record<string, unknown>,
      ];
      expect(sent['S3BucketArn']).toBe(previous['S3BucketArn']);
      const warned = vi.mocked(getLogger().warn).mock.calls.map(([message]) => String(message));
      expect(warned.filter((text) => /Location.*S3BucketArn/.test(text))).toHaveLength(1);
      expect(warned.join()).not.toContain('made-up-hidden');
      expect(sent['Tags']).not.toEqual(previous['Tags']);
    });

    it('keeps the MAC of a held property that also reads a NoEcho parameter', async () => {
      const state = recorded('***');
      const launchTemplate = { LaunchTemplateName: '***', Version: '***' };
      state.resources['Location'] = {
        physicalId: 'i-1',
        resourceType: 'AWS::EC2::Instance',
        properties: { LaunchTemplate: launchTemplate, Tags: [{ Key: 'k', Value: 'a' }] },
        attributes: {},
        dependencies: ['Up'],
      };
      stateBackend.getState.mockResolvedValue({ state, etag: 'e' });
      upReports('made-up-hidden');
      const template = desired({ Ref: 'Hidden' });
      template.Resources['Location'] = {
        Type: 'AWS::EC2::Instance',
        Properties: {
          LaunchTemplate: {
            LaunchTemplateName: { 'Fn::GetAtt': ['Up', 'Label'] },
            Version: { Ref: 'Hidden' },
          },
          Tags: [{ Key: 'k', Value: 'b' }],
        },
      };
      const engine = makeEngine();

      await engine.deploy(STACK, template);

      expect(callsFor(provider.create, 'Location')).toHaveLength(0);
      expect(engine['noEchoRun'].noEchoMacKept.get('Location')).toEqual(new Set(['LaunchTemplate']));
    });

    it('sends nothing when only a hidden create-only value was re-checked', async () => {
      stateBackend.getState.mockResolvedValue({ state: recorded('***'), etag: 'e' });
      upReports('made-up-hidden');

      await makeEngine().deploy(STACK, desired({ Ref: 'Hidden' }));

      expect(callsFor(provider.update, 'Location')).toHaveLength(0);
    });

    describe('a reader of a resource the plan may replace, beside a hidden attribute', () => {
      const run = async (reported: string, otherReplaced = false, joined = false): Promise<void> => {
        const state = recorded('label-1');
        // The update changes the property, so the plan expects the attribute to move.
        state.resources['Up']!.properties = { Label: 'earlier', Size: 1 };
        state.resources['Holder'] = {
          physicalId: 'holder-1',
          resourceType: UP,
          properties: { Label: '***' },
          attributes: { Label: '***' },
          dependencies: [],
        };
        const launchTemplate = { LaunchTemplateName: '***', Version: 'loc-1' };
        state.resources['Location']!.physicalId = 'loc-1';
        state.resources['Reader'] = {
          physicalId: 'i-1',
          resourceType: 'AWS::EC2::Instance',
          properties: { LaunchTemplate: launchTemplate },
          observedProperties: { LaunchTemplate: launchTemplate },
          attributes: {},
          dependencies: ['Holder', 'Location'],
        };
        stateBackend.getState.mockResolvedValue({ state, etag: 'e' });
        provider.update.mockImplementation((id: string, physicalId: string) =>
          Promise.resolve({
            physicalId,
            wasReplaced: false,
            attributes: { Label: id === 'Holder' ? 'made-up-hidden' : reported },
          })
        );
        provider.create.mockImplementation((id: string) =>
          Promise.resolve({ physicalId: `${id}-new`, attributes: {} })
        );
        const template = desired(reported);
        template.Resources['Reader'] = {
          Type: 'AWS::EC2::Instance',
          Properties: {
            LaunchTemplate: {
              LaunchTemplateName: { 'Fn::GetAtt': ['Holder', 'Label'] },
              Version: { Ref: 'Location' },
            },
          },
        };
        // After Reader, so the plan finds the Location row before the hidden one.
        template.Resources['Holder'] = { Type: UP, Properties: { Label: { Ref: 'Hidden' } } };
        if (joined) {
          state.resources['Reader']!.properties = { LaunchTemplate: { LaunchTemplateName: '***-loc-1' } };
          template.Resources['Reader']!.Properties = {
            LaunchTemplate: {
              LaunchTemplateName: {
                'Fn::Join': ['-', [{ 'Fn::GetAtt': ['Holder', 'Label'] }, { Ref: 'Location' }]],
              },
            },
          };
        }
        if (otherReplaced) {
          state.resources['Other'] = {
            physicalId: 'old-name',
            resourceType: 'AWS::CloudWatch::Alarm',
            properties: { AlarmName: 'old-name' },
            attributes: {},
            dependencies: [],
          };
          template.Resources['Other'] = {
            Type: 'AWS::CloudWatch::Alarm',
            Properties: { AlarmName: 'new-name' },
          };
          template.Resources['Reader']!.DependsOn = ['Other'];
        }
        await makeEngine().deploy(STACK, template);
      };

      it('is kept when the deploy keeps that resource', async () => {
        await run('label-1');
        expect(callsFor(provider.create, 'Location')).toHaveLength(0);
        expect(callsFor(provider.create, 'Reader')).toHaveLength(0);
      });

      it('is kept when the deploy replaces only another resource it depends on', async () => {
        await run('label-1', true);
        expect(callsFor(provider.create, 'Other')).toHaveLength(1);
        expect(callsFor(provider.create, 'Reader')).toHaveLength(0);
      });

      it('is REPLACED when the deploy replaces that resource', async () => {
        await run('label-2');
        expect(callsFor(provider.create, 'Location')).toHaveLength(1);
        expect(callsFor(provider.create, 'Reader')).toHaveLength(1);
      });

      it('is REPLACED too when the new id is joined to the hidden value', async () => {
        await run('label-2', false, true);
        expect(callsFor(provider.create, 'Reader')).toHaveLength(1);
      });
    });

    describe('a reader of a resource the deploy really replaces, beside a NoEcho parameter', () => {
      const run = async (reported: string): Promise<void> => {
        const state = recorded('1-a');
        const launchTemplate = { LaunchTemplateName: '***', Version: '1' };
        state.resources['Location'] = {
          physicalId: 'i-1',
          resourceType: 'AWS::EC2::Instance',
          properties: { LaunchTemplate: launchTemplate },
          observedProperties: { LaunchTemplate: launchTemplate },
          attributes: {},
          dependencies: ['Up'],
        };
        state.resources['Up']!.resourceType = 'AWS::CloudWatch::Alarm';
        state.resources['Up']!.properties = { AlarmName: 'old-name', Label: '1-a' };
        stateBackend.getState.mockResolvedValue({ state, etag: 'e' });
        provider.create.mockImplementation((id: string) =>
          Promise.resolve({ physicalId: `${id}-new`, attributes: { Label: reported } })
        );
        const template = desired(reported);
        template.Resources['Up'] = {
          Type: 'AWS::CloudWatch::Alarm',
          Properties: { AlarmName: 'new-name', Label: '1-a' },
        };
        template.Resources['Location'] = {
          Type: 'AWS::EC2::Instance',
          Properties: {
            LaunchTemplate: {
              LaunchTemplateName: { Ref: 'Hidden' },
              Version: {
                'Fn::Select': [0, { 'Fn::Split': ['-', { 'Fn::GetAtt': ['Up', 'Label'] }] }],
              },
            },
          },
        };
        await makeEngine().deploy(STACK, template);
        expect(callsFor(provider.create, 'Up')).toHaveLength(1);
      };

      it('is kept when the value it reads stayed', async () => {
        await run('1-b');
        expect(callsFor(provider.create, 'Location')).toHaveLength(0);
      });

      it('is REPLACED when the value it reads moved', async () => {
        await run('2-b');
        expect(callsFor(provider.create, 'Location')).toHaveLength(1);
      });
    });

    describe.each([
      ['a NoEcho parameter', { Ref: 'Hidden' }],
      ['an attribute that repeats a NoEcho value', { 'Fn::GetAtt': ['Holder', 'Label'] }],
    ])('beside %s in the same create-only property', (_name, templateName) => {
      const run = async (reported: string): Promise<void> => {
        const state = recorded('1-a');
        state.resources['Holder'] = {
          physicalId: 'holder-1',
          resourceType: UP,
          properties: { Label: '***' },
          attributes: { Label: '***' },
          dependencies: [],
        };
        const before = { LaunchTemplate: { LaunchTemplateName: '***', Version: '1' } };
        state.resources['Location'] = {
          physicalId: 'i-1',
          resourceType: 'AWS::EC2::Instance',
          properties: before,
          observedProperties: before,
          attributes: {},
          dependencies: ['Up', 'Holder'],
        };
        stateBackend.getState.mockResolvedValue({ state, etag: 'e' });
        provider.create.mockResolvedValue({ physicalId: 'i-2' });
        provider.update.mockImplementation((id: string, physicalId: string) =>
          Promise.resolve({
            physicalId,
            wasReplaced: false,
            attributes: { Label: id === 'Holder' ? 'made-up-hidden' : reported },
          })
        );
        const template = desired(reported);
        template.Resources['Holder'] = { Type: UP, Properties: { Label: { Ref: 'Hidden' } } };
        template.Resources['Location'] = {
          Type: 'AWS::EC2::Instance',
          Properties: {
            LaunchTemplate: {
              LaunchTemplateName: templateName,
              Version: {
                'Fn::Select': [0, { 'Fn::Split': ['-', { 'Fn::GetAtt': ['Up', 'Label'] }] }],
              },
            },
          },
        };
        await makeEngine().deploy(STACK, template);
      };

      it('keeps the reader when the part it reads stayed', async () => {
        await run('1-b');
        expect(callsFor(provider.create, 'Location')).toHaveLength(0);
      });

      it('REPLACES it when that part moved', async () => {
        await run('2-b');
        expect(callsFor(provider.create, 'Location')).toHaveLength(1);
      });
    });
  });

  describe('a NoEcho value read through another resource into a property AWS returns (go-to-k/cdkd#9086)', () => {
    const run = async (
      live: string,
      requireApproval: 'destructive' | 'any-change' | 'never',
      approves: boolean,
      shape: { returned?: string; recorded?: string; keyRenamed?: boolean; mixed?: boolean; recreate?: boolean; allow?: string; edited?: boolean; unsupported?: boolean; hiddenReader?: boolean; ownValue?: boolean; hiddenKey?: boolean } = {}
    ): Promise<ReturnType<typeof vi.fn>> => {
      const recordOf = (
        resourceType: string,
        physicalId: string,
        properties: Record<string, unknown>,
        dependencies: string[] = []
      ) => ({ resourceType, physicalId, properties, attributes: { Label: shape.recorded ?? '***' }, dependencies });
      stateBackend.getState.mockResolvedValue({
        etag: 'e',
        state: {
          version: STATE_SCHEMA_VERSION_CURRENT,
          region: REGION,
          stackName: STACK,
          outputs: {},
          lastModified: 0,
          resources: {
            Holder: recordOf('AWS::Test::Up', 'holder-1', { Label: '***' }),
            Instance: recordOf('AWS::EC2::Instance', 'i-1', {
              SubnetId: shape.recorded ?? '***',
              ...(shape.edited && { Monitoring: false }),
              ...(shape.hiddenKey && { KeyName: '***' }),
              ...(shape.keyRenamed && { KeyName: 'Key-old' }),
              ...(shape.mixed && {
                CpuOptions: { CoreCount: shape.recorded, ThreadsPerCore: '***' },
              }),
            }, ['Holder', 'Key']),
            Key: recordOf('AWS::EC2::KeyPair', 'Key-old', { KeyName: 'Key-old' }),
            Assoc: recordOf('AWS::EC2::EIPAssociation', 'as-1', { InstanceId: 'i-1' }, ['Instance']),
          },
        },
      });
      provider.readCurrentState.mockImplementation((_id: string, logicalId: string) =>
        Promise.resolve(logicalId === 'Instance'
            ? { SubnetId: live, ...(shape.hiddenKey && { KeyName: 'made-up-hidden' }) }
            : undefined)
      );
      provider.update.mockImplementation((id: string, physicalId: string) =>
        shape.unsupported && id === 'Instance'
          ? Promise.reject(
              Object.assign(new Error('no update handler'), { name: 'UnsupportedActionException' })
            )
          :
        Promise.resolve({ physicalId, wasReplaced: false, attributes: { Label: shape.returned ?? 'made-up-hidden' } })
      );
      provider.create.mockImplementation((id: string) =>
        Promise.resolve({ physicalId: `${id}-new`, attributes: {} })
      );
      const approve = vi.fn().mockResolvedValue(approves);
      await makeEngine({
        requireApproval,
        approveDeployment: approve,
        forceStatefulRecreation: shape.keyRenamed === true,
        ...(shape.allow && { allowChange: new ChangeAllowance([shape.allow]) }),
        ...(shape.recreate && {
          recreateTargets: {
            stackName: STACK,
            viaCcApi: new Set(['Instance']),
            viaSdkProvider: new Set<string>(),
          },
        }),
      }).deploy(STACK, {
        Parameters: { Hidden: { Type: 'String', NoEcho: true, Default: 'made-up-hidden' } },
        Resources: {
          Holder: { Type: 'AWS::Test::Up', Properties: { Label: { Ref: 'Hidden' } } },
          Instance: {
            Type: 'AWS::EC2::Instance',
            Properties: {
              SubnetId: shape.mixed
                ? 'subnet-old'
                : shape.ownValue
                  ? { Ref: 'Hidden' }
                  : { 'Fn::GetAtt': ['Holder', 'Label'] },
              ...(shape.mixed && {
                CpuOptions: {
                  CoreCount: { 'Fn::GetAtt': ['Holder', 'Label'] },
                  ThreadsPerCore: { Ref: 'Hidden' },
                },
              }),
              ...(shape.edited && { Monitoring: true }),
              ...(shape.hiddenKey && { KeyName: { Ref: 'Hidden' } }),
              ...(shape.keyRenamed && { KeyName: { Ref: 'Key' } }),
            },
          },
          Key: {
            Type: 'AWS::EC2::KeyPair',
            Properties: { KeyName: shape.keyRenamed ? 'Key-new' : 'Key-old' },
          },
          Assoc: {
            Type: 'AWS::EC2::EIPAssociation',
            Properties: {
              InstanceId: shape.hiddenReader
                ? { 'Fn::Join': ['-', [{ Ref: 'Hidden' }, { Ref: 'Instance' }]] }
                : { Ref: 'Instance' },
            },
          },
        },
      });
      return approve;
    };

    it('asks for no approval while AWS holds the value', async () => {
      const approve = await run('made-up-hidden', 'destructive', false);
      expect(approve).not.toHaveBeenCalled();
      expect(provider.create).not.toHaveBeenCalled();
      expect(callsFor(provider.update, 'Instance')).toHaveLength(0);
    });

    it('asks once the value moved, naming the readers, and replaces them all', async () => {
      const approve = await run('earlier', 'destructive', true);
      expect(approve).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(approve.mock.calls)).toContain('Assoc');
      expect(JSON.stringify(approve.mock.calls)).not.toContain('made-up-hidden');
      expect(callsFor(provider.create, 'Instance')).toHaveLength(1);
      expect(callsFor(provider.create, 'Assoc')).toHaveLength(1);
    });

    it('stops, and changes nothing there, when the replacement is declined', async () => {
      const error = await run('earlier', 'destructive', false).then(
        () => undefined,
        (thrown: Error) => thrown
      );
      expect((error?.cause as Error | undefined)?.message).toMatch(/SubnetId.*not approved/);
      expect(isRefusedBeforeApplying(error, 'Instance')).toBe(true);
      expect(JSON.stringify((error?.cause as Error).message)).not.toContain('made-up-hidden');
      expect(callsFor(provider.create, 'Instance')).toHaveLength(0);
      expect(callsFor(provider.create, 'Assoc')).toHaveLength(0);
      expect(callsFor(provider.update, 'Instance')).toHaveLength(0);
    });

    it('asks before the deploy for a --recreate-via-cc-api target, moved or not', async () => {
      await expect(
        run('made-up-hidden', 'destructive', false, { recreate: true })
      ).rejects.toThrow('was not approved');
      expect(provider.update).not.toHaveBeenCalled();
      expect(provider.create).not.toHaveBeenCalled();
    });

    it('replaces a moved value without a question when none is required', async () => {
      const approve = await run('earlier', 'never', false);
      expect(approve).not.toHaveBeenCalled();
      expect(callsFor(provider.create, 'Instance')).toHaveLength(1);
      expect(callsFor(provider.create, 'Assoc')).toHaveLength(1);
    });

    it('fails, and records nothing new, when a readable move is declined', async () => {
      const error = await run('subnet-old', 'destructive', false, {
        recorded: 'subnet-old',
        returned: 'subnet-new',
      }).then(
        () => undefined,
        (thrown: Error) => thrown
      );
      expect((error?.cause as Error | undefined)?.message).toMatch(
        /create-only SubnetId moved.*not approved/
      );
      // Otherwise rollback and the next deploy take the declined value for one that was sent.
      expect(isRefusedBeforeApplying(error, 'Instance')).toBe(true);
      expect(callsFor(provider.create, 'Instance')).toHaveLength(0);
      expect(callsFor(provider.update, 'Instance')).toHaveLength(0);
      const saved = stateBackend.saveState.mock.calls.map(
        (call) =>
          (call.find((arg: unknown) => (arg as { resources?: unknown })?.resources) as StackState)
            .resources['Instance']?.properties['SubnetId']
      );
      expect(saved.every((value) => value === 'subnet-old')).toBe(true);
    });

    it('asks when a readable part moves beside a NoEcho parameter in one property', async () => {
      await expect(
        run('subnet-old', 'destructive', false, {
          recorded: 'subnet-old',
          returned: 'subnet-new',
          mixed: true,
        })
      ).rejects.toMatchObject({
        cause: { message: expect.stringMatching(/create-only CpuOptions moved.*not approved/) },
      });
      expect(callsFor(provider.create, 'Instance')).toHaveLength(0);
    });

    it('asks nothing about a readable part --allow-change covers', async () => {
      const approve = await run('subnet-old', 'destructive', false, {
        recorded: 'subnet-old',
        returned: 'subnet-new',
        mixed: true,
        allow: 'AWS::EC2::Instance#CpuOptions',
      }).then(
        (asked) => asked,
        (error: Error) => String((error.cause as Error | undefined)?.message ?? error.message)
      );
      expect(approve).toEqual(expect.any(Function));
      expect(callsFor(provider.create, 'Instance')).toHaveLength(1);
    });

    it.each(['destructive', 'any-change'] as const)(
      'asks nothing at %s about a hidden move --allow-change covers beside another edit',
      async (level) => {
        const approve = await run('earlier', level, true, {
          edited: true,
          allow: 'AWS::EC2::*#{SubnetId,InstanceId}',
        });
        expect(approve).toHaveBeenCalledTimes(level === 'destructive' ? 0 : 1);
        expect(callsFor(provider.create, 'Instance')).toHaveLength(1);
      }
    );

    it.each([
      ['the property that moved', 'SubnetId', 0],
      ['only the property that stayed', 'KeyName', 1],
    ])('with two hidden properties and --allow-change for %s', async (_name, path, questions) => {
      const approve = await run('earlier', 'destructive', true, {
        hiddenKey: true,
        allow: `AWS::EC2::*#{${path},InstanceId}`,
      });
      expect(approve).toHaveBeenCalledTimes(questions);
      expect(callsFor(provider.create, 'Instance')).toHaveLength(1);
    });

    it('asks before replacing a resource AWS cannot update in place, though its value stayed', async () => {
      const error = await run('made-up-hidden', 'destructive', false, {
        edited: true,
        unsupported: true,
      }).then(
        () => undefined,
        (thrown: Error) => thrown
      );
      expect((error?.cause as Error | undefined)?.message).toMatch(
        /Instance: AWS cannot make this change in place, and.*not approved/
      );
      expect(callsFor(provider.create, 'Instance')).toHaveLength(0);
      expect(callsFor(provider.create, 'Assoc')).toHaveLength(0);
    });

    it.each([
      [true, 1],
      [false, 0],
    ])('asks there too when the plan would not have listed it, answer %s', async (answer, created) => {
      const outcome = await run('made-up-hidden', 'destructive', answer, {
        edited: true,
        unsupported: true,
        ownValue: true,
      }).catch((thrown: Error) => thrown);
      if (outcome instanceof Error) {
        expect((outcome.cause as Error).message).toMatch(/Instance was not replaced/);
      } else {
        expect(outcome).toHaveBeenCalledTimes(1);
      }
      expect(outcome instanceof Error).toBe(!answer);
      expect(callsFor(provider.create, 'Instance')).toHaveLength(created);
    });

    it('replaces that resource once approved, with one question naming its reader', async () => {
      const approve = await run('made-up-hidden', 'destructive', true, {
        edited: true,
        unsupported: true,
      });
      expect(approve).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(approve.mock.calls)).toContain('Assoc');
      expect(callsFor(provider.create, 'Instance')).toHaveLength(1);
    });

    it('names a reader that takes the hidden value itself, too', async () => {
      const approve = await run('earlier', 'destructive', true, { hiddenReader: true });
      expect(approve).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(approve.mock.calls)).toContain('Assoc');
      expect(callsFor(provider.create, 'Assoc')).toHaveLength(1);
    });

    it('asks no second question when another row already replaces the resource', async () => {
      const approve = await run('earlier', 'destructive', true, { keyRenamed: true });
      expect(approve).toHaveBeenCalledTimes(1);
      expect(callsFor(provider.create, 'Instance')).toHaveLength(1);
    });
  });
});
