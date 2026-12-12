/**
 * go-to-k/cdkd#8140: an in-place update through Cloud Control of a resource
 * whose template declares a required write-only member Cloud Control can
 * neither leave out nor re-send is refused before any provider call (an EMR
 * Kerberos cluster, an AmplifyGen3 app with a source repository, a Wisdom
 * message template keeping an attachment name: measured or derived to fail
 * every update, where CloudFormation's succeeds). A member every Cloud Control
 * update re-sends, unlike CloudFormation, is warned about (a Client VPN
 * endpoint's DevicePostureOptions, a DevOps Agent space's IdP client secret).
 *
 * Driven through `DeployEngine.deploy` with the REAL `DiffCalculator`, and
 * through `cdkd diff`'s preview, which must block and warn on the same rows.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  CC_UPDATE_REFUSED_MEMBER,
  findCcUpdateRefusedMembers,
} from '../../../src/provisioning/cc-update-refused-members.js';
import { previewTypeAndServiceTokenRefusals } from '../../../src/cli/commands/diff-recursive/refusals.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

const logged = vi.hoisted(() => ({ warn: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((message: string) => logged.warn.push(message)),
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

const providerClasses = await loadProviderClasses();

const REGION = 'us-east-1';
const STACK = 'refused-member-stack';
const SECRET = 'kdc-secret-value-8140';

const EMR = 'AWS::EMR::Cluster';
const CLUSTER = {
  Name: 'c',
  ReleaseLabel: 'emr-7.5.0',
  ServiceRole: 'EMR_DefaultRole',
  JobFlowRole: 'EMR_EC2_DefaultRole',
  SecurityConfiguration: 'krb',
  KerberosAttributes: { Realm: 'EC2.INTERNAL', KdcAdminPassword: SECRET },
  Instances: { MasterInstanceGroup: { InstanceCount: 1, InstanceType: 'm5.xlarge' } },
};

const WISDOM = 'AWS::Wisdom::MessageTemplate';
const attachment = (name: string) => ({ AttachmentName: name, S3PresignedUrl: `https://b.s3/${name}?sig` });
const TEMPLATE_PROPS = {
  KnowledgeBaseArn: 'arn:aws:wisdom:us-east-1:123456789012:knowledge-base/kb',
  ChannelSubtype: 'EMAIL',
  Name: 't',
  Content: { EmailMessageTemplateContent: { Subject: 's', Body: {}, Headers: [] } },
};

const VPN = 'AWS::EC2::ClientVpnEndpoint';
const POSTURE = { Enabled: true, TrustProviders: [{ TrustProviderType: 'jamf', TenantId: 't' }] };
const ENDPOINT = {
  ClientCidrBlock: '10.0.0.0/22',
  ServerCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/c',
  AuthenticationOptions: [{ Type: 'certificate-authentication' }],
  ConnectionLogOptions: { Enabled: false },
  DevicePostureOptions: POSTURE,
};

type Provider = Record<string, ReturnType<typeof vi.fn>>;
type Backend = { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };

function makeEngine(
  provider: Provider,
  stateBackend: Backend,
  options: Record<string, unknown> = {},
  provisionedBy: 'cc-api' | 'sdk' = 'cc-api'
) {
  const getProviderFor = vi.fn().mockReturnValue({ provider, provisionedBy });
  const engine = new DeployEngine(
    stateBackend as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor,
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
      patchEntry: vi.fn().mockResolvedValue(undefined),
    } as never
  );
  return { engine, getProviderFor };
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

function record(type: string, props: Record<string, unknown>): ResourceState {
  return {
    physicalId: 'p-1',
    resourceType: type,
    provisionedBy: 'cc-api',
    properties: props,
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

const template = (type: string, props: Record<string, unknown>): CloudFormationTemplate => ({
  Resources: { R: { Type: type, Properties: props } },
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

beforeEach(() => {
  vi.clearAllMocks();
  logged.warn.length = 0;
});

describe('DeployEngine - an update Cloud Control cannot apply (#8140)', () => {
  it('refuses a Tags change of a Kerberos EMR cluster on Cloud Control before any provider call', async () => {
    const p = provider();
    const stateBackend = backend({ R: record(EMR, { ...CLUSTER, Tags: [{ Key: 'k', Value: 'a' }] }) });
    const { engine } = makeEngine(p, stateBackend);

    const error = await deployError(
      engine,
      template(EMR, { ...CLUSTER, Tags: [{ Key: 'k', Value: 'b' }] })
    );

    expect(error.code).toBe(CC_UPDATE_REFUSED_MEMBER);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(error.message).toContain(
      `Refusing to deploy ${STACK}: an update Cloud Control cannot apply. No resource was changed.`
    );
    expect(error.message).toContain(
      `R (${EMR}): KerberosAttributes.KdcAdminPassword is declared, and Cloud Control refuses every update of a Kerberos cluster`
    );
    expect(error.message).toContain('--recreate-via-sdk-provider R');
    expect(error.message).toContain('--replace-resource R');
    // Names the member, never its value.
    expect(error.message).not.toContain(SECRET);
    expect(p['update']).not.toHaveBeenCalled();
    expect(p['create']).not.toHaveBeenCalled();
    expect(p['delete']).not.toHaveBeenCalled();
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('refuses under --dry-run too', async () => {
    const { engine } = makeEngine(
      provider(),
      backend({ R: record(EMR, { ...CLUSTER, StepConcurrencyLevel: 1 }) }),
      { dryRun: true }
    );
    expect(
      (await deployError(engine, template(EMR, { ...CLUSTER, StepConcurrencyLevel: 2 }))).code
    ).toBe(CC_UPDATE_REFUSED_MEMBER);
  });

  it('does not refuse an update the route sends to the SDK provider', async () => {
    const p = provider();
    const { engine } = makeEngine(
      p,
      backend({ R: record(EMR, { ...CLUSTER, StepConcurrencyLevel: 1 }) }),
      {},
      'sdk'
    );
    await engine.deploy(STACK, template(EMR, { ...CLUSTER, StepConcurrencyLevel: 2 }));
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('does not refuse a cluster without Kerberos', async () => {
    const p = provider();
    const { KerberosAttributes: _k, SecurityConfiguration: _s, ...plain } = CLUSTER;
    const { engine } = makeEngine(p, backend({ R: record(EMR, { ...plain, StepConcurrencyLevel: 1 }) }));
    await engine.deploy(STACK, template(EMR, { ...plain, StepConcurrencyLevel: 2 }));
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('refuses a Wisdom template update that keeps an attachment name, and lets a rename through', async () => {
    const kept = provider();
    const recorded = { ...TEMPLATE_PROPS, Description: 'a', MessageTemplateAttachments: [attachment('a.txt')] };
    const { engine } = makeEngine(kept, backend({ R: record(WISDOM, recorded) }));
    const error = await deployError(
      engine,
      template(WISDOM, { ...recorded, Description: 'b' })
    );
    expect(error.code).toBe(CC_UPDATE_REFUSED_MEMBER);
    expect(error.message).toContain(`R (${WISDOM}): MessageTemplateAttachments is declared`);
    expect(error.message).toContain('rename each kept attachment');
    expect(error.message).not.toContain('?sig');
    expect(kept['update']).not.toHaveBeenCalled();

    const renamed = provider();
    const { engine: engine2 } = makeEngine(renamed, backend({ R: record(WISDOM, recorded) }));
    await engine2.deploy(
      STACK,
      template(WISDOM, { ...recorded, Description: 'b', MessageTemplateAttachments: [attachment('b.txt')] })
    );
    expect(renamed['update']).toHaveBeenCalledTimes(1);
  });

  it('refuses an AmplifyGen3 app update while SourceConfig names a repository', async () => {
    const type = 'AWS::AmplifyGen3::App';
    const app = {
      AppName: 'a',
      SourceConfig: { GitHubSource: { RepositoryUrl: 'https://github.com/o/r', ProductionBranch: 'main' } },
      ProductionEnvironment: { EnvironmentRoleArn: 'arn:aws:iam::123456789012:role/r' },
      PreviewEnvironment: { EnvironmentRoleArn: 'arn:aws:iam::123456789012:role/r' },
    };
    const p = provider();
    const { engine } = makeEngine(p, backend({ R: record(type, { ...app, Tags: [] }) }));
    const error = await deployError(
      engine,
      template(type, { ...app, Tags: [{ Key: 'k', Value: 'v' }] })
    );
    expect(error.code).toBe(CC_UPDATE_REFUSED_MEMBER);
    expect(error.message).toContain(`R (${type}): SourceConfig is declared`);
    expect(error.message).toContain('its ProductionBranch is never read back');
    expect(p['update']).not.toHaveBeenCalled();
  });

  it('warns about a Client VPN endpoint whose update re-sends the unchanged DevicePostureOptions, and updates it', async () => {
    const p = provider();
    const { engine } = makeEngine(p, backend({ R: record(VPN, { ...ENDPOINT, Description: 'a' }) }));
    await engine.deploy(STACK, template(VPN, { ...ENDPOINT, Description: 'b' }));
    expect(p['update']).toHaveBeenCalledTimes(1);
    expect(logged.warn.join('\n')).toContain(
      `R (${VPN}): DevicePostureOptions is declared, and every Cloud Control update re-sends the unchanged DevicePostureOptions`
    );
  });

  it('does not warn when DevicePostureOptions itself changes, or on the SDK route', async () => {
    const changed = provider();
    const { engine } = makeEngine(changed, backend({ R: record(VPN, ENDPOINT) }));
    await engine.deploy(STACK, template(VPN, { ...ENDPOINT, DevicePostureOptions: { ...POSTURE, Enabled: false } }));
    expect(changed['update']).toHaveBeenCalledTimes(1);
    expect(logged.warn.join('\n')).not.toContain('DevicePostureOptions is declared');

    const sdk = provider();
    const { engine: engine2 } = makeEngine(
      sdk,
      backend({ R: record(VPN, { ...ENDPOINT, Description: 'a' }) }),
      {},
      'sdk'
    );
    await engine2.deploy(STACK, template(VPN, { ...ENDPOINT, Description: 'b' }));
    expect(logged.warn.join('\n')).not.toContain('DevicePostureOptions is declared');
  });
});

describe('findCcUpdateRefusedMembers gates (#8140)', () => {
  const routeCc = () => true;
  const records = { R: record(EMR, CLUSTER) };
  const change = (overrides: Partial<ResourceChange> = {}): ResourceChange => ({
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: EMR,
    desiredProperties: { ...CLUSTER, StepConcurrencyLevel: 2 },
    propertyChanges: [
      { path: 'StepConcurrencyLevel', oldValue: undefined, newValue: 2, requiresReplacement: false },
    ],
    ...overrides,
  });

  it('skips a row that may be a replacement, a recreate target, a type change and a create', () => {
    const replacing = change({
      propertyChanges: [
        { path: 'KerberosAttributes', oldValue: {}, newValue: {}, requiresReplacement: true },
      ],
    });
    const route = vi.fn(routeCc);
    for (const [c, extra] of [
      [replacing, {}],
      [change(), { recreateTargetIds: new Set(['R']) }],
      [change({ resourceType: WISDOM }), {}],
      [change({ changeType: 'CREATE' }), {}],
    ] as const) {
      const out = findCcUpdateRefusedMembers({
        changes: new Map([['R', c]]),
        stateResources: records,
        routesToCloudControl: route,
        ...extra,
      });
      expect(out).toEqual({ refused: [], resent: [] });
    }
    // The route is asked only for a resource a row applies to.
    expect(route).not.toHaveBeenCalled();
  });

  it('reads the desired side from the diff rows when the change carries no resolved bag', () => {
    const { desiredProperties: _d, ...bare } = change();
    const out = findCcUpdateRefusedMembers({
      changes: new Map([['R', bare as ResourceChange]]),
      stateResources: records,
      routesToCloudControl: routeCc,
    });
    expect(out.refused.map((hit) => hit.row.member)).toEqual(['KerberosAttributes.KdcAdminPassword']);
  });
});

describe("cdkd diff's preview blocks and warns on the same rows (#8140)", () => {
  const emrChange: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: EMR,
    desiredProperties: { ...CLUSTER, StepConcurrencyLevel: 2 },
    propertyChanges: [
      { path: 'StepConcurrencyLevel', oldValue: 1, newValue: 2, requiresReplacement: false },
    ],
  };

  it('adds one blocking reason on a Cloud Control route, and nothing on an SDK route or without one', () => {
    const records = { R: record(EMR, { ...CLUSTER, StepConcurrencyLevel: 1 }) };
    const cc = vi.fn().mockReturnValue({ provisionedBy: 'cc-api' });
    const { blocking } = previewTypeAndServiceTokenRefusals(
      new Map([['R', emrChange]]),
      records,
      (t) => t,
      cc
    );
    expect(blocking).toHaveLength(1);
    expect(blocking[0]).toContain('KerberosAttributes.KdcAdminPassword is declared');
    expect(blocking[0]).toContain('cdkd deploy refuses this update before any AWS call.');
    const sdk = vi.fn().mockReturnValue({ provisionedBy: 'sdk' });
    expect(
      previewTypeAndServiceTokenRefusals(new Map([['R', emrChange]]), records, (t) => t, sdk).blocking
    ).toEqual([]);
    expect(
      previewTypeAndServiceTokenRefusals(new Map([['R', emrChange]]), records, (t) => t).blocking
    ).toEqual([]);
  });

  it('warns, without blocking, on a re-sent member', () => {
    const vpnChange: ResourceChange = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: VPN,
      desiredProperties: { ...ENDPOINT, Description: 'b' },
      propertyChanges: [{ path: 'Description', oldValue: 'a', newValue: 'b', requiresReplacement: false }],
    };
    const cc = vi.fn().mockReturnValue({ provisionedBy: 'cc-api' });
    const out = previewTypeAndServiceTokenRefusals(
      new Map([['R', vpnChange]]),
      { R: record(VPN, { ...ENDPOINT, Description: 'a' }) },
      (t) => t,
      cc
    );
    expect(out.blocking).toEqual([]);
    expect(out.warnings.join('\n')).toContain('DevicePostureOptions is declared');
  });
});

describe("cdkd diff's computeStackDiff hands its route to the preview (#8140)", () => {
  it('blocks a cc-api Kerberos cluster through the real registry route', async () => {
    const registry = new ProviderRegistry();
    registerAllProviders(registry, providerClasses);
    const state = {
      stackName: STACK,
      region: REGION,
      version: STATE_SCHEMA_VERSION_CURRENT,
      outputs: {},
      lastModified: 0,
      resources: { R: record(EMR, { ...CLUSTER, StepConcurrencyLevel: 1 }) },
    } as StackState;
    const backendStub = { getState: async () => ({ state, etag: 'e' }) } as never;
    const routed = await computeStackDiff(
      state,
      template(EMR, { ...CLUSTER, StepConcurrencyLevel: 2 }),
      REGION,
      STACK,
      backendStub,
      new DiffCalculator(),
      { createRouteOf: (input: never) => registry.getProviderFor(input) } as never
    );
    expect(routed.blocking.join('\n')).toContain('KerberosAttributes.KdcAdminPassword is declared');
  });
});
