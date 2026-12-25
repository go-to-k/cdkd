/**
 * go-to-k/cdkd#7844 review round 1, item G: the two non-deploy writers that
 * resolve a template into state, `cdkd scrub` and `cdkd import`, persist no
 * `Fn::Split` piece of a secret. `scrubStack` repairs a record an older cdkd
 * wrote with the piece in the clear (properties, readback and the attribute
 * echo); `cdkd import` resolves the template into a fresh record and captures
 * its readback. The REAL resolver and writers; AWS reads are doubled.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const SECRET = 'PZ7QK2WM-XB9RN4TF';
const PIECE = 'PZ7QK2WM';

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
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    secretsManager: {
      send: vi.fn(async () => ({ SecretString: 'PZ7QK2WM-XB9RN4TF' })),
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    async send(): Promise<unknown> {
      return { SecretString: 'PZ7QK2WM-XB9RN4TF' };
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

const { scrubStack } = await import('../../../src/cli/commands/scrub.js');
const { resolveImportedProperties, captureObservedForImportedResources, ObservedBaselineRefusals } =
  await import('../../../src/cli/commands/import.js');
const { getLogger } = await import('../../../src/utils/logger.js');

const REF = '{{resolve:secretsmanager:scrub-import-7844}}';
const PROPERTIES = {
  Type: 'String',
  Value: { 'Fn::Select': [0, { 'Fn::Split': ['-', REF] }] },
  Description: 'plain description',
};
const TEMPLATE = {
  Resources: { Param: { Type: 'AWS::SSM::Parameter', Properties: PROPERTIES } },
  Outputs: {},
} as unknown as CloudFormationTemplate;

/** Every four-character run of the secret (a longer leak contains one). */
function runsIn(value: unknown): string[] {
  const text = JSON.stringify(value);
  const out: string[] = [];
  for (let i = 0; i + 4 <= SECRET.length; i++) {
    const run = SECRET.slice(i, i + 4);
    if (!run.includes('-') && text.includes(run)) out.push(run);
  }
  return out;
}

describe('cdkd scrub repositions a stored Fn::Split piece (go-to-k/cdkd#7844)', () => {
  it('leaves no run of the secret in the saved record', async () => {
    const state = {
      version: 11,
      region: 'us-east-1',
      stackName: 'S',
      resources: {
        Param: {
          physicalId: 'CFN-Param-x',
          resourceType: 'AWS::SSM::Parameter',
          // What a pre-fix cdkd persisted: the piece in the clear.
          properties: { Type: 'String', Value: PIECE, Description: 'plain description' },
          observedProperties: { Type: 'String', Value: PIECE, Description: 'plain description' },
          attributes: { Value: PIECE, Type: 'String' },
          dependencies: [],
        },
      },
      outputs: {},
      lastModified: 0,
    } as StackState;
    const saveState = vi.fn().mockResolvedValue('etag-2');
    await scrubStack(
      { stackName: 'S', template: TEMPLATE } as never,
      'us-east-1',
      {
        getState: vi.fn().mockResolvedValue({ state, etag: 'etag-1' }),
        saveState,
        purgeNoncurrentVersions: vi.fn().mockResolvedValue(undefined),
        listStacks: vi.fn().mockResolvedValue([]),
      } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
        listRetiringExports: vi.fn().mockResolvedValue(undefined),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      { dryRun: false, logger: getLogger() } as never
    );
    const saved = saveState.mock.calls.at(-1)?.[2] as StackState | undefined;
    expect(saved, 'scrub saved the repaired record').toBeDefined();
    expect(runsIn(saved)).toEqual([]);
    expect(saved!.resources['Param']!.properties['Description']).toBe('plain description');
  });
});

describe('cdkd import persists no Fn::Split piece (go-to-k/cdkd#7844)', () => {
  it('leaves no run of the secret in the imported record or its readback', async () => {
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 'import-7844',
      region: 'us-east-1',
      resources: {
        Param: {
          physicalId: '/app/p',
          resourceType: 'AWS::SSM::Parameter',
          properties: structuredClone(PROPERTIES),
          attributes: { Value: PIECE, Type: 'String' },
        } as ResourceState,
      },
      outputs: {},
      lastModified: 0,
    };
    const refusals = await resolveImportedProperties(
      state,
      TEMPLATE,
      'us-east-1',
      {} as never,
      getLogger()
    );
    const registry = {
      getProviderFor: () => ({
        provider: {
          readCurrentState: async () => ({
            Type: 'String',
            Value: PIECE,
            Description: 'plain description',
          }),
        },
        provisionedBy: 'sdk',
      }),
    } as unknown as Parameters<typeof captureObservedForImportedResources>[1];
    await captureObservedForImportedResources(
      state,
      registry,
      getLogger(),
      refusals instanceof ObservedBaselineRefusals ? refusals : new ObservedBaselineRefusals(),
      new Set(['Param']),
      'reconcile-with-aws'
    );
    expect(runsIn(state.resources['Param'])).toEqual([]);
    expect(state.resources['Param']!.properties['Description']).toBe('plain description');
  });
});
