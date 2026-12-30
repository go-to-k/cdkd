import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#9822: a listener update whose OIDC action names neither secret member keeps the
// secret AWS holds, as CloudFormation's does; AWS refuses such an update sent as declared.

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

import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';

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

const sentOidc = (): Record<string, unknown> => {
  const modify = mockSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Record<string, unknown> })
    .find((cmd) => /^(Modify|Create)Listener/.test(cmd.constructor.name))!;
  const [first] = modify.input['DefaultActions'] as Array<Record<string, unknown>>;
  return first!['AuthenticateOidcConfig'] as Record<string, unknown>;
};

beforeEach(() => {
  mockSend.mockReset();
  mockSend.mockResolvedValue({ Listeners: [{ ListenerArn: LISTENER_ARN }] });
});

/** Every way a template can spell the two members, and what an update sends for the flag. */
const FORMS: Array<[Record<string, unknown>, boolean | undefined]> = [
  [{}, true],
  [{ ClientSecret: 's' }, undefined],
  [{ UseExistingClientSecret: true }, true],
  [{ UseExistingClientSecret: false }, false],
  [{ ClientSecret: 's', UseExistingClientSecret: false }, false],
];

describe('an update of a listener with an OIDC action', () => {
  const routes: Array<[string, Record<string, unknown>]> = [
    ['a deploy', {}],
    ['a rollback', { replayingState: true }],
    ['a drift --revert', { desiredFromAwsReadback: true }],
  ];
  for (const [route, context] of routes) {
    for (const [form, flag] of FORMS) {
      it(`${route} to ${JSON.stringify(form)} sends the flag as ${flag}`, async () => {
        for (const [previous] of FORMS) {
          mockSend.mockClear();
          const desired = listener({ ...form, Scope: 'openid email' });
          await new ELBv2Provider().update('L', LISTENER_ARN, LISTENER, desired, listener(previous), context);
          // A rollback of an update that set a secret cannot give back the one before it.
          const lost = route !== 'a deploy' && 'ClientSecret' in previous;
          const kept = Object.keys(form).length > 0 || !lost;
          expect(sentOidc()['UseExistingClientSecret']).toBe(kept ? flag : undefined);
          expect(sentOidc()['ClientSecret']).toBe(form['ClientSecret']);
          expect(sentOidc()['Scope']).toBe('openid email');
        }
      });
    }
  }

  it.each([{ ClientId: 'other' }, { Issuer: 'https://other.example.com' }])(
    'keeps the stored secret across a client change (%j), unless a revert reads the change from AWS',
    async (other) => {
      for (const [route, context] of routes) {
        mockSend.mockClear();
        await new ELBv2Provider().update('L', LISTENER_ARN, LISTENER, listener({}), listener(other), context);
        expect(sentOidc()['UseExistingClientSecret'], route).toBe(route === 'a drift --revert' ? undefined : true);
      }
    }
  );

  it('leaves the desired properties as declared', async () => {
    const desired = listener({});
    await new ELBv2Provider().update('L', LISTENER_ARN, LISTENER, desired, listener({ ClientSecret: 's' }));
    expect(desired).toEqual(listener({}));
  });
});

it('a create sends the action as declared: AWS holds no secret yet', async () => {
  await new ELBv2Provider().create('L', LISTENER, listener({}));
  expect(sentOidc()).not.toHaveProperty('UseExistingClientSecret');
});

describe('a rollback of a client change, through the replay', () => {
  const record = (properties: Record<string, unknown>): ResourceState =>
    ({
      physicalId: LISTENER_ARN,
      resourceType: LISTENER,
      provisionedBy: 'sdk',
      properties,
      attributes: {},
      dependencies: [],
    }) as ResourceState;
  const provider = new ELBv2Provider();
  const logger = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {}, child: () => logger };
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getProvider: () => provider,
    },
  } as unknown as RollbackExecutorContext;
  const op = (changed: Record<string, unknown>) => ({
    logicalId: 'L',
    changeType: 'UPDATE',
    resourceType: LISTENER,
    provisionedBy: 'sdk',
    physicalId: LISTENER_ARN,
    previousState: record(listener({})),
    properties: changed,
    attemptedProperties: changed,
  });

  it.each([
    [{ ClientId: 'other' }, true],
    [{ ClientId: 'other', ClientSecret: 's2' }, undefined],
  ])('undoing %j sends the flag as %s', async (change, flag) => {
    const changed = listener(change);
    const completed = [{ ...op(changed), oldResourceRetained: false }] as CompletedOperation[];
    await replayRollback(completed, { L: record(changed) }, 'S', ctx);
    expect(sentOidc()['ClientId']).toBe('c');
    expect(sentOidc()['UseExistingClientSecret']).toBe(flag);

    mockSend.mockClear();
    const failed = [op(changed)] as FailedOperation[];
    await replayFailedOperations(failed, { L: record(listener({})) }, 'S', ctx);
    expect(sentOidc()['ClientId']).toBe('c');
    expect(sentOidc()['UseExistingClientSecret']).toBe(flag);
  });
});
