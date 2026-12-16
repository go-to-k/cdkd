import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState } from '../../../src/types/state.js';

// go-to-k/cdkd#8430: an ELBv2 listener (SDK route, DescribeListeners) and a
// listener rule (Cloud Control route) compared against their TEMPLATE, with no
// read-back baseline. Every read below is what AWS returned in us-east-1 on
// 2026-12-16 for actions created without the members it fills.

const elbv2Send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>()),
  ElasticLoadBalancingV2Client: function ElasticLoadBalancingV2Client() {
    return { send: elbv2Send, config: { region: async () => 'us-east-1' } };
  },
}));

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { withDeclaredWriteOnlyValues } from '../../../src/cli/commands/drift/revert-write-only.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';
import { scalarTypeTreeFor } from '../../../src/provisioning/schema-scalar-coerce.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const LISTENER = 'AWS::ElasticLoadBalancingV2::Listener';
const RULE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
const ARN = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:listener/app/lb/0123456789abcdef/fedcba9876543210';
const LB = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:loadbalancer/app/lb/0123456789abcdef';
const TG = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:targetgroup/tg/7370e8ffd2ec9621';
const ENDPOINTS = {
  Issuer: 'https://idp.example.com',
  AuthorizationEndpoint: 'https://idp.example.com/authorize',
  TokenEndpoint: 'https://idp.example.com/token',
  UserInfoEndpoint: 'https://idp.example.com/userinfo',
  ClientId: 'probe',
};
const FILLED = {
  SessionCookieName: 'AWSELBAuthSessionCookie',
  Scope: 'openid',
  SessionTimeout: 604800,
  OnUnauthenticatedRequest: 'authenticate',
};

/** The template: only what CDK's L1 needs, `SessionTimeout` as CDK synthesizes it. */
const templateActions = (oidc: Record<string, unknown> = {}) => [
  {
    Type: 'authenticate-oidc',
    Order: 1,
    AuthenticateOidcConfig: { ...ENDPOINTS, ClientSecret: 'literal-oidc-secret', ...oidc },
  },
  { Type: 'fixed-response', Order: 2, FixedResponseConfig: { StatusCode: '200' } },
];
/** DescribeListeners: the filled members, the second action FIRST, no secret. */
const describedActions = (oidc: Record<string, unknown> = {}) => [
  { Type: 'fixed-response', Order: 2, FixedResponseConfig: { StatusCode: '200', ContentType: 'text/plain' } },
  { Type: 'authenticate-oidc', AuthenticateOidcConfig: { ...ENDPOINTS, ...FILLED, ...oidc }, Order: 1 },
];
const forwardRead = (forwardConfig: Record<string, unknown>) => [
  { Type: 'forward', TargetGroupArn: TG, ForwardConfig: forwardConfig },
];
const EXPANSION = {
  TargetGroups: [{ TargetGroupArn: TG, Weight: 1 }],
  TargetGroupStickinessConfig: { Enabled: false },
};

const live = vi.hoisted(() => ({ actions: [] as unknown[] }));
beforeEach(() => {
  live.actions = describedActions();
  elbv2Send.mockReset().mockImplementation(async (cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'DescribeListenersCommand':
        return {
          Listeners: [
            {
              ListenerArn: ARN,
              LoadBalancerArn: LB,
              Port: 443,
              Protocol: 'HTTPS',
              DefaultActions: structuredClone(live.actions),
            },
          ],
        };
      case 'DescribeListenerAttributesCommand':
        return { Attributes: [] };
      case 'DescribeTagsCommand':
        return { TagDescriptions: [{ ResourceArn: ARN, Tags: [] }] };
      default:
        return {};
    }
  });
});

/** Real ELBv2 read, real comparison, the template as the only baseline. */
async function listenerDrift(defaultActions: unknown[]): Promise<string[]> {
  const provider = new ELBv2Provider();
  const properties = { LoadBalancerArn: LB, Port: 443, Protocol: 'HTTPS', DefaultActions: defaultActions };
  const aws = (await provider.readCurrentState(ARN, 'L', LISTENER, properties)) as Record<string, unknown>;
  const changes = await computeDriftChanges({
    resource: { resourceType: LISTENER, physicalId: ARN, properties, attributes: {} } as unknown as ResourceState,
    logicalId: 'L',
    provider,
    comparisonBaseline: properties,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes.map((c) => c.path);
}

describe('SDK-routed listener against its template (go-to-k/cdkd#8430)', () => {
  it('is clean with every filled member omitted, a string SessionTimeout and the read reordered', async () => {
    live.actions = describedActions({ SessionTimeout: 3600 });
    await expect(listenerDrift(templateActions({ SessionTimeout: '3600' }))).resolves.toEqual([]);
  });

  it('is clean when the template declares the filled values themselves', async () => {
    await expect(listenerDrift(templateActions({ ...FILLED, SessionTimeout: '604800' }))).resolves.toEqual([]);
  });

  it('reports an undeclared member AWS holds at another value than its default', async () => {
    live.actions = describedActions({ Scope: 'openid email' });
    await expect(listenerDrift(templateActions())).resolves.toEqual(['DefaultActions']);
  });

  it('reports a declared member AWS holds at its default', async () => {
    await expect(listenerDrift(templateActions({ OnUnauthenticatedRequest: 'deny' }))).resolves.toEqual([
      'DefaultActions',
    ]);
  });

  it('reports a SessionTimeout whose text differs', async () => {
    live.actions = describedActions({ SessionTimeout: 7200 });
    await expect(listenerDrift(templateActions({ SessionTimeout: '3600' }))).resolves.toEqual([
      'DefaultActions',
    ]);
  });

  it('reports a changed action Order (the reorder is only the read order)', async () => {
    live.actions = describedActions().map((a) => ({ ...a, Order: (a as { Order: number }).Order === 1 ? 2 : 1 }));
    await expect(listenerDrift(templateActions())).resolves.toEqual(['DefaultActions']);
  });

  it('keeps a declared filled member in what --accept records, so a later revert still pairs it', async () => {
    // An undeclared member set out of band: the action still pairs with the template's.
    live.actions = describedActions({ SessionCookieName: 'oob-cookie' });
    const provider = new ELBv2Provider();
    const properties = {
      LoadBalancerArn: LB,
      Port: 443,
      Protocol: 'HTTPS',
      DefaultActions: templateActions({ Scope: 'openid' }),
    };
    const aws = (await provider.readCurrentState(ARN, 'L', LISTENER, properties)) as Record<string, unknown>;
    const [change] = await computeDriftChanges({
      resource: { resourceType: LISTENER, physicalId: ARN, properties, attributes: {} } as unknown as ResourceState,
      logicalId: 'L',
      provider,
      comparisonBaseline: properties,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(change?.path).toBe('DefaultActions');
    const oidc = (change!.awsValue as Array<{ AuthenticateOidcConfig?: Record<string, unknown> }>).find(
      (a) => a.AuthenticateOidcConfig
    );
    expect(oidc!.AuthenticateOidcConfig!['Scope']).toBe('openid');
    expect(oidc!.AuthenticateOidcConfig!['SessionCookieName']).toBe('oob-cookie');
    // What --accept records pairs with the template on a revert: Cloud Control
    // grafts the secret item by item, never the template list whole.
    const grafted = withDeclaredWriteOnlyValues(
      { DefaultActions: change!.awsValue },
      { DefaultActions: properties.DefaultActions },
      ['DefaultActions'],
      [['DefaultActions', '*', 'AuthenticateOidcConfig', 'ClientSecret']]
    );
    expect(grafted.wholesale).toEqual([]);
    const sent = (grafted.properties['DefaultActions'] as Array<{ AuthenticateOidcConfig?: Record<string, unknown> }>).find(
      (a) => a.AuthenticateOidcConfig
    );
    expect(sent!.AuthenticateOidcConfig!['ClientSecret']).toBe('literal-oidc-secret');
    expect(sent!.AuthenticateOidcConfig!['SessionCookieName']).toBe('oob-cookie');
  });

  it('is clean for a forward action read back with its one-target ForwardConfig', async () => {
    live.actions = forwardRead(EXPANSION);
    await expect(listenerDrift([{ Type: 'forward', TargetGroupArn: TG }])).resolves.toEqual([]);
  });

  for (const [label, config] of [
    ['a weight', { ...EXPANSION, TargetGroups: [{ TargetGroupArn: TG, Weight: 2 }] }],
    ['stickiness', { ...EXPANSION, TargetGroupStickinessConfig: { Enabled: true, DurationSeconds: 60 } }],
    ['a second group', { ...EXPANSION, TargetGroups: [...EXPANSION.TargetGroups, { TargetGroupArn: `${TG}0`, Weight: 1 }] }],
  ] as const) {
    it(`reports ${label} added to the forward action out of band`, async () => {
      live.actions = forwardRead(config);
      await expect(listenerDrift([{ Type: 'forward', TargetGroupArn: TG }])).resolves.toEqual([
        'DefaultActions',
      ]);
    });
  }
});

describe('Cloud Control-routed listener rule against its template (go-to-k/cdkd#8430)', () => {
  const RULE_ARN = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:listener-rule/app/lb/0123456789abcdef/fedcba9876543210/1';
  // Every route's comparison, no provider hook of its own.
  const ccProvider = {} as ResourceProvider;
  const drift = async (declared: unknown[], read: unknown[]) =>
    (
      await computeDriftChanges({
        resource: {
          resourceType: RULE,
          physicalId: RULE_ARN,
          properties: { Priority: 10, Actions: declared },
          attributes: {},
          provisionedBy: 'cc-api',
        } as unknown as ResourceState,
        logicalId: 'R',
        provider: ccProvider,
        comparisonBaseline: { Priority: 10, Actions: declared },
        aws: { Priority: 10, Actions: read },
        resolvePrincipalUniqueId: async () => undefined,
      })
    ).map((c) => c.path);
  // Cloud Control's read of the measured cognito + forward rule.
  const cognitoRead = (extra: Record<string, unknown> = {}) => [
    {
      Order: 1,
      AuthenticateCognitoConfig: {
        OnUnauthenticatedRequest: 'authenticate',
        UserPoolClientId: 'client',
        UserPoolDomain: 'domain',
        SessionTimeout: 604800,
        Scope: 'openid',
        SessionCookieName: 'AWSELBAuthSessionCookie',
        UserPoolArn: 'arn:aws:cognito-idp:us-east-1:000000000000:userpool/us-east-1_x',
        AuthenticationRequestExtraParams: {},
        ...extra,
      },
      Type: 'authenticate-cognito',
    },
    { Order: 2, TargetGroupArn: TG, Type: 'forward', ForwardConfig: EXPANSION },
  ];
  const cognitoDeclared = [
    {
      Type: 'authenticate-cognito',
      Order: 1,
      AuthenticateCognitoConfig: {
        UserPoolArn: 'arn:aws:cognito-idp:us-east-1:000000000000:userpool/us-east-1_x',
        UserPoolClientId: 'client',
        UserPoolDomain: 'domain',
      },
    },
    { Type: 'forward', Order: 2, TargetGroupArn: TG },
  ];

  it('is clean for cognito and forward actions with every filled member', async () => {
    await expect(drift(cognitoDeclared, cognitoRead())).resolves.toEqual([]);
  });

  it('reports a cognito member changed out of band', async () => {
    await expect(drift(cognitoDeclared, cognitoRead({ SessionTimeout: 60 }))).resolves.toEqual(['Actions']);
  });

  it('is clean for a redirect read back with its placeholders, and reports a changed one', async () => {
    const declared = [{ Type: 'redirect', RedirectConfig: { StatusCode: 'HTTP_302', Path: '/elsewhere' } }];
    const read = (host: string) => [
      {
        Type: 'redirect',
        RedirectConfig: {
          Path: '/elsewhere',
          Query: '#{query}',
          Port: '#{port}',
          Host: host,
          Protocol: '#{protocol}',
          StatusCode: 'HTTP_302',
        },
      },
    ];
    await expect(drift(declared, read('#{host}'))).resolves.toEqual([]);
    await expect(drift(declared, read('evil.example.com'))).resolves.toEqual(['Actions']);
  });

  it("is clean for a Cloud Control-read listener, whose read spells the default SessionTimeout as a string", async () => {
    // Measured: GetResource of an AWS::ElasticLoadBalancingV2::Listener returns `"604800"`.
    const declared = [{ Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ...ENDPOINTS } }];
    const read = [
      {
        Order: 1,
        Type: 'authenticate-oidc',
        AuthenticateOidcConfig: {
          ...ENDPOINTS,
          ...FILLED,
          SessionTimeout: '604800',
          UseExistingClientSecret: false,
          AuthenticationRequestExtraParams: {},
        },
      },
    ];
    const changes = await computeDriftChanges({
      resource: {
        resourceType: LISTENER,
        physicalId: ARN,
        properties: { DefaultActions: declared },
        attributes: {},
        provisionedBy: 'cc-api',
      } as unknown as ResourceState,
      logicalId: 'L',
      provider: ccProvider,
      comparisonBaseline: { DefaultActions: declared },
      aws: { DefaultActions: read },
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes).toEqual([]);
  });

  it('is clean for an OIDC action Cloud Control reads with its flag and empty extra params', async () => {
    const declared = [
      { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ...ENDPOINTS, SessionTimeout: 3600 } },
    ];
    const read = [
      {
        Order: 1,
        Type: 'authenticate-oidc',
        AuthenticateOidcConfig: {
          ...ENDPOINTS,
          ...FILLED,
          SessionTimeout: 3600,
          UseExistingClientSecret: false,
          AuthenticationRequestExtraParams: {},
        },
      },
    ];
    await expect(drift(declared, read)).resolves.toEqual([]);
  });
});

describe('the Cloud Control revert pairs a template action whose SessionTimeout is a string (go-to-k/cdkd#8430)', () => {
  it('grafts the write-only secret into the read action that differs only by the scalar type', async () => {
    const tree = await scalarTypeTreeFor('AWS::ElasticLoadBalancingV2::ListenerRule');
    const read = [
      {
        Order: 1,
        Type: 'authenticate-oidc',
        AuthenticateOidcConfig: { ...ENDPOINTS, ...FILLED, SessionTimeout: 3600 },
      },
    ];
    const declared = [
      {
        Type: 'authenticate-oidc',
        Order: 1,
        AuthenticateOidcConfig: { ...ENDPOINTS, SessionTimeout: '3600', ClientSecret: 'literal-oidc-secret' },
      },
    ];
    const paths = [['Actions', '*', 'AuthenticateOidcConfig', 'ClientSecret']];
    // Without the type's schema a type difference is no match (go-to-k/cdkd#8430).
    expect(
      withDeclaredWriteOnlyValues({ Actions: read }, { Actions: declared }, ['Actions'], paths).wholesale
    ).toEqual(['Actions']);
    const out = withDeclaredWriteOnlyValues({ Actions: read }, { Actions: declared }, ['Actions'], paths, tree);
    expect(out.wholesale).toEqual([]);
    const [action] = out.properties['Actions'] as Array<{ AuthenticateOidcConfig: Record<string, unknown> }>;
    expect(action!.AuthenticateOidcConfig['ClientSecret']).toBe('literal-oidc-secret');
    expect(action!.AuthenticateOidcConfig['Scope']).toBe('openid');
  });
});

describe('a sent string SessionTimeout against the read number, on the other sent-side comparisons (go-to-k/cdkd#8430)', () => {
  // The sent shape, write-only secret included.
  const sentActions = (timeout: string) => [
    {
      Type: 'authenticate-oidc',
      Order: 1,
      AuthenticateOidcConfig: {
        ...ENDPOINTS,
        SessionTimeout: timeout,
        ClientSecret: 'literal-oidc-secret',
        // Send-only: DescribeListeners never returns it (the provider's unknown path).
        UseExistingClientSecret: false,
      },
    },
  ];
  const readActions = [
    { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ...ENDPOINTS, ...FILLED, SessionTimeout: 3600 } },
  ];

  it('revert verification reads the payload as applied, and a differing text as not', async () => {
    const tree = await scalarTypeTreeFor(LISTENER);
    const verify = (timeout: string) =>
      sentDiffPaths(
        { DefaultActions: sentActions(timeout) },
        { DefaultActions: readActions },
        ['DefaultActions'],
        new ELBv2Provider(),
        LISTENER,
        { DefaultActions: sentActions(timeout) },
        tree
      );
    expect(verify('3600')).toEqual([]);
    expect(verify('7200')).toEqual(['DefaultActions']);
  });

  it("a Cloud Control rule's settle proof leaves the schema's write-only secret out", async () => {
    const RULE_TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
    const sentAction = (clientId: string) => [
      {
        Type: 'authenticate-oidc',
        Order: 1,
        AuthenticateOidcConfig: { ...ENDPOINTS, ClientId: clientId, ClientSecret: 'literal-oidc-secret' },
      },
    ];
    const settled = (clientId: string) =>
      unsettledAfterUpdate({
        // Cloud Control (no unknown paths of its own), its read stubbed.
        provider: Object.assign(Object.create(CloudControlProvider.prototype), {
          readCurrentState: async () => ({
            Actions: [
              {
                Order: 1,
                Type: 'authenticate-oidc',
                AuthenticateOidcConfig: { ...ENDPOINTS, ...FILLED, UseExistingClientSecret: false },
              },
            ],
          }),
        }) as ResourceProvider,
        logicalId: 'R',
        physicalId: ARN,
        resourceType: RULE_TYPE,
        recordedProperties: {},
        names: new Set(['Actions']),
        desired: { Actions: sentAction(clientId) },
      });
    await expect(settled('probe')).resolves.toEqual([]);
    await expect(settled('other')).resolves.toEqual(['Actions']);
  });

  it('an SDK read that returns a schema write-only member keeps its absence unsettled', async () => {
    // S3 reads `ExpiredObjectDeleteMarker` (schema write-only): AWS lacking it is not settled.
    const lifecycle = (rule: Record<string, unknown>) => ({ Rules: [{ Id: 'r', Status: 'Enabled', ...rule }] });
    const kept = await unsettledAfterUpdate({
      provider: { readCurrentState: async () => ({ LifecycleConfiguration: lifecycle({ AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } }) }) } as unknown as ResourceProvider,
      logicalId: 'B',
      physicalId: 'bucket',
      resourceType: 'AWS::S3::Bucket',
      recordedProperties: {},
      names: new Set(['LifecycleConfiguration']),
      desired: {
        LifecycleConfiguration: lifecycle({
          AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
          ExpiredObjectDeleteMarker: true,
        }),
      },
    });
    expect(kept).toEqual(['LifecycleConfiguration']);
  });

  it("a deploy's settle proof reads the update as settled, and a differing text as not", async () => {
    const settled = (timeout: string) =>
      unsettledAfterUpdate({
        // The real provider's unknown paths, its read stubbed.
        provider: Object.assign(new ELBv2Provider(), {
          readCurrentState: async () => ({ DefaultActions: readActions }),
        }) as unknown as ResourceProvider,
        logicalId: 'L',
        physicalId: ARN,
        resourceType: LISTENER,
        recordedProperties: {},
        names: new Set(['DefaultActions']),
        desired: { DefaultActions: sentActions(timeout) },
      });
    await expect(settled('3600')).resolves.toEqual([]);
    await expect(settled('7200')).resolves.toEqual(['DefaultActions']);
  });
});
