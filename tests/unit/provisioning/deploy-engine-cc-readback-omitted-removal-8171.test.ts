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
import { previewNodeRefusals } from '../../../src/cli/commands/diff-recursive/node-refusals.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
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
/** No measured outcome, so only the record's own proof refuses (a measured failure needs none, #8874). */
const UNMEASURED = 'AWS::Unmeasured::Type';
const MFA_BASE = { VirtualMfaDeviceName: 'mfa', Users: ['u'] };
/** The measured device's whole read model. */
const MFA_READBACK = { Path: '/', SerialNumber: 'arn:mfa', VirtualMfaDeviceName: 'mfa' };
const TAGS = [{ Key: 'team', Value: 'secret-team-name' }];

type Provider = Record<string, ReturnType<typeof vi.fn>>;
type Backend = { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };

/** What Cloud Control returns when the plan re-reads a resource; undefined reads nothing. */
const readCcResourceModel = vi.fn();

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
      getCloudControlProvider: () => ({ readCcResourceModel }),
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
  it('deploys a provisioned product Tags removal without a refusal or warning: cdkd applies it after the update (go-to-k/cdkd#8180)', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = getLogger().warn as ReturnType<typeof vi.fn>;
    const p = provider();
    const stateBackend = backend({
      R: record(PP, { ...PP_BASE, Tags: TAGS }, { observedProperties: PP_READBACK, ccReadModelOmittedKeys: ['Tags'] }),
    });
    await makeEngine(p, stateBackend).deploy(STACK, template(PP, PP_BASE));
    expect(p['update']).toHaveBeenCalledTimes(1);
    const lines = warn.mock.calls.map((call) => String(call[0]));
    expect(lines.some((l) => l.includes('Tags is removed from the template'))).toBe(false);
  });

  it('refuses a virtual MFA device Tags removal, naming that CloudFormation fails it too', async () => {
    const p = provider();
    const stateBackend = backend({
      R: record(MFA, { ...MFA_BASE, Tags: TAGS }, { observedProperties: MFA_READBACK, ccReadModelOmittedKeys: ['Tags', 'Users'] }),
    });
    const error = await deployError(makeEngine(p, stateBackend), template(MFA, MFA_BASE));
    expect(error.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(error.message).toContain(
      `Refusing to deploy ${STACK}: a Cloud Control property removal cannot be applied.`
    );
    expect(error.message).toContain(`R (${MFA}): Tags is removed from the template`);
    expect(error.message).toContain('CloudFormation fails every Tags change of a virtual MFA device');
    expect(error.message).toContain('keep Tags declared');
    expect(error.message).toContain('--replace-resource R');
    expect(error.message).not.toContain('secret-team-name');
    expect(p['update']).not.toHaveBeenCalled();
    expect(stateBackend.saveState).not.toHaveBeenCalled();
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

  it('deploys a removal whose recorded omission is stale: Cloud Control returns the key now (#9007)', async () => {
    const type = 'AWS::Example::Unmeasured';
    const extra = { observedProperties: { Name: 'n' }, ccReadModelOmittedKeys: ['Flavor'] };
    const run = (p: Provider) =>
      makeEngine(p, backend({ R: record(type, { Name: 'n', Flavor: 'x' }, extra) }));
    readCcResourceModel.mockResolvedValueOnce({ Name: 'n', Flavor: 'x' });
    const p = provider();
    await run(p).deploy(STACK, template(type, { Name: 'n' }));
    expect(p['update']).toHaveBeenCalledTimes(1);
    expect(readCcResourceModel.mock.calls).toEqual([[type, 'p', expect.objectContaining({ withheld: true })]]);
    // A changed sibling refuses nothing, so the plan reads nothing.
    await run(provider()).deploy(STACK, template(type, { Name: 'n2', Flavor: 'x' }));
    expect(readCcResourceModel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the own-write read-back holds Tags', { ccReadModelOmittedKeys: [], observedProperties: { ...MFA_READBACK, Tags: TAGS } }],
    ['the record has no read-back', {}],
    ['the record is an SDK provider', { provisionedBy: 'sdk' as const, ccReadModelOmittedKeys: ['Tags'] }],
  ])('deploys the removal when %s', async (_name, extra) => {
    const p = provider();
    const engine = makeEngine(p, backend({ R: record(UNMEASURED, { ...MFA_BASE, Tags: TAGS }, extra) }));
    await engine.deploy(STACK, template(UNMEASURED, MFA_BASE));
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('deploys with a warning when only an observed bag of unknown provenance lacks the key', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = getLogger().warn as ReturnType<typeof vi.fn>;
    const p = provider();
    // A refreshed / drift-accepted / imported read-back: no own-write key list.
    const engine = makeEngine(
      p,
      backend({ R: record(UNMEASURED, { ...MFA_BASE, Tags: TAGS }, { observedProperties: MFA_READBACK }) })
    );
    await engine.deploy(STACK, template(UNMEASURED, MFA_BASE));
    expect(p['update']).toHaveBeenCalledTimes(1);
    const lines = warn.mock.calls.map((call) => String(call[0]));
    expect(lines.some((l) => l.includes(`R (${UNMEASURED}): Tags is removed from the template`) && l.includes('go-to-k/cdkd#8171'))).toBe(true);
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
  it('stops blocking a stale omission, reading in the stack region, and keeps a current one (#9007)', async () => {
    const type = 'AWS::Example::Unmeasured';
    const change = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: type,
      desiredProperties: { Name: 'n' },
      propertyChanges: [{ path: 'Flavor', oldValue: 'x', newValue: undefined, requiresReplacement: false }],
    } as ResourceChange;
    const stale = record(type, { Name: 'n', Flavor: 'x' }, { observedProperties: { Name: 'n' }, ccReadModelOmittedKeys: ['Flavor'] });
    const run = async (model: Record<string, unknown> | undefined) => {
      let inRegion = false;
      const read = vi
        .spyOn(CloudControlProvider.prototype, 'readCcResourceModel')
        .mockImplementation(() => {
          expect(inRegion).toBe(true);
          return Promise.resolve(model);
        });
      const inStackRegion = async <T>(body: () => Promise<T>): Promise<T> => {
        inRegion = true;
        try {
          return await body();
        } finally {
          inRegion = false;
        }
      };
      const { blocking } = await previewNodeRefusals({
        changes: new Map([['R', change]]),
        stateResources: { R: stale },
        stackHasInstanceId: true,
        template: template(type, { Name: 'n' }),
        knownConditions: {},
        maskForLog: (t) => t,
        scope: { template: template(type, { Name: 'n' }), knownConditions: {} } as never,
        options: {
          createRouteOf: () => ({ provisionedBy: 'cc-api' }),
          ssmNameHeal: 'pending',
          preflight: { registry: new ProviderRegistry(), inStackRegion },
        },
      });
      expect(read).toHaveBeenCalledTimes(1);
      read.mockRestore();
      return blocking.join('\n');
    };
    expect(await run({ Name: 'n', Flavor: 'x' })).toBe('');
    expect(await run({ Name: 'n' })).toContain('Flavor is removed from the template');
    expect(await run(undefined)).toContain('Flavor is removed from the template');
  });

  const records = {
    R: record(MFA, { ...MFA_BASE, Tags: TAGS }, { observedProperties: MFA_READBACK, ccReadModelOmittedKeys: ['Tags'] }),
  };
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: MFA,
    desiredProperties: MFA_BASE,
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
    expect(blocking[0]).toContain(`R (${MFA}): Tags is removed from the template`);
    expect(blocking[0]).toContain('cdkd deploy refuses this removal before any AWS call that changes a resource.');
  });

  it('warns, never blocks, in the preview when only an unstamped observed bag lacks the key', () => {
    const route = vi.fn().mockReturnValue({ provisionedBy: 'cc-api' });
    const { blocking, warnings } = previewTypeAndServiceTokenRefusals(
      new Map([['R', { ...change, resourceType: UNMEASURED }]]),
      { R: record(UNMEASURED, { ...MFA_BASE, Tags: TAGS }, { observedProperties: MFA_READBACK }) },
      (t) => t,
      route
    );
    expect(blocking).toEqual([]);
    expect(warnings.join('\n')).toContain(`R (${UNMEASURED}): Tags is removed from the template`);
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
      template(MFA, MFA_BASE),
      REGION,
      STACK,
      backendStub,
      new DiffCalculator(),
      { createRouteOf: (input: never) => registry.getProviderFor(input) } as never
    );
    expect(result.blocking.join('\n')).toContain(`R (${MFA}): Tags is removed from the template`);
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
    p['create'] = vi.fn(() =>
      Promise.resolve({
        physicalId: 'arn:mfa',
        attributes: {},
        sentTopLevelKeys: ['VirtualMfaDeviceName', 'Users', 'Tags'],
      })
    );
    p['readCurrentState'] = vi.fn().mockResolvedValue({ VirtualMfaDeviceName: 'mfa', Path: '/', SerialNumber: 'arn:mfa' });
    const b = backend({});
    await makeEngine(p, b, { captureObservedState: true }).deploy(STACK, template(MFA, { ...MFA_BASE, Tags: TAGS }));
    expect(savedRecord(b).ccReadModelOmittedKeys).toEqual(['Tags', 'Users']);
  });

  it('after an in-place UPDATE drops a resent key the model now holds and keeps an unsent proof', async () => {
    const p = provider();
    p['readCurrentState'] = vi.fn().mockResolvedValue({ ...MFA_READBACK, Users: ['u2'] });
    p['update'] = vi.fn((_id: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, attributes: {}, sentTopLevelKeys: ['Users'] })
    );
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
    p['update'] = vi.fn((_id: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, attributes: {}, sentTopLevelKeys: ['Users'] })
    );
    const b = backend({
      R: record(UNMEASURED, { ...MFA_BASE, Tags: TAGS }, { observedProperties: { ...MFA_READBACK, Users: ['u'] }, ccReadModelOmittedKeys: [] }),
    });
    await makeEngine(p, b, { captureObservedState: true }).deploy(
      STACK,
      template(UNMEASURED, { ...MFA_BASE, Users: ['u2'], Tags: TAGS })
    );
    const after = savedRecord(b);
    expect(after.ccReadModelOmittedKeys).toEqual([]);
    // The next deploy removes Tags: deployed, not refused.
    const p2 = provider();
    await makeEngine(p2, backend({ R: after })).deploy(STACK, template(UNMEASURED, { ...MFA_BASE, Users: ['u2'] }));
    expect(p2['update']).toHaveBeenCalledTimes(1);
  });

  it('takes "sent" from the provider, not the record: a key it dropped or held (***) is never proven', async () => {
    const p = provider();
    // The record holds Tags as `***` (NoEcho-held) and plaintext is desired;
    // the provider reports it wrote Users only (Tags left out of the patch).
    p['update'] = vi.fn((_id: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, attributes: {}, sentTopLevelKeys: ['Users'] })
    );
    p['readCurrentState'] = vi.fn().mockResolvedValue({ ...MFA_READBACK, Users: ['u2'] });
    const b = backend({
      R: record(MFA, { ...MFA_BASE, Tags: '***' }, { observedProperties: MFA_READBACK, ccReadModelOmittedKeys: [] }),
    });
    await makeEngine(p, b, { captureObservedState: true }).deploy(
      STACK,
      template(MFA, { ...MFA_BASE, Users: ['u2'], Tags: TAGS })
    );
    expect(savedRecord(b).ccReadModelOmittedKeys).toEqual([]);
  });

  it('proves nothing on a create whose provider does not report what it wrote', async () => {
    const p = provider();
    p['create'] = vi.fn(() => Promise.resolve({ physicalId: 'arn:mfa', attributes: {} }));
    p['readCurrentState'] = vi.fn().mockResolvedValue(MFA_READBACK);
    const b = backend({});
    await makeEngine(p, b, { captureObservedState: true }).deploy(STACK, template(MFA, { ...MFA_BASE, Tags: TAGS }));
    expect(savedRecord(b).ccReadModelOmittedKeys).toBeUndefined();
  });

  it('a replacement inside update() proves only what it sent, carrying no earlier proof', async () => {
    const p = provider();
    p['update'] = vi.fn(() =>
      Promise.resolve({ physicalId: 'arn:mfa2', wasReplaced: true, attributes: {}, sentTopLevelKeys: ['Users'] })
    );
    p['readCurrentState'] = vi.fn().mockResolvedValue(MFA_READBACK);
    const b = backend({
      R: record(MFA, { ...MFA_BASE, Tags: TAGS }, { observedProperties: MFA_READBACK, ccReadModelOmittedKeys: ['Tags'] }),
    });
    await makeEngine(p, b, { captureObservedState: true }).deploy(
      STACK,
      template(MFA, { ...MFA_BASE, Users: ['u2'], Tags: TAGS })
    );
    expect(savedRecord(b).ccReadModelOmittedKeys).toEqual(['Users']);
  });

  it('a create-only replacement writes the proof from the new resource create', async () => {
    const p = provider();
    p['create'] = vi.fn(() =>
      // Tags not sent this time: the deleted copy's proof of it must not carry.
      Promise.resolve({ physicalId: 'arn:mfa2', attributes: {}, sentTopLevelKeys: ['VirtualMfaDeviceName', 'Users'] })
    );
    p['readCurrentState'] = vi.fn().mockResolvedValue({ ...MFA_READBACK, VirtualMfaDeviceName: 'mfa2' });
    const b = backend({
      R: record(MFA, { ...MFA_BASE, Tags: TAGS }, { observedProperties: MFA_READBACK, ccReadModelOmittedKeys: ['Tags'] }),
    });
    await makeEngine(p, b, { captureObservedState: true, forceStatefulRecreation: true }).deploy(
      STACK,
      template(MFA, { ...MFA_BASE, VirtualMfaDeviceName: 'mfa2', Tags: TAGS })
    );
    expect(p['create']).toHaveBeenCalledTimes(1);
    expect(savedRecord(b).ccReadModelOmittedKeys).toEqual(['Users']);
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
    p['create'] = vi.fn(() =>
      Promise.resolve({ physicalId: 'arn:mfa', attributes: {}, sentTopLevelKeys: ['Users', 'Tags'] })
    );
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
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
    await engine.deploy(STACK, template(MFA, { ...MFA_BASE, Tags: TAGS }));
    expect(savedRecord(b).ccReadModelOmittedKeys).toBeUndefined();
  });
});

describe('a generated sample of the population through both entry points (#8171)', async () => {
  const { readFileSync } = await import('node:fs');
  const { join, resolve } = await import('node:path');
  const { TOP_LEVEL_PROPERTIES } = await import('../../../src/provisioning/top-level-required.generated.js');
  const { decideCcReadbackOmittedRemoval } = await import(
    '../../../src/provisioning/cc-readback-omitted-removals.js'
  );
  const ROOT = resolve(__dirname, '../../..');
  const readJson = (path: string) => JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as Record<string, unknown>;
  const tier2 = (readJson('docs/_generated/provider-coverage.json')['tier2'] as unknown[]).map((t) =>
    typeof t === 'string' ? t : (t as { type: string }).type
  );
  const fixed = (file: string, type: string): Set<string> =>
    new Set(
      ((readJson(`tests/fixtures/${file}`)['types'] as Record<string, string[][]>)[type] ?? [])
        .filter((p) => p.length === 1)
        .map((p) => p[0]!)
    );
  const holdsCreateOnly = (type: string): Set<string> =>
    new Set(
      (
        (readJson('tests/fixtures/cfn-registry-create-only-paths.json')['types'] as Record<string, string[][]>)[
          type
        ] ?? []
      ).map((p) => p[0]!)
    );
  const { FALLBACK_NAME_RULES } = await import('../../../src/provisioning/resource-name/fallback-rules.js');
  const { removalMeasuredToReplace } = await import('../../../src/analyzer/replacement-rules/removal-arm.js');
  const VALUE = 'cdkd-8171-sample';
  // #8040 shrinks the pool as removals are measured. Sample across the
  // remaining population after filtering so the coverage floor stays fixed.
  const candidates: Array<{ type: string; property: string }> = [];
  for (const type of tier2) {
    // A type cdkd names itself (#5095) gets a generated name on `template(type, {})`
    // that this sample's record lacks, a record no deploy writes (cdkd records the
    // name it generated), so its plan also changes the name and the deploy takes
    // another path (seen once the sample shifted onto OpenSearchServerless
    // SecurityConfig, go-to-k/cdkd#8169).
    if (Object.hasOwn(FALLBACK_NAME_RULES, type)) continue;
    // A key holding a create-only path, nested ones included, is skipped: removing it
    // replaces the resource, so a stateful type's plan stops at
    // STATEFUL_REPLACE_BLOCKED first (seen once a schema refresh moved the
    // sample onto `AWS::MSK::Channel` S3DestinationConfiguration, PR #8389).
    const skip = new Set([
      ...holdsCreateOnly(type),
      ...fixed('cfn-registry-read-only-paths.json', type),
    ]);
    for (const property of TOP_LEVEL_PROPERTIES.get(type) ?? []) {
      // A removal measured to replace also stops at STATEFUL_REPLACE_BLOCKED (seen
      // once #8040 batch 11 moved the sample onto SageMaker ModelPackage ModelCard).
      if (skip.has(property) || removalMeasuredToReplace(type, [property], VALUE)) continue;
      const proven = { provisionedBy: 'cc-api' as const, properties: { [property]: VALUE }, observedProperties: {}, ccReadModelOmittedKeys: [property] };
      if (!decideCcReadbackOmittedRemoval(type, property, proven).refused) continue;
      candidates.push({ type, property });
    }
  }

  const stride = Math.max(1, Math.floor(candidates.length / 20));
  const rows = candidates.filter((_, index) => index % stride === 0);

  it('samples enough rows', () => {
    expect(rows.length).toBeGreaterThanOrEqual(20);
  });

  it('refuses each sampled proven row in DeployEngine.deploy (refuseUnsafePlan) and blocks it in the diff preview', async () => {
    const missed: string[] = [];
    for (const { type, property } of rows) {
      const rec = record(type, { [property]: VALUE }, { observedProperties: {}, ccReadModelOmittedKeys: [property] });
      const p = provider();
      let code: string | undefined;
      try {
        await makeEngine(p, backend({ R: rec })).deploy(STACK, template(type, {}));
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      const { blocking } = previewTypeAndServiceTokenRefusals(
        new Map([
          [
            'R',
            {
              logicalId: 'R',
              changeType: 'UPDATE',
              resourceType: type,
              desiredProperties: {},
              propertyChanges: [{ path: property, oldValue: VALUE, newValue: undefined, requiresReplacement: false }],
            },
          ],
        ]),
        { R: rec },
        (t) => t,
        vi.fn().mockReturnValue({ provisionedBy: 'cc-api' })
      );
      if (code !== CC_WRITE_ONLY_REMOVAL_REFUSED || p['update']!.mock.calls.length > 0 ||
        blocking.filter((line) => line.includes(`R (${type}): ${property} is removed from the template`)).length !== 1) {
        missed.push(`${type}.${property} deploy=${code} diff=${blocking.length}`);
      }
    }
    expect(missed).toEqual([]);
  });

  it('skips a key holding a nested create-only path: its removal is a replacement, refused as one', async () => {
    // The excluded shape, pinned so the skip cannot hide a regression: a
    // stateful type's key holding only nested create-only paths.
    const type = 'AWS::MSK::Channel';
    const property = 'S3DestinationConfiguration';
    expect(holdsCreateOnly(type).has(property)).toBe(true);
    expect(fixed('cfn-registry-create-only-paths.json', type).has(property)).toBe(false);
    expect(rows.some((r) => r.type === type && r.property === property)).toBe(false);
    const rec = record(type, { [property]: VALUE }, { observedProperties: {}, ccReadModelOmittedKeys: [property] });
    const p = provider();
    let code: string | undefined;
    try {
      await makeEngine(p, backend({ R: rec })).deploy(STACK, template(type, {}));
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(code).toBe('STATEFUL_REPLACE_BLOCKED');
    expect(p['update']!.mock.calls.length).toBe(0);
  });
});

describe('the removed-key list a lagging read-back writes (ccRemovalShownKeys, go-to-k/cdkd#8509)', () => {
  const savedRecord = (b: Backend): ResourceState => {
    for (const call of b.saveState.mock.calls.slice().reverse()) {
      for (const arg of call) {
        const r = (arg as { resources?: Record<string, ResourceState> })?.resources?.['R'];
        if (r !== undefined) return r;
      }
    }
    throw new Error('no saved record R');
  };
  const removeUsers = async (readback: Record<string, unknown>): Promise<ResourceState> => {
    const p = provider();
    p['readCurrentState'] = vi.fn().mockResolvedValue(readback);
    p['update'] = vi.fn((_id: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, attributes: {}, sentTopLevelKeys: [] })
    );
    const b = backend({
      R: record(MFA, { ...MFA_BASE }, { observedProperties: { ...MFA_READBACK, Users: ['u'] } }),
    });
    await makeEngine(p, b, { captureObservedState: true }).deploy(
      STACK,
      template(MFA, { VirtualMfaDeviceName: 'mfa' })
    );
    expect(p['update']).toHaveBeenCalledTimes(1);
    return savedRecord(b);
  };

  it('names a key the in-place update removed that the read right after still shows', async () => {
    expect((await removeUsers({ ...MFA_READBACK, Users: ['u'] })).ccRemovalShownKeys).toEqual(['Users']);
  });

  it('names nothing once the read shows the removal', async () => {
    expect((await removeUsers({ ...MFA_READBACK })).ccRemovalShownKeys).toBeUndefined();
  });
});
