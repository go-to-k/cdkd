/**
 * go-to-k/cdkd#7400, engine half: a custom resource is created with ITS
 * stack's `AWS::StackId` as the request `StackId` (two stacks sharing a
 * logical id no longer share one, as under CloudFormation), and the value is
 * recorded and handed back verbatim on every later Update / Delete, never
 * recomputed. A record an earlier cdkd wrote has no value: it keeps receiving
 * the legacy one (nothing handed), and an update does not stamp one on it.
 *
 * The REAL resolver builds the engine's value; only the diff, DAG, provider
 * and STS are stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { stackIdTailFromInstanceId } from '../../../src/state/stack-id-tail.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { replayingStateCreateContext } from '../../../src/deployment/rollback-executor/messages.js';

const stsSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const inert = await (
    await import('./_inert-cloudformation-client.js')
  ).withInertCloudFormationClient(importOriginal);
  return {
    ...inert,
    getAwsClients: (...args: Parameters<typeof inert.getAwsClients>) =>
      new Proxy(inert.getAwsClients(...args), {
        get: (target, key) =>
          key === 'sts'
            ? { send: (...a: unknown[]) => stsSend(...a) }
            : (Reflect.get(target, key) as unknown),
      }),
  };
});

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

const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
const PROPS = { ServiceToken: TOKEN, Prefix: 'b/' };
const template: CloudFormationTemplate = {
  Resources: { Ext: { Type: 'Custom::S3BucketNotifications', Properties: PROPS } as never },
};
const arnOf = (stack: string): string =>
  `arn:aws:cloudformation:us-east-1:123456789012:stack/${stack}/cdkd`;
/** What an earlier deploy recorded: a value the engine would NOT compute now. */
const RECORDED = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Recorded/feedface';
const record = (extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'cr-phys',
  resourceType: 'Custom::S3BucketNotifications',
  properties: { ServiceToken: TOKEN, Prefix: 'a/' },
  ...extra,
});

describe('DeployEngine - custom resource request StackId (#7400)', () => {
  let provider: Record<string, ReturnType<typeof vi.fn>>;
  let stateBackend: Record<string, ReturnType<typeof vi.fn>>;
  let diffCalculator: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    resetAccountInfoCache();
    delete process.env['AWS_ACCOUNT_ID'];
    stsSend.mockResolvedValue({
      Account: '123456789012',
      Arn: 'arn:aws:iam::123456789012:user/test',
    });
    provider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'cr-phys-new', attributes: {} }),
      update: vi
        .fn()
        .mockResolvedValue({ physicalId: 'cr-phys', wasReplaced: false, attributes: {} }),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
    diffCalculator = {
      calculateDiff: vi.fn(),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi
        .fn()
        .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
          Array.from(changes.values()).filter((c) => c.changeType === type)
        ),
    };
    stateBackend = { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag-new') };
  });

  const deploy = async (
    stackName: string,
    resources: Record<string, ResourceState>,
    change: ResourceChange,
    deployed: CloudFormationTemplate = template,
    stackFields: Partial<StackState> = {},
    options: { noRollback?: boolean } = {}
  ): Promise<StackState> => {
    stateBackend.getState!.mockResolvedValue({
      state: {
        version: STATE_SCHEMA_VERSION_CURRENT,
        region: 'us-east-1',
        stackName,
        resources,
        outputs: {},
        lastModified: 0,
        ...stackFields,
      } as StackState,
      etag: 'etag-old',
    });
    diffCalculator.calculateDiff!.mockResolvedValue(new Map([[change.logicalId, change]]));
    const engine = new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([[change.logicalId]]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      diffCalculator as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false, ...options },
      'us-east-1'
    );
    await engine.deploy(stackName, deployed);
    return stateBackend.saveState!.mock.calls.at(-1)?.[2] as StackState;
  };

  const crChange = (
    changeType: ResourceChange['changeType'],
    requiresReplacement = false
  ): ResourceChange =>
    ({
      logicalId: 'Ext',
      changeType,
      resourceType: 'Custom::S3BucketNotifications',
      desiredProperties: PROPS,
      ...(changeType === 'UPDATE' && {
        currentProperties: { ServiceToken: TOKEN, Prefix: 'a/' },
        propertyChanges: [{ path: 'Prefix', oldValue: 'a/', newValue: 'b/', requiresReplacement }],
      }),
    }) as ResourceChange;

  it('CREATE: two stacks with the same logical id hand and record DIFFERENT StackIds', async () => {
    const savedA = await deploy('StackA', {}, crChange('CREATE'));
    const savedB = await deploy('StackB', {}, crChange('CREATE'));

    expect(provider.create).toHaveBeenCalledTimes(2);
    expect(provider.create!.mock.calls[0]![3]).toMatchObject({
      customResourceStackId: arnOf('StackA'),
    });
    expect(provider.create!.mock.calls[1]![3]).toMatchObject({
      customResourceStackId: arnOf('StackB'),
    });
    expect(savedA.resources['Ext']?.customResourceStackId).toBe(arnOf('StackA'));
    expect(savedB.resources['Ext']?.customResourceStackId).toBe(arnOf('StackB'));
  });

  it.each([
    ['CREATE', {}, crChange('CREATE')],
    ['replacement', { Ext: record({ customResourceStackId: RECORDED }) }, crChange('UPDATE', true)],
  ])('a failed %s journals the StackId its Delete must repeat', async (_what, resources, change) => {
    const append = vi.fn().mockResolvedValue(undefined);
    Object.assign(stateBackend, {
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      appendRollbackJournalSegment: append,
    });
    provider.create!.mockImplementation(() => {
      const failure = new ProvisioningError('refused', change.resourceType, 'Ext');
      return Promise.reject(
        markCreatedBeforeFailure(failure, 'Ext', change.resourceType, 'cr-phys-new')
      );
    });
    await expect(
      deploy('StackA', resources, change, template, {}, { noRollback: true })
    ).rejects.toThrow();
    const written = append.mock.calls.flatMap((call) =>
      call.flatMap((a: { failedOperations?: unknown[] }) => a?.failedOperations ?? [])
    );
    expect(written).toContainEqual(
      expect.objectContaining({
        changeType: 'CREATE',
        physicalId: 'cr-phys-new',
        physicalIdRecoveredFromError: true,
        customResourceStackId: arnOf('StackA'),
      })
    );
  });

  it('a non-custom resource is handed and records nothing', async () => {
    const saved = await deploy(
      'StackA',
      {},
      {
        logicalId: 'Q',
        changeType: 'CREATE',
        resourceType: 'AWS::SQS::Queue',
        desiredProperties: {},
      } as ResourceChange,
      { Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: {} } } }
    );
    expect(provider.create!.mock.calls[0]![3]).not.toHaveProperty('customResourceStackId');
    expect(saved.resources['Q']).not.toHaveProperty('customResourceStackId');
  });

  it('UPDATE: hands the RECORDED value and carries it, never the recomputed one', async () => {
    const saved = await deploy(
      'StackA',
      { Ext: record({ customResourceStackId: RECORDED }) },
      crChange('UPDATE')
    );
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(provider.update!.mock.calls[0]![5]).toMatchObject({
      recordedCustomResourceStackId: RECORDED,
    });
    expect(saved.resources['Ext']?.customResourceStackId).toBe(RECORDED);
  });

  it('UPDATE of a record an earlier cdkd wrote: nothing handed, nothing stamped (legacy)', async () => {
    const saved = await deploy('StackA', { Ext: record() }, crChange('UPDATE'));
    expect(provider.update).toHaveBeenCalledTimes(1);
    const context = provider.update!.mock.calls[0]![5] as Record<string, unknown>;
    expect(context['recordedCustomResourceStackId']).toBeUndefined();
    expect(saved.resources['Ext']).not.toHaveProperty('customResourceStackId');
  });

  it('UPDATE answered with a new physical id (the handler replaced it): the value is carried', async () => {
    provider.update!.mockResolvedValue({ physicalId: 'cr-phys-2', wasReplaced: true, attributes: {} });
    const saved = await deploy(
      'StackA',
      { Ext: record({ customResourceStackId: RECORDED }) },
      crChange('UPDATE')
    );
    expect(saved.resources['Ext']?.physicalId).toBe('cr-phys-2');
    expect(saved.resources['Ext']?.customResourceStackId).toBe(RECORDED);
  });

  it.each([
    ['recorded', RECORDED],
    ['legacy', undefined],
  ])('DELETE (%s record): hands what the record holds', async (_label, value) => {
    await deploy(
      'StackA',
      { Ext: record(value === undefined ? {} : { customResourceStackId: value }) },
      { logicalId: 'Ext', changeType: 'DELETE', resourceType: 'Custom::S3BucketNotifications' } as ResourceChange,
      { Resources: {} }
    );
    expect(provider.delete).toHaveBeenCalledTimes(1);
    const context = provider.delete!.mock.calls[0]![4] as Record<string, unknown>;
    expect(context['recordedCustomResourceStackId']).toBe(value);
  });

  it("REPLACEMENT: the old Delete gets the old record's value, the new Create this stack's", async () => {
    const saved = await deploy(
      'StackA',
      { Ext: record({ customResourceStackId: RECORDED }) },
      crChange('UPDATE', true)
    );
    // Premise: the replacement path ran, not an in-place update.
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.create!.mock.calls[0]![3]).toMatchObject({
      customResourceStackId: arnOf('StackA'),
    });
    expect(provider.delete).toHaveBeenCalledTimes(1);
    expect(provider.delete!.mock.calls[0]![1]).toBe('cr-phys');
    expect(provider.delete!.mock.calls[0]![4]).toMatchObject({
      recordedCustomResourceStackId: RECORDED,
    });
    expect(saved.resources['Ext']?.physicalId).toBe('cr-phys-new');
    expect(saved.resources['Ext']?.customResourceStackId).toBe(arnOf('StackA'));
  });

  it("CREATE on a stack with an instance id: the StackId ends in the stack's derived UUID", async () => {
    const instanceId = '00000000-0000-4000-8000-000000000000';
    const saved = await deploy('StackA', {}, crChange('CREATE'), template, {
      stackInstanceId: instanceId,
      stackIdFromInstance: true,
    });
    const expected = `arn:aws:cloudformation:us-east-1:123456789012:stack/StackA/${stackIdTailFromInstanceId(instanceId)}`;
    expect(provider.create!.mock.calls[0]![3]).toMatchObject({ customResourceStackId: expected });
    expect(saved.resources['Ext']?.customResourceStackId).toBe(expected);
  });

  it("CREATE on a stack with a signal receiver: the StackId is the receiver's ARN, as AWS::StackId", async () => {
    const receiver = 'arn:aws:cloudformation:us-east-1:123456789012:stack/StackA-receiver/abcd';
    const saved = await deploy('StackA', {}, crChange('CREATE'), template, {
      signalReceiverStackId: receiver,
    });
    expect(provider.create!.mock.calls[0]![3]).toMatchObject({ customResourceStackId: receiver });
    expect(saved.resources['Ext']?.customResourceStackId).toBe(receiver);
  });

  it('CREATE when STS cannot name the account: refused before the handler runs, never the legacy value', async () => {
    stsSend.mockRejectedValue(Object.assign(new Error('expired'), { name: 'ExpiredToken' }));
    await deploy('StackA', {}, crChange('CREATE')).catch(() => undefined);
    expect(provider.create).not.toHaveBeenCalled();
    const saved = stateBackend.saveState!.mock.calls.at(-1)?.[2] as StackState | undefined;
    expect(saved?.resources['Ext']).toBeUndefined();
  });
});

describe('replayingStateCreateContext hands a rollback re-create the restored record\'s StackId (#7400)', () => {
  it('passes the value when the record holds one, and no key when it does not', () => {
    expect(replayingStateCreateContext(new Map(), undefined, RECORDED)).toMatchObject({
      customResourceStackId: RECORDED,
    });
    expect(replayingStateCreateContext(new Map(), undefined)).not.toHaveProperty(
      'customResourceStackId'
    );
  });
});
