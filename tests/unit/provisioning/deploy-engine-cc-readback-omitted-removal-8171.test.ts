/**
 * go-to-k/cdkd#8171: removing a top-level property Cloud Control's read model
 * omits (the record holds it, its last Cloud Control read-back lacks it) is
 * refused before any provider call, as #8081 refuses a write-only one: the
 * `remove` patch reaches nothing and AWS keeps the value. Measured on a
 * Service Catalog provisioned product's `Tags` (CloudFormation removes them)
 * and a virtual MFA device's `Tags` (CloudFormation fails the change).
 *
 * Driven through `DeployEngine.deploy` with the REAL `DiffCalculator`, and
 * through `cdkd diff`'s preview and `computeStackDiff`, which must block on
 * the same rows. Both polarities: a read-back holding the key, no read-back,
 * an SDK record, and a schema-default value all deploy.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { CC_WRITE_ONLY_REMOVAL_REFUSED } from '../../../src/provisioning/cc-write-only-removals.js';
import { previewTypeAndServiceTokenRefusals } from '../../../src/cli/commands/diff-recursive/refusals.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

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

const providerClasses = await loadProviderClasses();

const REGION = 'us-east-1';
const STACK = 'readback-omitted-stack';
const PP = 'AWS::ServiceCatalog::CloudFormationProvisionedProduct';
const PP_BASE = {
  ProvisionedProductName: 'pp',
  ProductId: 'prod-abc',
  ProvisioningArtifactId: 'pa-abc',
};
/** What Cloud Control's GetResource returned for the measured product: no Tags. */
const PP_READBACK = { ...PP_BASE, ProvisionedProductId: 'pp-1', PathId: 'lpv3-1' };
const MFA = 'AWS::IAM::VirtualMFADevice';
const MFA_BASE = { VirtualMfaDeviceName: 'mfa', Users: ['u'] };
/** The measured device's whole read model. */
const MFA_READBACK = { Path: '/', SerialNumber: 'arn:mfa', VirtualMfaDeviceName: 'mfa' };
const TAGS = [{ Key: 'team', Value: 'secret-team-name' }];

type Provider = Record<string, ReturnType<typeof vi.fn>>;
type Backend = { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };

function makeEngine(provider: Provider, stateBackend: Backend, options: Record<string, unknown> = {}) {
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
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' }),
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
  return engine;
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

function record(
  type: string,
  props: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): ResourceState {
  return {
    physicalId: 'p',
    resourceType: type,
    provisionedBy: 'cc-api',
    properties: props,
    attributes: {},
    dependencies: [],
    ...extra,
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

beforeEach(() => vi.clearAllMocks());

describe('DeployEngine - removing a property the Cloud Control read model omits (#8171)', () => {
  it('refuses a provisioned product Tags removal before any provider call, with the measured cause', async () => {
    const p = provider();
    const stateBackend = backend({
      R: record(PP, { ...PP_BASE, Tags: TAGS }, { observedProperties: PP_READBACK, ccReadModelOmittedKeys: ['Tags'] }),
    });
    const error = await deployError(makeEngine(p, stateBackend), template(PP, PP_BASE));
    expect(error.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(error.message).toContain(
      `Refusing to deploy ${STACK}: a Cloud Control property removal cannot be applied.`
    );
    expect(error.message).toContain(`R (${PP}): Tags is removed from the template`);
    expect(error.message).toContain('CloudFormation removes the tags');
    expect(error.message).toContain('keep Tags declared');
    expect(error.message).toContain('--replace-resource R');
    expect(error.message).not.toContain('secret-team-name');
    expect(p['update']).not.toHaveBeenCalled();
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('refuses a virtual MFA device Tags removal, naming that CloudFormation fails it too', async () => {
    const p = provider();
    const stateBackend = backend({
      R: record(MFA, { ...MFA_BASE, Tags: TAGS }, { observedProperties: MFA_READBACK, ccReadModelOmittedKeys: ['Tags', 'Users'] }),
    });
    const error = await deployError(makeEngine(p, stateBackend), template(MFA, MFA_BASE));
    expect(error.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
    expect(error.message).toContain('CloudFormation fails every Tags change of a virtual MFA device');
    expect(p['update']).not.toHaveBeenCalled();
  });

  it('refuses an unmeasured type by the class cause', async () => {
    const type = 'AWS::Example::Unmeasured';
    const p = provider();
    const error = await deployError(
      makeEngine(p, backend({ R: record(type, { Name: 'n', Flavor: 'x' }, { observedProperties: { Name: 'n' }, ccReadModelOmittedKeys: ['Flavor'] }) })),
      template(type, { Name: 'n' })
    );
    expect(error.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
    expect(error.message).toContain("cdkd sent Flavor and Cloud Control");
    expect(p['update']).not.toHaveBeenCalled();
  });

  it.each([
    ['the own-write read-back holds Tags', { ccReadModelOmittedKeys: [], observedProperties: { ...PP_READBACK, Tags: TAGS } }],
    ['the record has no read-back', {}],
    ['the record is an SDK provider', { provisionedBy: 'sdk' as const, ccReadModelOmittedKeys: ['Tags'] }],
  ])('deploys the removal when %s', async (_name, extra) => {
    const p = provider();
    const engine = makeEngine(p, backend({ R: record(PP, { ...PP_BASE, Tags: TAGS }, extra) }));
    await engine.deploy(STACK, template(PP, PP_BASE));
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('deploys with a warning when only an observed bag of unknown provenance lacks the key', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = getLogger().warn as ReturnType<typeof vi.fn>;
    const p = provider();
    // A refreshed / drift-accepted / imported read-back: no own-write key list.
    const engine = makeEngine(
      p,
      backend({ R: record(PP, { ...PP_BASE, Tags: TAGS }, { observedProperties: PP_READBACK }) })
    );
    await engine.deploy(STACK, template(PP, PP_BASE));
    expect(p['update']).toHaveBeenCalledTimes(1);
    const lines = warn.mock.calls.map((call) => String(call[0]));
    expect(lines.some((l) => l.includes(`R (${PP}): Tags is removed from the template`) && l.includes('go-to-k/cdkd#8171'))).toBe(true);
    expect(lines.join('\n')).not.toContain('secret-team-name');
  });

  it('deploys the removal of a value equal to the schema default the read model left out', async () => {
    // Detective Graph AutoEnableMembers: schema default false, unmeasured by #8040.
    const type = 'AWS::Detective::Graph';
    const run = async (value: unknown) => {
      const p = provider();
      const engine = makeEngine(
        p,
        backend({ R: record(type, { AutoEnableMembers: value }, { observedProperties: {}, ccReadModelOmittedKeys: ['AutoEnableMembers'] }) })
      );
      try {
        await engine.deploy(STACK, template(type, {}));
      } catch (error) {
        return (error as { code?: string }).code;
      }
      return p['update']!.mock.calls.length;
    };
    expect(await run('false')).toBe(1);
    expect(await run(false)).toBe(1);
    // The control: a non-default value is refused.
    expect(await run(true)).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
  });
});

describe("cdkd diff blocks on the same rows (#8171)", () => {
  const records = {
    R: record(PP, { ...PP_BASE, Tags: TAGS }, { observedProperties: PP_READBACK, ccReadModelOmittedKeys: ['Tags'] }),
  };
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: PP,
    desiredProperties: PP_BASE,
    propertyChanges: [{ path: 'Tags', oldValue: TAGS, newValue: undefined, requiresReplacement: false }],
  };

  it('adds one blocking reason in the preview on a Cloud Control route', () => {
    const route = vi.fn().mockReturnValue({ provisionedBy: 'cc-api' });
    const { blocking } = previewTypeAndServiceTokenRefusals(
      new Map([['R', change]]),
      records,
      (t) => t,
      route
    );
    expect(blocking).toHaveLength(1);
    expect(blocking[0]).toContain(`R (${PP}): Tags is removed from the template`);
    expect(blocking[0]).toContain('cdkd deploy refuses this removal before any AWS call.');
  });

  it('warns, never blocks, in the preview when only an unstamped observed bag lacks the key', () => {
    const route = vi.fn().mockReturnValue({ provisionedBy: 'cc-api' });
    const { blocking, warnings } = previewTypeAndServiceTokenRefusals(
      new Map([['R', change]]),
      { R: record(PP, { ...PP_BASE, Tags: TAGS }, { observedProperties: PP_READBACK }) },
      (t) => t,
      route
    );
    expect(blocking).toEqual([]);
    expect(warnings.join('\n')).toContain(`R (${PP}): Tags is removed from the template`);
  });

  it('blocks through computeStackDiff and the real registry route', async () => {
    const registry = new ProviderRegistry();
    registerAllProviders(registry, providerClasses);
    const state = {
      stackName: STACK,
      region: REGION,
      version: STATE_SCHEMA_VERSION_CURRENT,
      outputs: {},
      lastModified: 0,
      resources: records,
    } as StackState;
    const backendStub = { getState: async () => ({ state, etag: 'e' }) } as never;
    const result = await computeStackDiff(
      state,
      template(PP, PP_BASE),
      REGION,
      STACK,
      backendStub,
      new DiffCalculator(),
      { createRouteOf: (input: never) => registry.getProviderFor(input) } as never
    );
    expect(result.blocking.join('\n')).toContain(`R (${PP}): Tags is removed from the template`);
  });
});

describe('the own-write read-back key list (ccReadModelOmittedKeys, #8171)', () => {
  const savedRecord = (b: Backend): ResourceState => {
    for (const call of b.saveState.mock.calls.slice().reverse()) {
      for (const arg of call) {
        const r = (arg as { resources?: Record<string, ResourceState> })?.resources?.['R'];
        if (r !== undefined) return r;
      }
    }
    throw new Error('no saved record R');
  };

  it('after a CREATE names each sent key the Cloud Control model lacked', async () => {
    const p = provider();
    p['create'] = vi.fn(() => Promise.resolve({ physicalId: 'arn:mfa', attributes: {} }));
    p['readCurrentState'] = vi.fn().mockResolvedValue({ VirtualMfaDeviceName: 'mfa', Path: '/', SerialNumber: 'arn:mfa' });
    const b = backend({});
    await makeEngine(p, b, { captureObservedState: true }).deploy(STACK, template(MFA, { ...MFA_BASE, Tags: TAGS }));
    expect(savedRecord(b).ccReadModelOmittedKeys).toEqual(['Tags', 'Users']);
  });

  it('after an in-place UPDATE drops a resent key the model now holds and keeps an unsent proof', async () => {
    const p = provider();
    p['readCurrentState'] = vi.fn().mockResolvedValue({ ...MFA_READBACK, Users: ['u2'] });
    const b = backend({
      R: record(MFA, { ...MFA_BASE, Tags: TAGS }, { observedProperties: MFA_READBACK, ccReadModelOmittedKeys: ['Tags', 'Users'] }),
    });
    await makeEngine(p, b, { captureObservedState: true }).deploy(
      STACK,
      template(MFA, { ...MFA_BASE, Users: ['u2'], Tags: TAGS })
    );
    expect(p['update']).toHaveBeenCalledTimes(1);
    expect(savedRecord(b).ccReadModelOmittedKeys).toEqual(['Tags']);
  });

  it('never proves a key an UPDATE did not send (AWS may have lost it out of band): the later removal only warns', async () => {
    const p = provider();
    // Tags vanished out of band; the update changes Users only and never sends Tags.
    p['readCurrentState'] = vi.fn().mockResolvedValue({ ...MFA_READBACK, Users: ['u2'] });
    const b = backend({
      R: record(MFA, { ...MFA_BASE, Tags: TAGS }, { observedProperties: { ...MFA_READBACK, Users: ['u'] }, ccReadModelOmittedKeys: [] }),
    });
    await makeEngine(p, b, { captureObservedState: true }).deploy(
      STACK,
      template(MFA, { ...MFA_BASE, Users: ['u2'], Tags: TAGS })
    );
    const after = savedRecord(b);
    expect(after.ccReadModelOmittedKeys).toEqual([]);
    // The next deploy removes Tags: deployed, not refused.
    const p2 = provider();
    await makeEngine(p2, backend({ R: after })).deploy(STACK, template(MFA, { ...MFA_BASE, Users: ['u2'] }));
    expect(p2['update']).toHaveBeenCalledTimes(1);
  });

  it('is never written by the deploy-start refresh of an unchanged record (no own write)', async () => {
    const p = provider();
    p['readCurrentState'] = vi.fn().mockResolvedValue(MFA_READBACK);
    // No observedProperties, so the deploy-start refresh reads it back.
    const b = backend({ R: record(MFA, { ...MFA_BASE, Tags: TAGS }) });
    await makeEngine(p, b, { captureObservedState: true }).deploy(STACK, template(MFA, { ...MFA_BASE, Tags: TAGS }));
    expect(p['update']).not.toHaveBeenCalled();
    expect(p['readCurrentState']).toHaveBeenCalled();
    const r = savedRecord(b);
    expect(r.observedProperties).toBeDefined();
    expect(r.ccReadModelOmittedKeys).toBeUndefined();
  });

  it('is not written on an SDK-provider record', async () => {
    const p = provider();
    p['create'] = vi.fn(() => Promise.resolve({ physicalId: 'arn:mfa', attributes: {} }));
    p['readCurrentState'] = vi.fn().mockResolvedValue(MFA_READBACK);
    const b = backend({});
    const engine = new DeployEngine(
      b as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: vi.fn().mockReturnValue(p),
        getProviderFor: vi.fn().mockReturnValue({ provider: p, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      { dryRun: false, captureObservedState: true },
      REGION,
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
    await engine.deploy(STACK, template(MFA, { ...MFA_BASE, Tags: TAGS }));
    expect(savedRecord(b).ccReadModelOmittedKeys).toBeUndefined();
  });
});
