import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#8399: AWS Emulator returns an authenticate-oidc default
// action's write-only client secret from DescribeListeners and accepts a
// ModifyListener whose OIDC action carries none, leaving the secret empty.

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>(
    '@aws-sdk/client-elastic-load-balancing-v2'
  );
  return {
    ...actual,
    ElasticLoadBalancingV2Client: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...logger, child: () => logger }) };
});

import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors/marks.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import {
  oidcWithoutSecret,
  withoutOidcClientSecret,
  withoutOidcSecretMembers,
} from '../../../src/provisioning/providers/elbv2/oidc-secret.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { UpdateContext } from '../../../src/types/resource.js';

const LISTENER = 'AWS::ElasticLoadBalancingV2::Listener';
const LB_ARN =
  'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/my-alb/0123456789abcdef';
const LISTENER_ARN =
  'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/my-alb/0123456789abcdef/fedcba9876543210';
const OIDC = {
  Issuer: 'https://idp.example.com',
  AuthorizationEndpoint: 'https://idp.example.com/a',
  TokenEndpoint: 'https://idp.example.com/t',
  UserInfoEndpoint: 'https://idp.example.com/u',
  ClientId: 'c',
};
const actions = (extra: Record<string, unknown>) => [
  { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ...OIDC, ...extra } },
  { Type: 'fixed-response', Order: 2, FixedResponseConfig: { StatusCode: '200' } },
];
const listener = (extra: Record<string, unknown>, port = 443): Record<string, unknown> => ({
  LoadBalancerArn: LB_ARN,
  Port: port,
  Protocol: 'HTTPS',
  Certificates: [{ CertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc' }],
  DefaultActions: actions(extra),
});
const REFUSAL =
  /an authenticate-oidc action would be sent without its client secret, and cdkd cannot prove AWS Emulator still holds it.*nothing was changed\. .* or run cdkd drift\b.*--accept.* to keep the listener as it is\.$/;

const commands = () => mockSend.mock.calls.map(([cmd]) => (cmd as object).constructor.name);
const failure = (run: Promise<unknown>): Promise<Error> =>
  run.then(
    () => new Error('resolved'),
    (e: unknown) => e as Error
  );
const emulator = (on: boolean) =>
  setAwsEndpointOverrideSource(on ? () => ({ endpoint: 'https://127.0.0.1:9297' }) : undefined);

let provider: ELBv2Provider;
beforeEach(() => {
  mockSend.mockReset();
  mockSend.mockResolvedValue({});
  provider = new ELBv2Provider();
});
afterEach(() => emulator(false));

describe('the shared OIDC secret helpers', () => {
  it.each([
    [{}, true],
    [{ ClientSecret: '' }, true],
    [{ ClientSecret: '  ' }, true],
    [{ ClientSecret: 7 }, true],
    [{ UseExistingClientSecret: true }, true],
    [{ ClientSecret: 's' }, false],
  ])('reads %j as a secret-less OIDC action: %s', (extra, expected) => {
    expect(oidcWithoutSecret(actions(extra)[0])).toBe(expected);
  });

  it('reads any other action as having nothing to send', () => {
    expect(oidcWithoutSecret(actions({})[1])).toBe(false);
    expect(oidcWithoutSecret('x')).toBe(false);
    expect(oidcWithoutSecret({ Type: 'forward' })).toBe(false);
  });

  it('reads an authenticate-oidc action with no readable config as secret-less', () => {
    expect(oidcWithoutSecret({ Type: 'authenticate-oidc' })).toBe(true);
    expect(oidcWithoutSecret({ Type: 'authenticate-oidc', AuthenticateOidcConfig: null })).toBe(true);
    expect(oidcWithoutSecret({ Type: 'authenticate-oidc', AuthenticateOidcConfig: 'x' })).toBe(true);
  });

  it('strips the secret for a read-back, and both members for a comparison', () => {
    const [oidc, other] = actions({ ClientSecret: 's', UseExistingClientSecret: false });
    expect(withoutOidcClientSecret(oidc)).toEqual(actions({ UseExistingClientSecret: false })[0]);
    expect(withoutOidcSecretMembers(oidc)).toEqual(actions({})[0]);
    expect(withoutOidcClientSecret(other)).toBe(other);
    expect(withoutOidcSecretMembers(other)).toBe(other);
  });
});

describe('the listener read-back (go-to-k/cdkd#8399)', () => {
  it('leaves out the OIDC client secret AWS Emulator returns in a default action', async () => {
    mockSend
      .mockResolvedValueOnce({
        Listeners: [
          {
            ListenerArn: LISTENER_ARN,
            LoadBalancerArn: LB_ARN,
            Port: 443,
            Protocol: 'HTTPS',
            DefaultActions: actions({ ClientSecret: 's3cr3t' }),
          },
        ],
      })
      .mockResolvedValueOnce({ Attributes: [] })
      .mockResolvedValueOnce({ TagDescriptions: [{ ResourceArn: LISTENER_ARN, Tags: [] }] });
    const result = (await provider.readCurrentState(LISTENER_ARN, 'L', LISTENER)) as Record<
      string,
      unknown
    >;
    expect(result['DefaultActions']).toEqual(actions({}));
    expect(JSON.stringify(result)).not.toContain('s3cr3t');
  });
});

describe('the listener drift comparison (go-to-k/cdkd#8399)', () => {
  const drift = (baseline: Record<string, unknown>, aws: Record<string, unknown>) =>
    computeDriftChanges({
      resource: {
        resourceType: LISTENER,
        physicalId: LISTENER_ARN,
        properties: baseline,
        attributes: {},
      } as unknown as ResourceState,
      logicalId: 'L',
      provider,
      comparisonBaseline: baseline,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });
  const live = { ...listener({}), Tags: [] };

  it.each([
    ['a template secret', { ClientSecret: 'tmpl' }],
    ['a secret captured on the emulator before the strip', { ClientSecret: 'old-plaintext' }],
    ['UseExistingClientSecret', { UseExistingClientSecret: true }],
  ])('reads a baseline holding %s as clean against the stripped read-back on AWS Emulator', async (_label, extra) => {
    emulator(true);
    await expect(drift({ ...listener(extra), Tags: [] }, live)).resolves.toEqual([]);
  });

  it('leaves a template secret out on AWS too, which the read never returns (go-to-k/cdkd#8428)', async () => {
    await expect(drift({ ...listener({ ClientSecret: 'tmpl' }), Tags: [] }, live)).resolves.toEqual([]);
  });

  it('leaves a declared UseExistingClientSecret out on AWS too, which the read never returns', async () => {
    for (const flag of [true, false]) {
      await expect(
        drift({ ...listener({ UseExistingClientSecret: flag }), Tags: [] }, live)
      ).resolves.toEqual([]);
    }
  });

  it('still reports a changed default action on AWS', async () => {
    const changes = await drift(
      { ...listener({ ClientSecret: 'tmpl', UseExistingClientSecret: false }), Tags: [] },
      { ...live, DefaultActions: actions({ ClientId: 'other' }) }
    );
    expect(changes.map((c) => c.path)).toEqual(['DefaultActions']);
  });

  it('still reports a changed default action', async () => {
    emulator(true);
    const changes = await drift(
      { ...listener({ ClientSecret: 'tmpl' }), Tags: [] },
      { ...live, DefaultActions: actions({ ClientId: 'other' }) }
    );
    expect(changes.map((c) => c.path)).toEqual(['DefaultActions']);
  });

  it('returns a bag of another type, or without a list, as it is', () => {
    emulator(true);
    const bag = { DefaultActions: actions({ ClientSecret: 's' }) };
    expect(provider.canonicalizeDriftProperties('AWS::ElasticLoadBalancingV2::TargetGroup', bag)).toBe(bag);
    const plain = { Port: 443 };
    expect(provider.canonicalizeDriftProperties(LISTENER, plain)).toBe(plain);
  });
});

describe('a state-borne listener write on AWS Emulator (go-to-k/cdkd#8399)', () => {
  const update = (desired: Record<string, unknown>, context: UpdateContext | undefined) =>
    provider.update('L', LISTENER_ARN, LISTENER, desired, listener({}, 443), context);

  it.each([
    ['drift --revert (a port-only one too)', { desiredFromAwsReadback: true }],
    ['a rollback replay', { replayingState: true }],
  ] as const)('refuses %s that sends a secret-less OIDC action, before any write', async (_label, context) => {
    emulator(true);
    const error = await failure(update(listener({}, 8443), context));
    expect(error.message).toMatch(REFUSAL);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('sends a state-borne action that carries its secret', async () => {
    emulator(true);
    await update(listener({ ClientSecret: 's' }, 8443), { replayingState: true });
    expect(commands()).toContain('ModifyListenerCommand');
  });

  it('sends the template path as declared, secret-less or not', async () => {
    emulator(true);
    await update(listener({}, 8443), undefined);
    expect(commands()).toContain('ModifyListenerCommand');
  });

  it('adds no refusal on AWS, where the single ModifyListener refuses itself', async () => {
    await update(listener({}, 8443), { desiredFromAwsReadback: true });
    expect(commands()).toContain('ModifyListenerCommand');
  });

  it('refuses a replayed create in its pre-flight, before a delete-first delete, on the emulator only', () => {
    emulator(true);
    expect(() => provider.refuseCreate('L', LISTENER, listener({}), { replayingState: true })).toThrow(REFUSAL);
    expect(() => provider.refuseCreate('L', LISTENER, listener({}))).not.toThrow();
    expect(() =>
      provider.refuseCreate('L', LISTENER, listener({ ClientSecret: 's' }), { replayingState: true })
    ).not.toThrow();
    emulator(false);
    expect(() => provider.refuseCreate('L', LISTENER, listener({}), { replayingState: true })).not.toThrow();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('refuses a replayed create itself before any call', async () => {
    emulator(true);
    await expect(
      provider.create('L', LISTENER, listener({}), { replayingState: true })
    ).rejects.toThrow(REFUSAL);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
