/**
 * go-to-k/cdkd#8609, end to end through `DeployEngine.deploy` with the REAL
 * `DiffCalculator`, `DagBuilder` and `IntrinsicFunctionResolver`: a
 * create-only value that moves only once resolved (a custom resource's
 * attribute changed in this deploy) is replaced, as CloudFormation replaces
 * it, whatever the diff previewed; an unmoved one, and a moved MUTABLE
 * sibling, keep the in-place update.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { getLogger } from '../../../src/utils/logger.js';
import { previewReadersReplacedBy } from '../../../src/deployment/deploy-engine/execute/fallback-replaced-readers.js';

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

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));

// DescribeType answers from the committed create-only AND write-only snapshots.
vi.mock('../../../src/utils/aws-clients.js', async () => {
  const { CREATE_ONLY_PATHS_SNAPSHOT } = await import(
    '../../../src/provisioning/create-only-snapshot.generated.js'
  );
  const { WRITE_ONLY_PATHS_SNAPSHOT } = await import(
    '../../../src/provisioning/write-only-snapshot.generated.js'
  );
  const pointers = (paths: ReadonlyArray<readonly string[]>): string[] =>
    paths.map((path) => `/properties/${path.join('/')}`);
  return {
    getAwsClients: () => ({
      cloudFormation: {
        send: vi.fn((command: { input?: { TypeName?: string } }) => {
          const type = command.input?.TypeName ?? '';
          const paths = CREATE_ONLY_PATHS_SNAPSHOT.get(type);
          if (paths === undefined) {
            return Promise.reject(
              Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
                name: 'AccessDeniedException',
                $metadata: { httpStatusCode: 403 },
              })
            );
          }
          return Promise.resolve({
            Schema: JSON.stringify({
              createOnlyProperties: pointers(paths),
              writeOnlyProperties: pointers(WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
            }),
          });
        }),
      },
      sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    }),
  };
});

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

// A passthrough spy: the late question's reader preview may read schemas, so
// it must run only when the question is asked.
vi.mock('../../../src/deployment/deploy-engine/execute/fallback-replaced-readers.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../src/deployment/deploy-engine/execute/fallback-replaced-readers.js')
    >();
  return { ...actual, previewReadersReplacedBy: vi.fn(actual.previewReadersReplacedBy) };
});

const STACK = 'create-only-backstop-stack';
const REGION = 'us-east-1';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:h';
const ARN_A = 'arn:aws:kinesis:us-east-1:123456789012:stream/s-a';
const ARN_B = 'arn:aws:kinesis:us-east-1:123456789012:stream/s-b';
const ROLE = 'arn:aws:iam::123456789012:role/fh';

interface Case {
  readonly name: string;
  readonly type: string;
  /** The diff previews the replacement (a nested ceiling): the up-front prompt asks. */
  readonly previewed?: true;
  /** The reader's template properties: `cr` is the custom resource's attribute read. */
  readonly properties: (cr: unknown) => Record<string, unknown>;
  /** The recorded properties for a resolved attribute value. */
  readonly recorded: (value: string) => Record<string, unknown>;
}

const GLUE_INPUT = (name: unknown, description: unknown) => ({
  Name: name,
  Description: description,
  ConnectionType: 'JDBC',
  ConnectionProperties: { JDBC_CONNECTION_URL: 'jdbc:mysql://h:3306/db' },
});

/** Each shape: a create-only path holding the attribute, which the diff may or may not preview. */
const ASG_PROVIDER = (arn: unknown, draining: unknown) => ({
  AutoScalingGroupArn: arn,
  ManagedDraining: draining,
  ManagedTerminationProtection: 'DISABLED',
});

const CASES: readonly Case[] = [
  {
    // Nested create-only path of a property that is not write-only: the diff
    // previews a nested ceiling, which the engine keeps on a move there.
    name: 'a nested create-only path (ECS CapacityProvider AutoScalingGroupProvider.AutoScalingGroupArn)',
    type: 'AWS::ECS::CapacityProvider',
    previewed: true,
    properties: (cr) => ({ AutoScalingGroupProvider: ASG_PROVIDER(cr, 'ENABLED') }),
    recorded: (v) => ({ AutoScalingGroupProvider: ASG_PROVIDER(v, 'ENABLED') }),
  },
  {
    // Nested create-only path of a WRITE-ONLY property, recorded plain, so the
    // deploy compares it: the diff previews the ceiling.
    name: 'a nested create-only path of a write-only property (Glue ConnectionInput.Name)',
    type: 'AWS::Glue::Connection',
    previewed: true,
    properties: (cr) => ({ CatalogId: '123456789012', ConnectionInput: GLUE_INPUT(cr, 'd') }),
    recorded: (v) => ({ CatalogId: '123456789012', ConnectionInput: GLUE_INPUT(v, 'd') }),
  },
  {
    // Write-only whole create-only property built by a Fn::Join of a custom
    // resource's attribute, recorded plain: previewed likewise.
    name: 'a write-only create-only property built by Fn::Join (Firehose source)',
    type: 'AWS::KinesisFirehose::DeliveryStream',
    previewed: true,
    properties: (cr) => ({
      DeliveryStreamType: 'KinesisStreamAsSource',
      KinesisStreamSourceConfiguration: {
        KinesisStreamARN: { 'Fn::Join': ['', [cr]] },
        RoleARN: ROLE,
      },
    }),
    recorded: (v) => ({
      DeliveryStreamType: 'KinesisStreamAsSource',
      KinesisStreamSourceConfiguration: { KinesisStreamARN: v, RoleARN: ROLE },
    }),
  },
  {
    // A registry-classified conditional property: the diff's probe has no
    // values and answers in place; the backstop asks the rule with them.
    name: 'a create-only member under a conditional rule (Batch SpotIamFleetRole)',
    type: 'AWS::Batch::ComputeEnvironment',
    properties: (cr) => ({
      Type: 'MANAGED',
      ReplaceComputeEnvironment: false,
      ComputeResources: {
        Type: 'SPOT',
        AllocationStrategy: 'BEST_FIT',
        MinvCpus: 0,
        MaxvCpus: 4,
        SpotIamFleetRole: { 'Fn::Sub': ['${V}', { V: cr }] },
      },
    }),
    recorded: (v) => ({
      Type: 'MANAGED',
      ReplaceComputeEnvironment: false,
      ComputeResources: {
        Type: 'SPOT',
        AllocationStrategy: 'BEST_FIT',
        MinvCpus: 0,
        MaxvCpus: 4,
        SpotIamFleetRole: v,
      },
    }),
  },
  {
    // The real CDK shape: `spotFleetRole.roleArn` is a bare `Fn::GetAtt`.
    name: 'the same member as CDK emits it, a bare Fn::GetAtt (Batch SpotIamFleetRole)',
    type: 'AWS::Batch::ComputeEnvironment',
    properties: (cr) => ({
      Type: 'MANAGED',
      ReplaceComputeEnvironment: false,
      ComputeResources: {
        Type: 'SPOT',
        AllocationStrategy: 'BEST_FIT',
        MinvCpus: 0,
        MaxvCpus: 4,
        SpotIamFleetRole: cr,
      },
    }),
    recorded: (v) => ({
      Type: 'MANAGED',
      ReplaceComputeEnvironment: false,
      ComputeResources: {
        Type: 'SPOT',
        AllocationStrategy: 'BEST_FIT',
        MinvCpus: 0,
        MaxvCpus: 4,
        SpotIamFleetRole: v,
      },
    }),
  },
];

describe('DeployEngine - a create-only value that moves once resolved (go-to-k/cdkd#8609)', () => {
  let provider: Record<string, ReturnType<typeof vi.fn>>;
  let stateBackend: { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };
  // The state the last `arrange` served, for a case that edits it.
  let arranged: StackState;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = {
      create: vi.fn((logicalId: string) => Promise.resolve({ physicalId: `${logicalId}-new` })),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
    stateBackend = { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag-new') };
  });

  function crReturns(value: string): void {
    provider.update.mockImplementation((logicalId: string, physicalId: string) =>
      Promise.resolve(
        logicalId === 'Cr'
          ? { physicalId, wasReplaced: false, attributes: { V: value } }
          : { physicalId, wasReplaced: false }
      )
    );
  }

  function arrange(c: Case, readerEdit = false): CloudFormationTemplate {
    const recorded = c.recorded(ARN_A);
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: REGION,
      stackName: STACK,
      resources: {
        Cr: {
          physicalId: 'cr-1',
          resourceType: 'Custom::Thing',
          properties: { ServiceToken: TOKEN, Seed: 'a' },
          attributes: { V: ARN_A },
          dependencies: [],
        },
        Reader: {
          physicalId: 'reader-1',
          resourceType: c.type,
          properties: recorded,
          observedProperties: recorded,
          attributes: {},
          dependencies: ['Cr'],
        },
      },
      outputs: {},
      lastModified: 0,
    };
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-old' });
    arranged = state;
    const properties = c.properties({ 'Fn::GetAtt': ['Cr', 'V'] });
    if (readerEdit) properties['CdkdUnrelated'] = 'x';
    return {
      Resources: {
        Cr: { Type: 'Custom::Thing', Properties: { ServiceToken: TOKEN, Seed: 'b' } },
        Reader: { Type: c.type, Properties: properties },
      },
    };
  }

  function makeEngine(options: Record<string, unknown> = {}): DeployEngine {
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
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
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
  const warned = (needle: string): boolean =>
    (getLogger().warn as ReturnType<typeof vi.fn>).mock.calls.some((c) =>
      String(c[0]).includes(needle)
    );

  describe.each(CASES)('$name', (c) => {
    it('is REPLACED when the value it reads moved in this deploy', async () => {
      crReturns(ARN_B);
      await makeEngine().deploy(STACK, arrange(c));

      expect(callsFor(provider.update, 'Reader')).toHaveLength(0);
      expect(callsFor(provider.create, 'Reader')).toHaveLength(1);
      const created = callsFor(provider.create, 'Reader')[0]![2] as Record<string, unknown>;
      expect(JSON.stringify(created)).toContain(ARN_B);
      expect(callsFor(provider.delete, 'Reader')).toHaveLength(1);
    });

    it('is left alone when the value it reads did not move', async () => {
      crReturns(ARN_A);
      await makeEngine().deploy(STACK, arrange(c));

      expect(callsFor(provider.create, 'Reader')).toHaveLength(0);
      expect(callsFor(provider.delete, 'Reader')).toHaveLength(0);
    });

    it('is updated IN PLACE when only another property changed', async () => {
      crReturns(ARN_A);
      await makeEngine().deploy(STACK, arrange(c, true));

      expect(callsFor(provider.update, 'Reader')).toHaveLength(1);
      expect(callsFor(provider.create, 'Reader')).toHaveLength(0);
      expect(callsFor(provider.delete, 'Reader')).toHaveLength(0);
    });

    it('a declined question keeps the resource and says why', async () => {
      crReturns(ARN_B);
      const approve = vi.fn().mockResolvedValue(false);
      const run = makeEngine({ requireApproval: 'destructive', approveDeployment: approve }).deploy(
        STACK,
        arrange(c)
      );
      expect(callsFor(provider.create, 'Reader')).toHaveLength(0);
      if (c.previewed) {
        // The plan showed the replacement: the up-front prompt refuses it all.
        await expect(run).rejects.toThrow('was not approved');
        expect(callsFor(provider.update, 'Reader')).toHaveLength(0);
      } else {
        // Decided only once resolved: going on would record a value AWS does not hold.
        const error = await run.then(
          () => undefined,
          (thrown: Error) => thrown
        );
        expect(String((error?.cause as Error | undefined)?.message ?? error?.message)).toContain(
          'moved once resolved, and the replacement was not approved (--require-approval=destructive)'
        );
        // Otherwise rollback and the next deploy take the declined value for one that was sent.
        expect(isRefusedBeforeApplying(error, 'Reader')).toBe(true);
        const saved = stateBackend.saveState.mock.calls
          .flatMap((call) => call as unknown[])
          .filter((arg) => (arg as StackState | undefined)?.resources?.['Reader'] !== undefined)
          .map((arg) => (arg as StackState).resources['Reader']!.properties);
        expect(saved.every((bag) => !JSON.stringify(bag).includes(ARN_B))).toBe(true);
        expect(callsFor(provider.update, 'Reader')).toHaveLength(0);
      }
      expect(callsFor(provider.create, 'Reader')).toHaveLength(0);
      expect(callsFor(provider.delete, 'Reader')).toHaveLength(0);
      expect(approve).toHaveBeenCalled();
    });
  });

  it('the replacement goes through the stateful guard like a planned one', async () => {
    crReturns(ARN_B);
    const table: Case = {
      name: 'a Glue table name',
      type: 'AWS::Glue::Table',
      properties: (cr) => ({ CatalogId: '123456789012', DatabaseName: 'd', TableInput: { Name: cr } }),
      recorded: (v) => ({ CatalogId: '123456789012', DatabaseName: 'd', TableInput: { Name: v } }),
    };
    await expect(makeEngine().deploy(STACK, arrange(table))).rejects.toThrow(
      'Failed to update resource Reader'
    );
    expect(callsFor(provider.create, 'Reader')).toHaveLength(0);
    expect(callsFor(provider.delete, 'Reader')).toHaveLength(0);
    expect(callsFor(provider.update, 'Reader')).toHaveLength(0);
  });

  it('a nested ceiling is lowered when the path held its value and only a MUTABLE sibling moved', async () => {
    // Both members read the custom resource, so the diff raises the nested
    // ceiling; the handler moves only the attribute `ManagedDraining` reads.
    provider.update.mockImplementation((logicalId: string, physicalId: string) =>
      Promise.resolve(
        logicalId === 'Cr'
          ? { physicalId, wasReplaced: false, attributes: { V: ARN_A, W: 'DISABLED' } }
          : { physicalId, wasReplaced: false }
      )
    );
    const template = arrange(CASES[0]!);
    template.Resources['Reader']!.Properties = {
      AutoScalingGroupProvider: ASG_PROVIDER(
        { 'Fn::GetAtt': ['Cr', 'V'] },
        { 'Fn::GetAtt': ['Cr', 'W'] }
      ),
    };
    const recorded = { AutoScalingGroupProvider: ASG_PROVIDER(ARN_A, 'ENABLED') };
    const state = arranged;
    state.resources['Cr']!.attributes = { V: ARN_A, W: 'ENABLED' };
    state.resources['Reader']!.properties = recorded;
    state.resources['Reader']!.observedProperties = recorded;

    await makeEngine().deploy(STACK, template);

    expect(callsFor(provider.update, 'Reader')).toHaveLength(1);
    const sent = callsFor(provider.update, 'Reader')[0]![3] as Record<string, unknown>;
    expect(sent['AutoScalingGroupProvider']).toEqual(ASG_PROVIDER(ARN_A, 'DISABLED'));
    expect(callsFor(provider.create, 'Reader')).toHaveLength(0);
  });


  const warnLines = (needle: string): string[] =>
    (getLogger().warn as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.includes(needle));

  it('re-points the readers the plan never promoted: an updatable one in place, a create-only one replaced', async () => {
    crReturns(ARN_B);
    const firehose = CASES[2]!;
    const template = arrange(firehose);
    template.Resources['PlainReader'] = {
      Type: 'AWS::SSM::Parameter',
      Properties: { Name: '/r/plain', Type: 'String', Value: { Ref: 'Reader' } },
    };
    template.Resources['NameReader'] = {
      Type: 'AWS::SSM::Parameter',
      Properties: {
        Name: { 'Fn::Join': ['', ['/r/', { Ref: 'Reader' }]] },
        Type: 'String',
        Value: 'v',
      },
    };
    arranged.resources['PlainReader'] = {
      physicalId: '/r/plain',
      resourceType: 'AWS::SSM::Parameter',
      properties: { Name: '/r/plain', Type: 'String', Value: 'reader-1' },
      attributes: {},
      dependencies: ['Reader'],
    };
    arranged.resources['NameReader'] = {
      physicalId: '/r/reader-1',
      resourceType: 'AWS::SSM::Parameter',
      properties: { Name: '/r/reader-1', Type: 'String', Value: 'v' },
      attributes: {},
      dependencies: ['Reader'],
    };

    await makeEngine({ forceStatefulRecreation: true }).deploy(STACK, template);

    expect(callsFor(provider.create, 'Reader')).toHaveLength(1);
    const plain = callsFor(provider.update, 'PlainReader');
    expect(plain).toHaveLength(1);
    expect((plain[0]![3] as Record<string, unknown>)['Value']).toBe('Reader-new');
    const named = callsFor(provider.create, 'NameReader');
    expect(named).toHaveLength(1);
    expect((named[0]![2] as Record<string, unknown>)['Name']).toBe('/r/Reader-new');
  });

  it('a --recreate-via target is replaced by its flag: no second, late question', async () => {
    crReturns(ARN_B);
    const approve = vi.fn().mockResolvedValue(true);
    await makeEngine({
      requireApproval: 'destructive',
      approveDeployment: approve,
      recreateTargets: {
        stackName: STACK,
        viaCcApi: new Set<string>(['Reader']),
        viaSdkProvider: new Set<string>(),
      },
    }).deploy(STACK, arrange(CASES[2]!));

    expect(callsFor(provider.create, 'Reader')).toHaveLength(1);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(warnLines('moved once resolved')).toEqual([]);
  });

  it('an uncomparable nested ceiling is warned once (the backstop leaves a ceiling key to the lowering)', async () => {
    // The record and the attribute it was read from hold the path masked;
    // this deploy's value is plaintext, so the two cannot be compared.
    crReturns(ARN_B);
    const template = arrange(CASES[0]!);
    arranged.resources['Cr']!.attributes = { V: '***' };
    const masked = { AutoScalingGroupProvider: ASG_PROVIDER('***', 'ENABLED') };
    arranged.resources['Reader']!.properties = masked;
    arranged.resources['Reader']!.observedProperties = masked;
    template.Resources['Reader']!.Properties!['CdkdUnrelated'] = 'x';

    await makeEngine().deploy(STACK, template);

    expect(callsFor(provider.create, 'Reader')).toHaveLength(0);
    expect(warnLines('cannot tell whether it moved')).toHaveLength(1);
  });

  it('a nested ceiling over a fresh NoEcho value is warned and kept in place, with no readback', async () => {
    provider.update.mockImplementation((logicalId: string, physicalId: string) =>
      Promise.resolve(
        logicalId === 'Cr'
          ? { physicalId, wasReplaced: false, attributes: { V: ARN_A }, noEchoAttributes: true }
          : { physicalId, wasReplaced: false }
      )
    );
    const template = arrange(CASES[0]!);
    arranged.resources['Cr']!.attributes = { V: '***' };
    const masked = { AutoScalingGroupProvider: ASG_PROVIDER('***', 'ENABLED') };
    arranged.resources['Reader']!.properties = masked;
    arranged.resources['Reader']!.observedProperties = masked;
    template.Resources['Reader']!.Properties!['CdkdUnrelated'] = 'x';

    await makeEngine({ captureObservedState: false }).deploy(STACK, template);

    expect(callsFor(provider.create, 'Reader')).toHaveLength(0);
    expect(callsFor(provider.update, 'Reader')).toHaveLength(1);
    expect(provider.readCurrentState.mock.calls.filter((c) => c[1] === 'Reader')).toEqual([]);
    expect(warnLines('Reader: the create-only AutoScalingGroupProvider differs')).toHaveLength(1);
  });

  describe('the late question names the readers the cascade then replaces (go-to-k/cdkd#8609 M2)', () => {
    function withNameReader(): CloudFormationTemplate {
      crReturns(ARN_B);
      // A conditional rule: only the resolved value decides, so the question is late.
      const template = arrange(CASES[3]!);
      template.Resources['NameReader'] = {
        Type: 'AWS::SSM::Parameter',
        Properties: {
          Name: { 'Fn::Join': ['', ['/r/', { Ref: 'Reader' }]] },
          Type: 'String',
          Value: 'v',
        },
      };
      arranged.resources['NameReader'] = {
        physicalId: '/r/reader-1',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Name: '/r/reader-1', Type: 'String', Value: 'v' },
        attributes: {},
        dependencies: ['Reader'],
      };
      return template;
    }
    const named = (approve: ReturnType<typeof vi.fn>): string[] =>
      approve.mock.calls.flatMap((c) =>
        ((c[0] as { destructiveChanges: Array<{ logicalId: string }> }).destructiveChanges ?? []).map(
          (d) => d.logicalId
        )
      );

    it('one question lists the resource and its create-only reader; a yes replaces both', async () => {
      const approve = vi.fn().mockResolvedValue(true);
      await makeEngine({
        requireApproval: 'destructive',
        approveDeployment: approve,
        forceStatefulRecreation: true,
      }).deploy(STACK, withNameReader());

      expect(approve).toHaveBeenCalledTimes(1);
      expect(named(approve).sort()).toEqual(['NameReader', 'Reader']);
      expect(callsFor(provider.create, 'Reader')).toHaveLength(1);
      expect(callsFor(provider.create, 'NameReader')).toHaveLength(1);
    });

    it('with nothing to ask (--require-approval never), the readers are not previewed', async () => {
      await makeEngine({ forceStatefulRecreation: true }).deploy(STACK, withNameReader());

      expect(previewReadersReplacedBy).not.toHaveBeenCalled();
      expect(callsFor(provider.create, 'Reader')).toHaveLength(1);
      expect(callsFor(provider.create, 'NameReader')).toHaveLength(1);
    });

    it('a no keeps both in place', async () => {
      const approve = vi.fn().mockResolvedValue(false);
      await expect(
        makeEngine({
          requireApproval: 'destructive',
          approveDeployment: approve,
          forceStatefulRecreation: true,
        }).deploy(STACK, withNameReader())
      ).rejects.toThrow('Failed to update resource Reader');

      expect(named(approve).sort()).toEqual(['NameReader', 'Reader']);
      expect(callsFor(provider.create, 'Reader')).toHaveLength(0);
      expect(callsFor(provider.create, 'NameReader')).toHaveLength(0);
      expect(callsFor(provider.delete, 'Reader')).toHaveLength(0);
      expect(callsFor(provider.delete, 'NameReader')).toHaveLength(0);
    });
  });
});
