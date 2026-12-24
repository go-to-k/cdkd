/**
 * go-to-k/cdkd#9140: a failed deploy makes launch template version 2 and its rollback version 3.
 * Going back to the original template must keep the instance launched from version 1, and a later
 * change of the launch template must still replace it. Driven through `DeployEngine.deploy` with the
 * real `DiffCalculator`, `DagBuilder`, resolver and rollback replay, over one persisted state.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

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

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        ),
    },
    sts: { send: () => Promise.resolve({ Account: '123456789012' }) },
  }),
}));

vi.mock('p-limit', () => ({ default: () => <T>(fn: () => T) => fn() }));

const REGION = 'us-east-1';
const version = { 'Fn::GetAtt': ['Lt', 'LatestVersionNumber'] };

const template = (
  instanceType: string,
  extra: { failing?: boolean; pinned?: string } = {}
): CloudFormationTemplate => ({
  Resources: {
    Lt: {
      Type: 'AWS::EC2::LaunchTemplate',
      Properties: { LaunchTemplateData: { ImageId: 'ami-1', InstanceType: instanceType } },
    },
    Inst: {
      Type: 'AWS::EC2::Instance',
      Properties: {
        LaunchTemplate: { LaunchTemplateId: { Ref: 'Lt' }, Version: extra.pinned ?? version },
      },
    },
    Asg: {
      Type: 'AWS::AutoScaling::AutoScalingGroup',
      Properties: {
        MinSize: '0',
        MaxSize: '0',
        LaunchTemplate: { LaunchTemplateId: { Ref: 'Lt' }, Version: version },
      },
    },
    ...(extra.failing && {
      Failing: {
        Type: 'AWS::SQS::Queue',
        Properties: { QueueName: 'failing' },
        DependsOn: ['Asg', 'Inst'],
      },
    }),
  },
  Outputs: { Version: { Value: version, Export: { Name: 'LtVersion' } } },
});

describe('DeployEngine - a rolled-back launch template and its readers (#9140)', () => {
  let state: StackState | undefined;
  let latest: number;
  let created: Record<string, number>;
  let updated: string[];
  let provider: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    state = undefined;
    latest = 1;
    created = {};
    updated = [];
    const attributes = (logicalId: string) =>
      logicalId === 'Lt'
        ? { LatestVersionNumber: String(latest), DefaultVersionNumber: '1' }
        : {};
    provider = {
      create: vi.fn((logicalId: string) => {
        if (logicalId === 'Failing') {
          return Promise.reject(Object.assign(new Error('refused'), { name: 'InvalidAttributeValue' }));
        }
        created[logicalId] = (created[logicalId] ?? 0) + 1;
        return Promise.resolve({
          physicalId: `${logicalId.toLowerCase()}-${created[logicalId]}`,
          attributes: attributes(logicalId),
        });
      }),
      update: vi.fn((logicalId: string, physicalId: string) => {
        updated.push(logicalId);
        if (logicalId === 'Lt') latest++;
        return Promise.resolve({ physicalId, wasReplaced: false, attributes: attributes(logicalId) });
      }),
      delete: vi.fn(() => Promise.resolve()),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn(() => Promise.resolve(undefined)),
    };
  });

  async function deploy(desired: CloudFormationTemplate): Promise<void> {
    const engine = new DeployEngine(
      {
        getState: () => Promise.resolve(state && { state: structuredClone(state), etag: 'etag' }),
        saveState: (_stack: string, _region: string, next: StackState) => {
          state = structuredClone(next);
          return Promise.resolve('etag');
        },
        readOwnStateWrite: () => Promise.resolve({ kind: 'own', etag: 'etag' }),
        stackInstanceIdForFirstWrite: () => Promise.resolve(undefined),
        listStacks: () => Promise.resolve([]),
        stackRef: (stack: string, region: string) => `${stack} (${region})`,
      } as never,
      {
        acquireLockWithRetry: () => Promise.resolve(true),
        releaseLock: () => Promise.resolve(undefined),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: () => provider,
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: () => [],
        validateResourceTypes: () => undefined,
        validateResourceProperties: () => undefined,
      } as never,
      { dryRun: false },
      REGION,
      {
        updateForStack: () => Promise.resolve(undefined),
        prefetch: () => Promise.resolve(undefined),
        lookup: () => Promise.resolve(null),
        patchEntry: () => Promise.resolve(undefined),
      } as never
    );
    updated = [];
    await engine.deploy('lt-stack', desired);
  }

  const recorded = (logicalId: string): string | undefined =>
    (state!.resources[logicalId]!.properties['LaunchTemplate'] as { Version?: string }).Version;

  async function rolledBack(): Promise<string> {
    await deploy(template('t3.micro'));
    const instance = state!.resources['Inst']!.physicalId;
    await expect(deploy(template('t3.small', { failing: true }))).rejects.toThrow('Failed to create resource Failing');
    expect(latest).toBeGreaterThanOrEqual(3);
    return instance;
  }

  it('keeps every reader on the original template, with nothing to update', async () => {
    await rolledBack();
    const instance = state!.resources['Inst']!.physicalId;
    const creates = provider.create!.mock.calls.length;
    expect(state!.resources['Lt']!.attributes?.['LatestVersionNumber']).toBe('1');
    await deploy(template('t3.micro'));
    expect(updated).toEqual([]);
    expect(provider.create!.mock.calls.length).toBe(creates);
    expect(state!.resources['Inst']!.physicalId).toBe(instance);
    expect([recorded('Inst'), recorded('Asg')]).toEqual(['1', '1']);
    expect(state!.outputs).toEqual({ Version: '1', LtVersion: '1' });
  });

  it('keeps them after a second failed deploy', async () => {
    await rolledBack();
    await expect(deploy(template('t3.large', { failing: true }))).rejects.toThrow('Failed to create resource Failing');
    expect(latest).toBe(5);
    await deploy(template('t3.micro'));
    expect(updated).toEqual([]);
    expect(recorded('Inst')).toBe('1');
  });

  it('moves every reader when a later deploy changes the launch template', async () => {
    await rolledBack();
    const instance = state!.resources['Inst']!.physicalId;
    await deploy(template('t3.small'));
    expect(latest).toBe(4);
    expect(updated).toEqual(expect.arrayContaining(['Lt', 'Asg']));
    expect(state!.resources['Inst']!.physicalId).not.toBe(instance);
    expect([recorded('Inst'), recorded('Asg')]).toEqual(['4', '4']);
    expect(state!.outputs).toEqual({ Version: '4', LtVersion: '4' });
  });

  it('replaces a reader whose own declaration changed to a literal version', async () => {
    await rolledBack();
    const instance = state!.resources['Inst']!.physicalId;
    await deploy(template('t3.micro', { pinned: '3' }));
    expect(state!.resources['Inst']!.physicalId).not.toBe(instance);
    expect(recorded('Inst')).toBe('3');
    expect(recorded('Asg')).toBe('1');
  });
});
