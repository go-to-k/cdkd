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
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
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

type Bag = Record<string, unknown>;

const REGION = 'us-east-1';
const version = { 'Fn::GetAtt': ['Lt', 'LatestVersionNumber'] };

const revision = { 'Fn::GetAtt': ['Sm', 'StateMachineRevisionId'] };

const template = (
  instanceType: string,
  extra: {
    failing?: boolean;
    pinned?: string;
    maxSize?: string;
    imageId?: string;
    another?: boolean;
    description?: string;
    tag?: string;
    imports?: boolean;
    custom?: string;
  } = {}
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
        ...(extra.imageId && { ImageId: extra.imageId }),
      },
    },
    Asg: {
      Type: 'AWS::AutoScaling::AutoScalingGroup',
      Properties: {
        MinSize: '0',
        MaxSize: extra.maxSize ?? '0',
        LaunchTemplate: {
          LaunchTemplateId: { Ref: 'Lt' },
          Version: version,
          ...(extra.imports && {
            Imported: { 'Fn::ImportValue': 'Shared' },
            Read: { 'Fn::GetStackOutput': { StackName: 'producer', OutputName: 'Out' } },
          }),
        },
      },
    },
    Sm: {
      Type: 'AWS::StepFunctions::StateMachine',
      Properties: {
        DefinitionString: instanceType,
        RoleArn: 'arn:aws:iam::123456789012:role/r',
        ...(extra.tag && { Tags: [{ Key: 'k', Value: extra.tag }] }),
      },
    },
    SmVersion: {
      Type: 'AWS::StepFunctions::StateMachineVersion',
      Properties: {
        StateMachineRevisionId: revision,
        ...(extra.description && { Description: extra.description }),
      },
    },
    ...(extra.custom && {
      Cr: { Type: 'Custom::Thing', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f', V: extra.custom } },
    }),
    ...(extra.another && {
      Another: {
        Type: 'AWS::EC2::Instance',
        Properties: { LaunchTemplate: { LaunchTemplateId: { Ref: 'Lt' }, Version: version } },
      },
      AnotherVersion: {
        Type: 'AWS::StepFunctions::StateMachineVersion',
        Properties: { StateMachineRevisionId: revision },
      },
    }),
    ...(extra.failing && {
      Failing: {
        Type: 'AWS::SQS::Queue',
        Properties: { QueueName: 'failing' },
        DependsOn: ['Asg', 'Inst', 'SmVersion'],
      },
    }),
  },
  Outputs: {
    Version: { Value: version, Export: { Name: 'LtVersion' } },
    ...(extra.custom && {
      Revision: {
        Value: { 'Fn::Join': ['/', [revision, { 'Fn::GetAtt': ['Cr', 'Out'] }]] },
        Export: { Name: 'SmRevision' },
      },
    }),
  },
});

describe('DeployEngine - a rolled-back launch template and its readers (#9140)', () => {
  let state: StackState | undefined;
  let latest: number;
  let revisions: number;
  let created: Record<string, number>;
  let updated: string[];
  let unanswered: boolean;
  let stale: boolean;
  let replaces: boolean;
  let refused: string | undefined;
  let producerReads: number;
  let consumes: string | undefined;
  let provider: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    state = undefined;
    latest = 1;
    revisions = 1;
    created = {};
    updated = [];
    unanswered = false;
    stale = false;
    replaces = false;
    refused = undefined;
    producerReads = 0;
    consumes = undefined;
    const attributes = (logicalId: string) =>
      logicalId === 'Lt'
        ? { LatestVersionNumber: String(latest), DefaultVersionNumber: '1' }
        : logicalId === 'Sm'
          ? { StateMachineRevisionId: `rev-${revisions}` }
          : logicalId === 'Cr'
            ? { Out: 'same' }
            : {};
    provider = {
      create: vi.fn((logicalId: string, _type: string, properties: Record<string, unknown>) => {
        const revisionId = properties['StateMachineRevisionId'];
        if (revisionId !== undefined && revisionId !== `rev-${revisions}`) {
          return Promise.reject(new Error(`ConflictException: ${String(revisionId)} is not current`));
        }
        if (logicalId === 'Failing') {
          return Promise.reject(Object.assign(new Error('refused'), { name: 'InvalidAttributeValue' }));
        }
        created[logicalId] = (created[logicalId] ?? 0) + 1;
        return Promise.resolve({
          physicalId: `${logicalId.toLowerCase()}-${created[logicalId]}`,
          attributes: attributes(logicalId),
        });
      }),
      update: vi.fn((logicalId: string, physicalId: string, _type: string, next: Bag, previous: Bag) => {
        if (logicalId === refused && next['MaxSize'] === '0') {
          return Promise.reject(Object.assign(new Error('refused'), { name: 'ValidationError' }));
        }
        updated.push(logicalId);
        if (logicalId === 'Lt' && replaces) {
          latest = 1;
          return Promise.resolve({ physicalId: 'lt-new', wasReplaced: true, attributes: attributes(logicalId) });
        }
        if (logicalId === 'Lt') latest++;
        const read = attributes(logicalId);
        // A change of the tags alone makes no revision.
        if (logicalId === 'Sm' && next['DefinitionString'] !== previous['DefinitionString']) revisions++;
        if (logicalId === 'Sm' && unanswered) return Promise.resolve({ physicalId, wasReplaced: false });
        return Promise.resolve({ physicalId, wasReplaced: false, attributes: stale ? read : attributes(logicalId) });
      }),
      delete: vi.fn(() => Promise.resolve()),
      getAttribute: vi.fn(),
      import: vi.fn(({ logicalId, knownPhysicalId }: { logicalId: string; knownPhysicalId: string }) =>
        Promise.resolve({ physicalId: knownPhysicalId, attributes: attributes(logicalId) })
      ),
      readCurrentState: vi.fn(() => Promise.resolve(undefined)),
    };
  });

  async function deploy(desired: CloudFormationTemplate, options = {}): Promise<void> {
    const engine = new DeployEngine(
      {
        getState: (stack: string) => {
          if (stack !== 'producer') {
            return Promise.resolve(state && { state: structuredClone(state), etag: 'etag' });
          }
          producerReads++;
          const record = { physicalId: 'p', resourceType: 'AWS::SSM::Parameter', properties: {} };
          const consumed = { sourceStack: 'lt-stack', sourceRegion: REGION, exportName: consumes };
          return Promise.resolve({
            state: {
              version: 19,
              stackName: stack,
              region: REGION,
              resources: { Reader: record },
              outputs: { Out: 'shared', Shared: 'shared' },
              exportNames: ['Shared'],
              ...(consumes && { imports: [consumed] }),
              lastModified: 1,
            },
            etag: 'etag',
          });
        },
        saveState: (_stack: string, _region: string, next: StackState) => {
          state = structuredClone(next);
          return Promise.resolve('etag');
        },
        readOwnStateWrite: () => Promise.resolve({ kind: 'own', etag: 'etag' }),
        stackInstanceIdForFirstWrite: () => Promise.resolve('11111111-2222-4333-8444-555555555555'),
        listStacks: () => Promise.resolve([{ stackName: 'producer', region: REGION }]),
        loadRollbackJournal: () => Promise.resolve(null),
        rollbackJournalReadAbsent: () => false,
        purgeRollbackJournalVersions: () => Promise.resolve(undefined),
        appendRollbackJournalSegment: () => Promise.resolve(undefined),
        popRollbackJournalSegment: () => Promise.resolve(undefined),
        deleteRollbackJournal: () => Promise.resolve(undefined),
        stackRef: (stack: string, region: string) => `${stack} (${region})`,
      } as never,
      {
        acquireLockWithRetry: () => Promise.resolve(true),
        listRetiringExports: async () => undefined,
        releaseLock: () => Promise.resolve(undefined),
        getLockInfo: async () => null,
        isLockExpired: () => false,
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
      { dryRun: false, ...options },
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
    expect(state!.resources['Lt']!.attributes?.['LatestVersionNumber']).toBe('3');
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

  const idOf = (logicalId: string): string => state!.resources[logicalId]!.physicalId;

  it('keeps a published state machine version, and publishes the next change', async () => {
    await rolledBack();
    const published = idOf('SmVersion');
    expect(state!.resources['Sm']!.attributes).toEqual({ StateMachineRevisionId: 'rev-3' });
    await deploy(template('t3.micro'));
    expect(idOf('SmVersion')).toBe(published);
    await deploy(template('t3.small'));
    expect(idOf('SmVersion')).not.toBe(published);
    expect(state!.resources['SmVersion']!.properties['StateMachineRevisionId']).toBe('rev-4');
  });

  it('keeps a reader over updates of the state machine that make no revision', async () => {
    await rolledBack();
    const published = idOf('SmVersion');
    for (const tag of ['a', 'a', 'b', 'b']) {
      await deploy(template('t3.micro', { tag }));
      expect(idOf('SmVersion')).toBe(published);
      expect(state!.resources['Sm']!.sameContentVersions).toEqual({
        StateMachineRevisionId: { current: 'rev-3', earlier: ['rev-1'] },
      });
    }
    await expect(deploy(template('t3.small', { failing: true, tag: 'c' }))).rejects.toThrow('Failed to create');
    await deploy(template('t3.micro', { tag: 'b' }));
    expect(updated).toEqual([]);
    expect(idOf('SmVersion')).toBe(published);
    await deploy(template('t3.small', { tag: 'b' }));
    expect(idOf('SmVersion')).not.toBe(published);
    expect(state!.resources['Sm']!.sameContentVersions).toBeUndefined();
  });

  it('claims nothing from a revision that a stale read answered', async () => {
    await rolledBack();
    const published = idOf('SmVersion');
    stale = true;
    // AWS refuses to publish from the revision the stale read names.
    await expect(deploy(template('t3.large'))).rejects.toThrow('Failed to update resource SmVersion');
    stale = false;
    expect(idOf('SmVersion')).toBe(published);
  });

  it('starts a replaced launch template without a claim', async () => {
    await deploy(template('t3.micro'));
    replaces = true;
    await deploy(template('t3.small'));
    replaces = false;
    expect(state!.resources['Lt']!.physicalId).toBe('lt-new');
    expect(state!.resources['Lt']!.sameContentVersions).toBeUndefined();
  });

  it('keeps an imported revision when the export is compared after the updates', async () => {
    const extra = { custom: 'a' };
    await deploy(template('t3.micro', extra));
    await expect(deploy(template('t3.small', { ...extra, failing: true }))).rejects.toThrow('Failed to create');
    consumes = 'SmRevision';
    await deploy(template('t3.micro', { custom: 'b', tag: 'a' }));
    expect([...updated].sort()).toEqual(['Cr', 'Sm']);
    expect(state!.outputs!['SmRevision']).toBe('rev-1/same');
  });

  it('claims nothing from a revision an update made without answering it', async () => {
    await deploy(template('t3.micro'));
    unanswered = true;
    await deploy(template('t3.small'));
    unanswered = false;
    expect(state!.resources['Sm']!.attributes).toEqual({ StateMachineRevisionId: 'rev-1' });
    await expect(deploy(template('t3.large', { failing: true }))).rejects.toThrow('Failed to create');
    // The reader was published from the first content.
    const published = idOf('SmVersion');
    await deploy(template('t3.small'));
    expect(idOf('SmVersion')).not.toBe(published);
    expect(state!.resources['SmVersion']!.properties['StateMachineRevisionId']).toBe(`rev-${revisions}`);
  });

  it('gives a new reader the current version and keeps the others', async () => {
    await rolledBack();
    await deploy(template('t3.micro', { another: true }));
    expect(updated).toEqual([]);
    expect([recorded('Another'), recorded('Inst'), recorded('Asg')]).toEqual(['3', '1', '1']);
    expect(state!.resources['AnotherVersion']!.properties['StateMachineRevisionId']).toBe('rev-3');
    await deploy(template('t3.micro', { another: true }));
    expect(updated).toEqual([]);
    expect([recorded('Another'), recorded('Inst')]).toEqual(['3', '1']);
  });

  it('keeps the version of a reader another property updates in place', async () => {
    await rolledBack();
    await deploy(template('t3.micro', { maxSize: '1' }));
    expect(updated).toEqual(['Asg']);
    expect(recorded('Asg')).toBe('1');
    expect(state!.resources['Asg']!.properties['MaxSize']).toBe('1');
  });

  it('gives a reader that another property replaces the current version', async () => {
    await rolledBack();
    const [instance, published] = [idOf('Inst'), idOf('SmVersion')];
    await deploy(template('t3.micro', { imageId: 'ami-2', description: 'next' }));
    expect(idOf('Inst')).not.toBe(instance);
    expect(idOf('SmVersion')).not.toBe(published);
    expect([recorded('Inst'), recorded('Asg')]).toEqual(['3', '1']);
    expect(state!.resources['SmVersion']!.properties['StateMachineRevisionId']).toBe('rev-3');
  });

  it('gives a reader `--replace` replaces after a refused update the current version', async () => {
    await rolledBack();
    provider.update!.mockRejectedValue(
      new ResourceUpdateNotSupportedError('AWS::AutoScaling::AutoScalingGroup', 'Asg')
    );
    const group = idOf('Asg');
    await deploy(template('t3.micro', { maxSize: '1' }), { replace: true });
    expect(idOf('Asg')).not.toBe(group);
    expect(recorded('Asg')).toBe('3');
  });

  describe.each([
    {
      name: 'Cloud Control cannot update the type',
      options: {},
      error: () =>
        Object.assign(new Error('Resource type AWS::EC2::LaunchTemplate does not support UPDATE action'), {
          name: 'UnsupportedActionException',
        }),
    },
    {
      name: '--replace after a refused update',
      options: { replace: true },
      error: () => new ResourceUpdateNotSupportedError('AWS::EC2::LaunchTemplate', 'Lt'),
    },
  ])('a launch template with kept versions whose update is refused: $name', ({ options, error }) => {
    async function refusedUpdate(answer: boolean) {
      await rolledBack();
      const before = structuredClone(state!.resources['Lt']!);
      expect(before.sameContentVersions).toEqual({
        LatestVersionNumber: { current: '3', earlier: ['1'] },
      });
      const update = provider.update!.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.update!.mockImplementation((logicalId: string, ...rest: unknown[]) =>
        logicalId === 'Lt' ? Promise.reject(error()) : update(logicalId, ...rest)
      );
      const create = provider.create!.getMockImplementation() as (...args: unknown[]) => unknown;
      provider.create!.mockImplementation((logicalId: string, ...rest: unknown[]) => {
        if (logicalId === 'Lt') latest = 1;
        return create(logicalId, ...rest);
      });
      const asked: string[][] = [];
      const deployed = deploy(template('t3.small'), {
        ...options,
        forceStatefulRecreation: true,
        requireApproval: 'destructive',
        approveDeployment: (request: { destructiveChanges: { logicalId: string }[] }) => {
          const ids = request.destructiveChanges.map((change) => change.logicalId);
          asked.push(ids);
          return Promise.resolve(answer || !ids.includes('Lt'));
        },
      });
      return { before, deployed, asked };
    }

    it('approved: the replacement has no kept versions and every reader uses it', async () => {
      const { before, deployed, asked } = await refusedUpdate(true);
      await deployed;
      expect(asked.filter((ids) => ids.includes('Lt'))).toHaveLength(1);
      const replaced = idOf('Lt');
      expect(replaced).not.toBe(before.physicalId);
      expect(state!.resources['Lt']!.sameContentVersions).toBeUndefined();
      for (const reader of ['Inst', 'Asg']) {
        expect(state!.resources[reader]!.properties['LaunchTemplate']).toEqual({
          LaunchTemplateId: replaced,
          Version: '1',
        });
      }
      expect(state!.outputs).toEqual({ Version: '1', LtVersion: '1' });
    });

    it('declined: the record and its kept versions stay, and going back changes no reader', async () => {
      const { before, deployed, asked } = await refusedUpdate(false);
      const readers = [idOf('Inst'), idOf('Asg')];
      await expect(deployed).rejects.toMatchObject({
        cause: { message: expect.stringContaining('Lt was not replaced') },
      });
      expect(asked.filter((ids) => ids.includes('Lt'))).toHaveLength(1);
      expect(created['Lt']).toBe(1);
      expect(state!.resources['Lt']).toEqual(before);
      expect([idOf('Inst'), idOf('Asg')]).toEqual(readers);
      await deploy(template('t3.micro'));
      expect(updated).toEqual([]);
      expect([idOf('Inst'), idOf('Asg')]).toEqual(readers);
      expect([recorded('Inst'), recorded('Asg')]).toEqual(['1', '1']);
    });
  });

  it('keeps a reader served by the first read of a record without the attribute', async () => {
    await deploy(template('t3.micro'));
    state!.resources['Lt']!.attributes = {};
    await deploy(template('t3.micro'));
    expect(state!.resources['Lt']!.attributes?.['LatestVersionNumber']).toBe('1');
    await expect(deploy(template('t3.small', { failing: true }))).rejects.toThrow('Failed to create');
    await deploy(template('t3.micro'));
    expect(updated).toEqual([]);
    expect(recorded('Inst')).toBe('1');
  });

  it('keeps a reader when the version cannot be read, and still serves a new one', async () => {
    await deploy(template('t3.micro'));
    state!.resources['Lt']!.attributes = {};
    provider.import!.mockRejectedValue(new Error('AccessDenied'));
    await deploy(template('t3.micro', { another: true }));
    expect(updated).toEqual([]);
    expect([recorded('Another'), recorded('Inst'), recorded('Asg')]).toEqual(['$Latest', '1', '1']);
    expect(state!.outputs!['Version']).toBe('1');
  });

  it('asks no approval for outputs that keep their version', async () => {
    await rolledBack();
    const approveDeployment = vi.fn(() => Promise.resolve(false));
    await deploy(template('t3.micro', { maxSize: '1' }), {
      requireApproval: 'any-change',
      approveDeployment,
      allowChange: new ChangeAllowance(['AWS::AutoScaling::AutoScalingGroup']),
    });
    expect(approveDeployment).not.toHaveBeenCalled();
    expect(updated).toEqual(['Asg']);
  });

  it('keeps every earlier version while a reader is not reverted', async () => {
    await rolledBack();
    refused = 'Asg';
    await expect(deploy(template('t3.large', { failing: true, maxSize: '1' }))).rejects.toThrow('Failed to create');
    expect(recorded('Asg')).toBe('4');
    expect(state!.resources['Lt']!.sameContentVersions).toEqual({
      LatestVersionNumber: { current: '5', earlier: ['1', '3'] },
    });
  });

  it('deploys another change while a stack imports the held version, and refuses to move it', async () => {
    await rolledBack();
    consumes = 'LtVersion';
    await deploy(template('t3.micro', { maxSize: '1' }));
    expect(updated).toEqual(['Asg']);
    expect(state!.outputs!['LtVersion']).toBe('1');
    await expect(deploy(template('t3.small', { maxSize: '1' }))).rejects.toThrow('LtVersion');
    expect(updated).toEqual([]);
  });

  it('records each cross-stack read of a held reader once', async () => {
    await deploy(template('t3.micro', { imports: true }));
    const { imports, outputReads } = state!;
    expect([imports?.length, outputReads?.length]).toEqual([1, 1]);
    producerReads = 0;
    await deploy(template('t3.micro', { imports: true, maxSize: '2' }));
    const reads = producerReads;
    await expect(
      deploy(template('t3.small', { failing: true, imports: true, maxSize: '2' }))
    ).rejects.toThrow('Failed to create');
    producerReads = 0;
    await deploy(template('t3.micro', { imports: true, maxSize: '1' }));
    expect(updated).toEqual(['Asg']);
    expect(recorded('Asg')).toBe('1');
    expect({ imports: state!.imports, outputReads: state!.outputReads }).toEqual({ imports, outputReads });
    // Holding the version reads the producer no more often than the same update without one.
    expect(producerReads).toBe(reads);
  });

  it('keeps no earlier version that nothing holds, over many failed deploys', async () => {
    await rolledBack();
    for (let i = 0; i < 4; i++) {
      await expect(deploy(template(`t3.${i}`, { failing: true }))).rejects.toThrow('Failed to create');
    }
    expect(state!.resources['Lt']!.sameContentVersions).toEqual({
      LatestVersionNumber: { current: String(latest), earlier: ['1'] },
    });
    await deploy(template('t3.micro'));
    expect(updated).toEqual([]);
  });
});
