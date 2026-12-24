/**
 * A property cdkd stored as `***`, whatever masked it, is not compared by `cdkd drift`, and a
 * change beside it still is. The records come from a real deploy over a fake provider, as this
 * cdkd writes them and as an older one did (without the list of masked positions).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const log = vi.hoisted(() => ({ lines: [] as string[] }));
const VALUES = vi.hoisted(
  () =>
    ({ db: 'alphaalpha-alphaone', api: 'apikeyapikey-secret' }) as Record<string, string>
);

vi.mock('../../../src/utils/logger.js', () => {
  const write = (...args: unknown[]): void => void log.lines.push(args.map(String).join(' '));
  const fns = {
    setLevel: vi.fn(),
    debug: write,
    info: write,
    warn: write,
    error: write,
    child: () => fns,
  };
  return { getLogger: () => fns, reserveStdoutForPayload: vi.fn() };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {}, iam: { send: vi.fn() }, destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async (command: { input: { SecretId: string } }) => ({
        SecretString: VALUES[command.input.SecretId],
        ARN: `arn:${command.input.SecretId}`,
        VersionId: '00000000-0000-4000-8000-000000000001',
      }),
    },
  }),
}));

const mockGetState =
  vi.fn<
    (
      stackName: string,
      region: string
    ) => Promise<{ state: StackState; etag: string; migrationPending?: boolean } | null>
  >();
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
const mockVerifyBucketExists = vi.fn<() => Promise<void>>();
const mockSaveState =
  vi.fn<
    (
      stackName: string,
      region: string,
      state: StackState,
      options?: { expectedEtag?: string; migrateLegacy?: boolean }
    ) => Promise<string>
  >();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: mockVerifyBucketExists,
    saveState: mockSaveState,
  })),
}));

const mockAcquireLock = vi.fn<() => Promise<boolean>>();
const mockReleaseLock = vi.fn<() => Promise<void>>();
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: mockAcquireLock,
    releaseLock: mockReleaseLock,
  })),
}));

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
const mockRegistryShouldSkip = vi.fn<(resourceType: string) => boolean>(() => false);
const mockRegistryGetProviderFor = vi.fn<(input: { resourceType: string }) => unknown>((input) => ({
    provider: mockRegistryGetProvider(input.resourceType),
    provisionedBy: 'sdk',
  }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: mockRegistryGetProviderFor,
    shouldSkipResource: mockRegistryShouldSkip,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: vi.fn(async () => undefined),
  })),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction/mask-only.js';
function captureStdout(): { output: string[]; restore: () => void } {
  const output: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  return {
    output,
    restore: () => {
      process.stdout.write = original;
    },
  };
}

async function runDrift(args: string[]): Promise<{ output: string; error: unknown }> {
  const cap = captureStdout();
  let error: unknown;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(args, { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    cap.restore();
  }
  return { output: cap.output.join(''), error };
}


import { CHILD, PARENT, secretSplitHarness, type Harness } from '../deployment/_secret-split-harness.js';

const API = '{{resolve:secretsmanager:api}}';
const JOINED = `${VALUES['db']}/${VALUES['api']}`;
const EDITED = 'edited-out-of-band';

const SHAPES: Record<string, unknown> = {
  'Fn::Join of a parameter and a reference': { 'Fn::Join': ['/', [{ Ref: 'Db' }, API]] },
  'Fn::Sub of a parameter and a reference': { 'Fn::Sub': `\${Db}/${API}` },
  'Fn::Join of a mapping entry and a reference': {
    'Fn::Join': ['/', [{ 'Fn::FindInMap': ['M', 'a', 'b'] }, API]],
  },
};
const JOIN = SHAPES['Fn::Join of a parameter and a reference'];

interface Site {
  type: string;
  properties: (value: unknown, beside: string) => Record<string, unknown>;
  read: (properties: Record<string, any>) => { value: unknown; beside: unknown };
  /** A list prints and is accepted whole. */
  list?: true;
}

const SITES: Record<string, Site> = {
  'an SSM parameter value': {
    type: 'AWS::SSM::Parameter',
    properties: (Value, Description) => ({ Name: '/n', Type: 'String', Value, Description }),
    read: (p) => ({ value: p['Value'], beside: p['Description'] }),
  },
  'a Lambda environment member': {
    type: 'AWS::Lambda::Function',
    properties: (A, B) => ({ FunctionName: 'f', Environment: { Variables: { A, B } } }),
    read: (p) => ({ value: p['Environment'].Variables.A, beside: p['Environment'].Variables.B }),
  },
  'a list member': {
    type: 'AWS::Events::Rule',
    properties: (Input, Arn) => ({ Name: 'r', Targets: [{ Id: 'one', Arn, Input }] }),
    read: (p) => ({ value: p['Targets'][0].Input, beside: p['Targets'][0].Arn }),
    list: true,
  },
};

const INPUTS = {
  Parameters: { Db: { Type: 'String', Default: '{{resolve:secretsmanager:db}}' } },
  Mappings: { M: { a: { b: '{{resolve:secretsmanager:db}}' } } },
};

const template = (site: Site, value: unknown): CloudFormationTemplate =>
  ({
    ...INPUTS,
    Resources: { R: { Type: site.type, Properties: site.properties(value, 'as-deployed') } },
  }) as unknown as CloudFormationTemplate;

/** The records of the deploy, as an older cdkd wrote them when `older`. */
function recordsOf(h: Harness, older: boolean): Map<string, StackState> {
  const states = structuredClone(h.states);
  if (older) {
    for (const state of states.values()) {
      for (const record of Object.values(state.resources)) delete record.derivedSecretLeaves;
    }
  }
  return states;
}

describe.each([
  ['a record of this cdkd', false],
  ['a record of an older cdkd', true],
])('%s', (_era, older) => {
  let exits: unknown[];
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    exits = [];
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: unknown) => {
      exits.push(code);
    }) as never);
    mockVerifyBucketExists.mockResolvedValue(undefined);
    mockAcquireLock.mockResolvedValue(true);
    mockReleaseLock.mockResolvedValue(undefined);
    mockSaveState.mockResolvedValue('"e2"');
  });
  afterEach(() => exitSpy.mockRestore());

  async function drift(
    states: Map<string, StackState>,
    live: Record<string, unknown>,
    ...args: string[]
  ): Promise<{ text: string; sent: Array<Record<string, any>>; saved: StackState | undefined }> {
    clearRecordedSecretExpressions();
    log.lines.length = 0;
    exits.length = 0;
    mockSaveState.mockClear();
    const sent: Array<Record<string, any>> = [];
    mockListStacks.mockResolvedValue(
      [...states.keys()].map((stackName) => ({ stackName, region: 'us-east-1' }))
    );
    mockGetState.mockImplementation(async (name) => {
      const state = states.get(name);
      return state === undefined ? null : { state: structuredClone(state), etag: '"e"' };
    });
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => structuredClone(live),
      update: async (_id: string, physicalId: string, _t: string, bag: Record<string, unknown>) => {
        sent.push(structuredClone(bag));
        return { physicalId, wasReplaced: false, attributes: {} };
      },
    });
    const { output } = await runDrift([PARENT, '--region', 'us-east-1', ...args]);
    const text = [output, ...log.lines].join('\n');
    // No run prints a secret, or what someone put in its place.
    for (const secret of [...Object.values(VALUES), EDITED]) expect(text).not.toContain(secret);
    return { text, sent, saved: mockSaveState.mock.calls.at(-1)?.[2] };
  }

  const deployed = async (
    site: Site,
    value: unknown
  ): Promise<{ states: Map<string, StackState>; live: Record<string, any>; record: ResourceState }> => {
    const h = secretSplitHarness();
    h.readsBack = true;
    await h.deploy(template(site, value), { captureObservedState: true });
    const states = recordsOf(h, older);
    const record = states.get(PARENT)!.resources['R']!;
    // Premise: AWS holds the value, state only the mask.
    expect(site.read(h.live.get('R')!).value).toBe(JOINED);
    expect(site.read(record.properties).value).toBe('***');
    return { states, live: structuredClone(h.live.get('R')!), record };
  };

  const rows = Object.entries(SITES).flatMap(([siteName, site]) =>
    Object.entries(SHAPES).map(([shape, value]) => [siteName, shape, site, value] as const)
  );

  it.each(rows)('%s, %s: nothing changed is no drift, and nothing is sent', async (...row) => {
    const { states, live } = await deployed(row[2], row[3]);
    for (const args of [[], ['--accept', '--yes'], ['--revert', '--yes']]) {
      const { text, sent } = await drift(states, live, ...args);
      expect(exits, args.join(' ')).toEqual([]);
      expect(text).not.toContain('drift detected on');
      expect(text).not.toContain('reverted');
      expect(sent).toEqual([]);
    }
  });

  it.each(rows)('%s, %s: a change beside it is reported, reverted, accepted', async (...row) => {
    const [, , site, value] = row;
    const { states, live } = await deployed(site, value);
    const read = site.properties(JOINED, 'beside-edited');
    expect(site.read(live).beside).toBe('as-deployed');

    expect((await drift(states, read)).text).toContain('drift detected on');
    expect(exits).toEqual([1]);

    const { sent } = await drift(states, read, '--revert', '--yes');
    expect(sent).toHaveLength(1);
    // The whole bag goes out: the masked position carries what AWS holds, never the mask.
    expect(site.read(sent[0]!)).toEqual({ value: JOINED, beside: 'as-deployed' });

    if (site.list) return;
    const { saved } = await drift(states, read, '--accept', '--yes');
    const accepted = saved!.resources['R']!.observedProperties!;
    expect(site.read(accepted)).toEqual({ value: '***', beside: 'beside-edited' });
    expect(JSON.stringify(saved)).not.toContain(VALUES['db']);
    exits.length = 0;
    await drift(new Map([[PARENT, saved!]]), read);
    expect(exits).toEqual([]);
  });

  it.each(Object.entries(SITES).filter(([, site]) => site.list === undefined))(
    '%s: an edit of the masked value itself is named as not compared, never as reverted',
    async (_name, site) => {
      const { states } = await deployed(site, JOIN);
      const read = site.properties(EDITED, 'as-deployed');
      const { text, sent } = await drift(states, read, '--revert', '--yes');
      expect(text).toContain('only PARTIALLY compared');
      expect(text).not.toContain('reverted');
      expect(sent).toEqual([]);
      const { text: json } = await drift(states, read, '--json');
      expect(json).toContain('"derivedSecret"');
    }
  );

  it('a `***` the template itself holds is compared: a hand edit is drift', async () => {
    const site = SITES['an SSM parameter value']!;
    const h = secretSplitHarness();
    h.readsBack = true;
    await h.deploy(template(site, '***'), { captureObservedState: true });
    const states = recordsOf(h, older);
    await drift(states, site.properties('***', 'as-deployed'));
    expect(exits).toEqual([]);
    const read = site.properties(EDITED, 'as-deployed');
    expect((await drift(states, read)).text).toContain('drift detected on');
    expect(exits).toEqual([1]);
  });

  it('a mask in a record with no fingerprint is drift, as before', async () => {
    const { states, live, record } = await deployed(SITES['an SSM parameter value']!, JOIN);
    delete record.maskedPropertyFingerprints;
    delete record.derivedSecretLeaves;
    expect((await drift(states, live)).text).toContain('drift detected on');
    expect(exits).toEqual([1]);
  });

  it('a masked value AWS no longer reports is still drift', async () => {
    const { states } = await deployed(SITES['an SSM parameter value']!, JOIN);
    const { text } = await drift(states, { Name: '/n', Type: 'String', Description: 'as-deployed' });
    expect(text).toContain('drift detected on');
    expect(exits).toEqual([1]);
  });

  it("a nested child's resource is not compared at the mask, and is beside it", async () => {
    const site = SITES['an SSM parameter value']!;
    const h = secretSplitHarness();
    h.readsBack = true;
    await h.deploy(
      {
        Resources: {
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: {},
            Metadata: { 'aws:asset:path': 'child.nested.template.json' },
          },
        },
      } as unknown as CloudFormationTemplate,
      { captureObservedState: true },
      template(site, JOIN)
    );
    const states = recordsOf(h, older);
    expect(site.read(states.get(CHILD)!.resources['R']!.properties).value).toBe('***');
    expect((await drift(states, site.properties(JOINED, 'as-deployed'))).text).not.toContain(
      'drift detected on'
    );
    expect(exits).toEqual([]);
    expect((await drift(states, site.properties(JOINED, 'beside-edited'))).text).toContain(
      'Description'
    );
    expect(exits).toEqual([1]);
  });
});

describe('what the writer lists', () => {
  it.each(Object.entries(SITES))('%s: the masked position', async (_name, site) => {
    const h = secretSplitHarness();
    h.readsBack = true;
    await h.deploy(template(site, JOIN), { captureObservedState: true });
    const { properties, derivedSecretLeaves } = h.states.get(PARENT)!.resources['R']!;
    expect(derivedSecretLeaves).toHaveLength(1);
    const at = derivedSecretLeaves![0]!.reduce((v: any, key) => v[key], properties);
    expect(at).toBe('***');
  });

  it('not a `***` the template itself holds', async () => {
    const h = secretSplitHarness();
    h.readsBack = true;
    await h.deploy(template(SITES['an SSM parameter value']!, '***'));
    expect(h.states.get(PARENT)!.resources['R']!.derivedSecretLeaves).toBeUndefined();
  });
});
