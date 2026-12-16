import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8399: a listener record an older cdkd captured on AWS Emulator
// holds the OIDC client secret in `observedProperties` (the emulator's read
// returned it). `drift --accept` writes the record back and `drift --revert`
// takes it as the desired bag: neither may carry or resend the old plaintext.

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const mockSaveState = vi.fn<(s: string, r: string, state: StackState) => Promise<string>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const provider = vi.hoisted(() => ({
  readCurrentState: vi.fn(),
  update: vi.fn(),
  canonicalizeDriftProperties: undefined as unknown,
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => provider,
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
// The real listener update, for what it SENDS: the ELBv2 client it builds.
const elbv2Send = vi.hoisted(() => vi.fn(async (_cmd: unknown) => ({})));
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>()),
  ElasticLoadBalancingV2Client: function ElasticLoadBalancingV2Client() {
    return { send: elbv2Send, config: { region: async () => 'us-east-1' } };
  },
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { withoutRecordedOidcSecrets } from '../../../src/provisioning/providers/elbv2/oidc-secret.js';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';

const emulator = (on: boolean) =>
  setAwsEndpointOverrideSource(on ? () => ({ endpoint: 'https://127.0.0.1:9297' }) : undefined);

const LISTENER = 'AWS::ElasticLoadBalancingV2::Listener';
const OIDC = { Issuer: 'https://idp.example.com', ClientId: 'cdkd' };
const actions = (oidc: Record<string, unknown>) => [
  { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: oidc },
  { Type: 'fixed-response', Order: 2, FixedResponseConfig: { StatusCode: '200' } },
];
const listenerRecord = (): ResourceState =>
  ({
    physicalId: 'arn:aws:elasticloadbalancing:us-east-1:000000000000:listener/app/lb/0123456789abcdef/fedcba9876543210',
    resourceType: LISTENER,
    properties: { Port: 9443, Protocol: 'HTTPS', DefaultActions: actions({ ...OIDC, ClientSecret: 'tmpl' }) },
    // Captured by an older cdkd on AWS Emulator, whose read returned the secret.
    observedProperties: {
      Port: 9443,
      Protocol: 'HTTPS',
      DefaultActions: actions({ ...OIDC, ClientSecret: 'old-plaintext' }),
    },
  }) as ResourceState;
const state = (): { state: StackState; etag: string } => ({
  state: {
    version: 2,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: { L: listenerRecord() },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

async function runDrift(args: string[]): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch {
    // drift exits non-zero over drift; the assertions read what it did
  } finally {
    process.stdout.write = original;
  }
}

let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  const real = new ELBv2Provider();
  provider.canonicalizeDriftProperties = real.canonicalizeDriftProperties.bind(real);
  mockGetState.mockReset().mockResolvedValue(state());
  mockSaveState.mockReset().mockResolvedValue('"etag-2"');
  // The live listener moved to port 9444 out of band; the read is stripped.
  provider.readCurrentState.mockReset().mockResolvedValue({
    Port: 9444,
    Protocol: 'HTTPS',
    DefaultActions: actions(OIDC),
  });
  provider.update.mockReset().mockResolvedValue({ physicalId: listenerRecord().physicalId, wasReplaced: false });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
  emulator(false);
});

/** A record with no captured read-back: drift compares against the template. */
const templateOnly = (): { state: StackState; etag: string } => {
  const s = state();
  const { observedProperties: _observed, ...record } = s.state.resources['L']!;
  s.state.resources['L'] = record as ResourceState;
  return s;
};
const modifyListenerInputs = () =>
  elbv2Send.mock.calls
    .map(([cmd]) => cmd as unknown as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((cmd) => cmd.constructor.name === 'ModifyListenerCommand')
    .map((cmd) => cmd.input);

describe('a port-only drift --revert of an OIDC listener with a template baseline (go-to-k/cdkd#8399)', () => {
  beforeEach(() => {
    const real = new ELBv2Provider();
    provider.update.mockImplementation(real.update.bind(real));
    elbv2Send.mockReset().mockResolvedValue({});
    mockGetState.mockResolvedValue(templateOnly());
  });

  it('on AWS still sends the default actions with the template secret ModifyListener requires', async () => {
    await runDrift(['--revert', '--yes']);
    const [input] = modifyListenerInputs();
    expect(input?.['Port']).toBe(9443);
    expect(JSON.stringify(input?.['DefaultActions'])).toContain('"ClientSecret":"tmpl"');
  });

  it('on AWS Emulator is refused before any write: the payload would carry the secret-less read-back', async () => {
    emulator(true);
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalled();
    expect(modifyListenerInputs()).toEqual([]);
  });
});

describe('a listener whose properties an older cdkd import took from the emulator read-back (go-to-k/cdkd#8399)', () => {
  const imported = (): { state: StackState; etag: string } => {
    const s = state();
    const record = s.state.resources['L']!;
    record.properties = { ...record.properties, DefaultActions: actions({ ...OIDC, ClientSecret: 'live-plaintext' }) };
    return s;
  };

  it('drift --accept on AWS Emulator keeps properties, which it cannot tell from a declared secret', async () => {
    emulator(true);
    mockGetState.mockResolvedValue(imported());
    await runDrift(['--accept', '--yes']);
    const saved = mockSaveState.mock.calls.at(-1)![2].resources['L']!;
    expect(saved.observedProperties?.['Port']).toBe(9444);
    expect(JSON.stringify(saved.observedProperties)).not.toContain('old-plaintext');
    // Stripping it would put a declared secret out of the next diff's previous
    // side (a phantom update) and out of a rollback's desired bag (a refusal).
    expect(saved.properties).toEqual(imported().state.resources['L']!.properties);
  });

  it('a display on AWS Emulator leaves it out; a load for a write, or AWS, keeps it', () => {
    const input = imported().state;
    const props = input.resources['L']!.properties;
    expect(withoutRecordedOidcSecrets(input, { forDisplay: true }).resources['L']!.properties).toBe(props);
    emulator(true);
    expect(withoutRecordedOidcSecrets(input).resources['L']!.properties).toBe(props);
    expect(
      JSON.stringify(withoutRecordedOidcSecrets(input, { forDisplay: true }).resources['L']!.properties)
    ).not.toContain('live-plaintext');
  });
});

describe('a listener record holding an older capture of the OIDC client secret (go-to-k/cdkd#8399)', () => {
  it('drift --accept of a port-only drift writes the record back without it', async () => {
    await runDrift(['--accept', '--yes']);
    expect(mockSaveState).toHaveBeenCalled();
    const saved = mockSaveState.mock.calls.at(-1)![2].resources['L']!;
    expect(saved.observedProperties?.['Port']).toBe(9444);
    expect(JSON.stringify(saved.observedProperties)).not.toContain('old-plaintext');
    // The template intent is not the read-back: it is left as it is.
    expect(JSON.stringify(saved.properties)).toContain('tmpl');
  });

  it('drift --revert of a drifted default action never resends it as the desired value', async () => {
    // The out-of-band change is to the action itself, so the revert overlays
    // the recorded action whole.
    provider.readCurrentState.mockResolvedValue({
      Port: 9443,
      Protocol: 'HTTPS',
      DefaultActions: actions({ ...OIDC, ClientId: 'other' }),
    });
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalled();
    const desired = provider.update.mock.calls[0]![3] as Record<string, unknown>;
    expect(JSON.stringify(desired['DefaultActions'])).toContain('"ClientId":"cdkd"');
    expect(JSON.stringify(desired)).not.toContain('old-plaintext');
  });
});

describe('withoutRecordedOidcSecrets', () => {
  it('strips both types\' recorded secrets from observedProperties only, by identity otherwise', () => {
    const rule = {
      resourceType: 'AWS::ElasticLoadBalancingV2::ListenerRule',
      properties: { Actions: actions({ ...OIDC, ClientSecret: 'tmpl' }) },
      observedProperties: { Actions: actions({ ...OIDC, ClientSecret: 'old' }) },
    };
    const other = { resourceType: 'AWS::SQS::Queue', observedProperties: { QueueName: 'q' } };
    const input = { resources: { L: listenerRecord(), R: rule, Q: other } };
    const out = withoutRecordedOidcSecrets(input);
    expect(JSON.stringify(out.resources['L']!.observedProperties)).not.toContain('old-plaintext');
    expect(JSON.stringify(out.resources['R']!.observedProperties)).not.toContain('old');
    expect(out.resources['R']!.properties).toBe(rule.properties);
    expect(out.resources['Q']).toBe(other);
    expect(JSON.stringify(input.resources['L']!.observedProperties)).toContain('old-plaintext');
    const clean = { resources: { Q: other } };
    expect(withoutRecordedOidcSecrets(clean)).toBe(clean);
    // A malformed record is left for the caller's own repair or refusal.
    const malformed = [
      { resources: null },
      { resources: { N: null } },
      { resources: { L: { resourceType: 'AWS::ElasticLoadBalancingV2::Listener', observedProperties: null } } },
    ] as unknown as Array<Parameters<typeof withoutRecordedOidcSecrets>[0]>;
    for (const m of malformed) expect(withoutRecordedOidcSecrets(m)).toBe(m);
    // A non-string type is left alone rather than read as a key.
    const oddType = { resources: { X: { resourceType: { toString: null }, observedProperties: {} } } };
    expect(withoutRecordedOidcSecrets(oddType)).toBe(oddType);
  });

  it('strips the records orphans and superseded records keep', () => {
    const input = {
      resources: {},
      orphans: [{ logicalId: 'L', orphanedAt: 1, state: listenerRecord() }],
      supersededResources: [{ logicalId: 'L', supersededAt: 1, state: listenerRecord() }, 'junk'],
    };
    const out = withoutRecordedOidcSecrets(input);
    expect(JSON.stringify(out)).not.toContain('old-plaintext');
    expect(out.supersededResources[1]).toBe('junk');
    expect(out.resources).toBe(input.resources);
    expect(JSON.stringify(input)).toContain('old-plaintext');
  });
});
