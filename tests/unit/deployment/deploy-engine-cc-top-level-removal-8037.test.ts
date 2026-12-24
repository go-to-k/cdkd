/**
 * go-to-k/cdkd#8037: removing `SecurityGroupIds` from an
 * `AWS::VpcLattice::ServiceNetworkVpcAssociation` is refused before any
 * provider call. Cloud Control's handler would keep the security groups and
 * report success, and CloudFormation fails the same update.
 *
 * Driven through `DeployEngine.deploy` with the REAL `DiffCalculator`, so the
 * refusal sees the rows the real diff builds, and through `cdkd diff`'s
 * preview, which must block on the same rows.
 *
 * Both polarities: an unchanged or still-declared `SecurityGroupIds`, a
 * changed one, and a sibling's update all deploy.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { CC_TOP_LEVEL_REMOVAL_REFUSED } from '../../../src/provisioning/cc-top-level-removals.js';
import { previewTypeAndServiceTokenRefusals } from '../../../src/cli/commands/diff-recursive/refusals.js';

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
      send: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        )
      ),
    },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const REGION = 'us-east-1';
const STACK = 'lattice-sg-stack';
const TYPE = 'AWS::VpcLattice::ServiceNetworkVpcAssociation';
const SN = 'sn-0123456789abcdef0';
const VPC = 'vpc-0123456789abcdef0';

type Provider = Record<string, ReturnType<typeof vi.fn>>;
type Backend = { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };

function makeEngine(
  provider: Provider,
  stateBackend: Backend,
  options: Record<string, unknown> = {},
  route: 'sdk' | 'cc-api' = 'cc-api'
) {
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
      getProviderFor: vi.fn(({ forceCcApi }: { forceCcApi?: boolean }) => ({
        provider, provisionedBy: forceCcApi ? 'cc-api' : route,
      })),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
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

function provider(): Provider {
  return {
    create: vi.fn(),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn().mockResolvedValue(undefined),
    update: vi.fn((_id: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
    ),
  };
}

function association(props: Record<string, unknown>): ResourceState {
  return {
    physicalId: 'arn:aws:vpc-lattice:us-east-1:123456789012:servicenetworkvpcassociation/snva-1',
    resourceType: TYPE,
    provisionedBy: 'cc-api',
    properties: { ServiceNetworkIdentifier: SN, VpcIdentifier: VPC, ...props },
    attributes: {},
    dependencies: [],
  } as ResourceState;
}

function backend(resources: Record<string, ResourceState>): Backend {
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    outputs: {},
    lastModified: 0,
    resources,
  };
  return {
    getState: vi.fn().mockResolvedValue({ state: structuredClone(state), etag: 'e' }),
    saveState: vi.fn().mockResolvedValue('e2'),
  };
}

const template = (props: Record<string, unknown>): CloudFormationTemplate => ({
  Resources: {
    SnVpc: {
      Type: TYPE,
      Properties: { ServiceNetworkIdentifier: SN, VpcIdentifier: VPC, ...props },
    },
  },
});

async function deployError(
  engine: DeployEngine,
  t: CloudFormationTemplate
): Promise<Error & { code?: string }> {
  try {
    await engine.deploy(STACK, t);
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error('deploy resolved; expected a refusal');
}

beforeEach(() => vi.clearAllMocks());

it('uses the archive update route, including a Cloud Control pin, before dry-run returns (#8040)', async () => {
  const resourceType = 'AWS::Events::Archive';
  const properties = { SourceArn: 'arn:aws:events:us-east-1:<ACCOUNT_ID>:event-bus/bus' };
  const desired = { Resources: { Archive: { Type: resourceType, Properties: properties } } };
  const state = backend({
    Archive: {
      ...association({}), resourceType, physicalId: 'archive',
      properties: { ...properties, Description: 'before' },
    },
  });
  const p = provider();
  await makeEngine(p, state, { dryRun: true }, 'sdk').deploy(STACK, desired);
  const pinned = makeEngine(p, state, {
    dryRun: true, pinCcApi: { stackName: STACK, logicalIds: new Set(['Archive']) },
  }, 'sdk');
  expect((await deployError(pinned, desired)).code).toBe(CC_TOP_LEVEL_REMOVAL_REFUSED);
  expect(p.update).not.toHaveBeenCalled();
});

describe('DeployEngine - a SecurityGroupIds removal on a VPC Lattice association (#8037)', () => {
  it('refuses before any provider call, naming the property, cause and next step, and saves nothing', async () => {
    const p = provider();
    const stateBackend = backend({ SnVpc: association({ SecurityGroupIds: ['sg-1'] }) });

    const error = await deployError(makeEngine(p, stateBackend), template({}));

    expect(error.code).toBe(CC_TOP_LEVEL_REMOVAL_REFUSED);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(error.message).toContain(`Refusing to deploy ${STACK}: a property removal cannot be applied.`);
    expect(error.message).toContain(`SnVpc (${TYPE}): SecurityGroupIds is removed from the template`);
    expect(error.message).toContain('At least one of the following fields are required');
    expect(error.message).toContain('keep at least one security group in SecurityGroupIds');
    // Names the property, never its value.
    expect(error.message).not.toContain('sg-1');
    expect(p['update']).not.toHaveBeenCalled();
    expect(p['create']).not.toHaveBeenCalled();
    expect(p['delete']).not.toHaveBeenCalled();
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('refuses under --dry-run too', async () => {
    const p = provider();
    const error = await deployError(
      makeEngine(p, backend({ SnVpc: association({ SecurityGroupIds: ['sg-1'] }) }), {
        dryRun: true,
      }),
      template({})
    );
    expect(error.code).toBe(CC_TOP_LEVEL_REMOVAL_REFUSED);
  });

  it('does not refuse the removal while PrivateDnsEnabled stays declared, as CloudFormation (#8040)', async () => {
    const p = provider();
    await makeEngine(
      p,
      backend({ SnVpc: association({ SecurityGroupIds: ['sg-1'], PrivateDnsEnabled: true }) })
    ).deploy(STACK, template({ PrivateDnsEnabled: true }));
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('updates a changed SecurityGroupIds in place', async () => {
    const p = provider();
    await makeEngine(p, backend({ SnVpc: association({ SecurityGroupIds: ['sg-1'] }) })).deploy(
      STACK,
      template({ SecurityGroupIds: ['sg-2'] })
    );
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('updates a sibling while SecurityGroupIds stays declared', async () => {
    const p = provider();
    await makeEngine(
      p,
      backend({ SnVpc: association({ SecurityGroupIds: ['sg-1'], PrivateDnsEnabled: true }) })
    ).deploy(STACK, template({ SecurityGroupIds: ['sg-1'], PrivateDnsEnabled: false }));
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('does not refuse when the record holds no security group to remove', async () => {
    const p = provider();
    await makeEngine(
      p,
      backend({ SnVpc: association({ SecurityGroupIds: [], PrivateDnsEnabled: true }) })
    ).deploy(STACK, template({ PrivateDnsEnabled: false }));
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('does not refuse a --recreate-via-cc-api target, which is re-created rather than updated', async () => {
    const p = provider();
    let caught: unknown;
    try {
      await makeEngine(p, backend({ SnVpc: association({ SecurityGroupIds: ['sg-1'] }) }), {
        recreateTargets: {
          stackName: STACK,
          viaCcApi: new Set(['SnVpc']),
          viaSdkProvider: new Set<string>(),
        },
      }).deploy(STACK, template({}));
    } catch (error) {
      caught = error;
    }
    // The recreate path may fail on this test's provider double; it must not
    // be this refusal.
    expect((caught as { code?: string } | undefined)?.code).not.toBe(CC_TOP_LEVEL_REMOVAL_REFUSED);
    expect(String((caught as Error | undefined)?.message ?? '')).not.toContain(
      'property removal cannot be applied'
    );
  });
});

describe("cdkd diff's preview blocks on the same rows (#8037)", () => {
  const change = (overrides: Partial<ResourceChange> = {}): ResourceChange => ({
    logicalId: 'SnVpc',
    changeType: 'UPDATE',
    resourceType: TYPE,
    propertyChanges: [
      { path: 'SecurityGroupIds', oldValue: ['sg-1'], newValue: undefined, requiresReplacement: false },
    ],
    ...overrides,
  });
  const records = { SnVpc: association({ SecurityGroupIds: ['sg-1'] }) };

  it('previews the archive removal on the actual update route (#8040)', () => {
    const resourceType = 'AWS::Events::Archive';
    const removal = change({
      resourceType,
      propertyChanges: [
        { path: 'Description', oldValue: 'before', newValue: undefined, requiresReplacement: false },
      ],
    });
    const preview = (provisionedBy: 'sdk' | 'cc-api') => previewTypeAndServiceTokenRefusals(
      new Map([['SnVpc', removal]]),
      { SnVpc: { ...association({ Description: 'before' }), resourceType } },
      (t) => t,
      () => ({ provisionedBy })
    ).blocking;
    expect(preview('sdk')).toEqual([]);
    expect(preview('cc-api')).toEqual([expect.stringContaining('Description is removed')]);
  });

  it('adds one blocking reason for the removal', () => {
    const { blocking } = previewTypeAndServiceTokenRefusals(
      new Map([['SnVpc', change()]]),
      records,
      (t) => t
    );
    expect(blocking).toHaveLength(1);
    expect(blocking[0]).toContain(`SnVpc (${TYPE}): SecurityGroupIds is removed from the template`);
    expect(blocking[0]).toContain('cdkd deploy refuses this removal before any AWS call.');
  });

  it('adds nothing for a replacement', () => {
    const { blocking } = previewTypeAndServiceTokenRefusals(
      new Map([
        [
          'SnVpc',
          change({
            propertyChanges: [
              { path: 'SecurityGroupIds', oldValue: ['sg-1'], newValue: undefined, requiresReplacement: false },
              { path: 'VpcIdentifier', oldValue: VPC, newValue: 'vpc-2', requiresReplacement: true },
            ],
          }),
        ],
      ]),
      records,
      (t) => t
    );
    expect(blocking).toEqual([]);
  });
});
