/**
 * go-to-k/cdkd#9582: a deploy that updates a resource in place carries the keys whose removal
 * `drift --accept` took; one that replaces it starts the new resource without them.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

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
const record = (extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'cr-phys',
  resourceType: 'Custom::S3BucketNotifications',
  properties: { ServiceToken: TOKEN, Prefix: 'a/' },
  ...extra,
});

describe('DeployEngine - accepted removals across an update (#9582)', () => {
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
    stackFields: Partial<StackState> = {}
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
      { dryRun: false },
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

  it('an in-place UPDATE carries them', async () => {
    const saved = await deploy(
      'StackA',
      { Ext: record({ acceptedRemovedKeys: ['Prefix'] }) },
      crChange('UPDATE')
    );
    expect(saved.resources['Ext']?.acceptedRemovedKeys).toEqual(['Prefix']);
  });

  it('a replacing UPDATE drops them', async () => {
    provider.update!.mockResolvedValue({ physicalId: 'cr-phys-2', wasReplaced: true, attributes: {} });
    const saved = await deploy(
      'StackA',
      { Ext: record({ acceptedRemovedKeys: ['Prefix'] }) },
      crChange('UPDATE')
    );
    expect(saved.resources['Ext']).not.toHaveProperty('acceptedRemovedKeys');
  });
});
