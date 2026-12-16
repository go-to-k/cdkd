import { describe, expect, it } from 'vite-plus/test';
import type { ResourceState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { withDeclaredWriteOnlyValues } from '../../../src/cli/commands/drift/revert-write-only.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { registryDriftUnorderedPaths } from '../../../src/provisioning/registry-unordered-paths.js';

// go-to-k/cdkd#8442: a Cloud Control-routed listener compared against its
// TEMPLATE (no read-back baseline). Each read below is the shape GetResource
// returned in us-east-1 on 2026-12-16: the actions and a weighted forward's
// target groups in AWS's own order, an action's JWT claims and their values
// in the order sent.

const LISTENER = 'AWS::ElasticLoadBalancingV2::Listener';
const ARN =
  'arn:aws:elasticloadbalancing:us-east-1:000000000000:listener/app/lb/0123456789abcdef/fedcba9876543210';
const TG_Z = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:targetgroup/tg-z/7370e8ffd2ec9621';
const TG_A = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:targetgroup/tg-a/1370e8ffd2ec9622';
const ENDPOINTS = {
  Issuer: 'https://idp.example.com',
  AuthorizationEndpoint: 'https://idp.example.com/authorize',
  TokenEndpoint: 'https://idp.example.com/token',
  UserInfoEndpoint: 'https://idp.example.com/userinfo',
  ClientId: 'probe',
};
/** What GetResource fills into an OIDC action the template left at its defaults. */
const CC_OIDC_FILLED = {
  SessionCookieName: 'AWSELBAuthSessionCookie',
  Scope: 'openid',
  SessionTimeout: '604800',
  OnUnauthenticatedRequest: 'authenticate',
  UseExistingClientSecret: false,
  AuthenticationRequestExtraParams: {},
};
const JWT = { JwksEndpoint: 'https://idp.example.com/jwks', Issuer: 'https://idp.example.com' };
const CLAIMS = [
  { Format: 'string-array', Name: 'zzgroups', Values: ['zeta', 'alpha', 'mu'] },
  { Format: 'single-string', Name: 'aaclient', Values: ['zz-client'] },
];

async function ccDrift(
  declared: unknown[],
  read: unknown[],
  provider: ResourceProvider = {} as ResourceProvider
): Promise<string[]> {
  const properties = { Port: 443, Protocol: 'HTTPS', DefaultActions: declared };
  const changes = await computeDriftChanges({
    resource: {
      resourceType: LISTENER,
      physicalId: ARN,
      properties,
      attributes: {},
      provisionedBy: 'cc-api',
    } as unknown as ResourceState,
    logicalId: 'L',
    provider,
    comparisonBaseline: properties,
    aws: { Port: 443, Protocol: 'HTTPS', DefaultActions: read },
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes.map((c) => c.path);
}

const oidcDeclared = { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ...ENDPOINTS } };
const oidcRead = { Order: 1, Type: 'authenticate-oidc', AuthenticateOidcConfig: { ...ENDPOINTS, ...CC_OIDC_FILLED } };
const fixedDeclared = { Type: 'fixed-response', Order: 2, FixedResponseConfig: { StatusCode: '200' } };
const fixedRead = {
  Order: 2,
  Type: 'fixed-response',
  FixedResponseConfig: { StatusCode: '200', ContentType: 'text/plain' },
};

const weighted = (groups: Array<[string, number]>, order = 2, stickiness?: unknown) => ({
  Type: 'forward',
  Order: order,
  ForwardConfig: {
    TargetGroups: groups.map(([TargetGroupArn, Weight]) => ({ TargetGroupArn, Weight })),
    ...(stickiness === undefined ? {} : { TargetGroupStickinessConfig: stickiness }),
  },
});
/** Both reads fill a weighted forward's stickiness the template left out. */
const FILLED_STICKINESS = { Enabled: false };
const jwt = (claims: unknown[], order = 1) => ({
  Type: 'jwt-validation',
  Order: order,
  JwtValidationConfig: { ...JWT, AdditionalClaims: claims },
});

describe('Cloud Control-routed listener actions against the template (go-to-k/cdkd#8442)', () => {
  it('is clean when the read returns the actions in another order', async () => {
    await expect(ccDrift([oidcDeclared, fixedDeclared], [fixedRead, oidcRead])).resolves.toEqual([]);
  });

  it('is clean through the real Cloud Control provider too', async () => {
    const provider = new CloudControlProvider();
    await expect(ccDrift([oidcDeclared, fixedDeclared], [fixedRead, oidcRead], provider)).resolves.toEqual([]);
  });

  it('reports a changed action Order (each action is compared whole)', async () => {
    const swapped = [
      { ...fixedRead, Order: 1 },
      { ...oidcRead, Order: 2 },
    ];
    await expect(ccDrift([oidcDeclared, fixedDeclared], swapped)).resolves.toEqual(['DefaultActions']);
  });

  it("is clean when a weighted forward's target groups are read in another order", async () => {
    const declared = [
      jwt(CLAIMS),
      weighted([
        [TG_Z, 10],
        [TG_A, 90],
      ]),
    ];
    const read = [
      jwt(CLAIMS),
      weighted(
        [
          [TG_A, 90],
          [TG_Z, 10],
        ],
        2,
        FILLED_STICKINESS
      ),
    ];
    await expect(ccDrift(declared, read)).resolves.toEqual([]);
  });

  it('reports stickiness turned on out of band', async () => {
    const groups: Array<[string, number]> = [
      [TG_Z, 10],
      [TG_A, 90],
    ];
    const read = [weighted(groups, 1, { Enabled: true, DurationSeconds: 3600 })];
    await expect(ccDrift([weighted(groups, 1)], read)).resolves.toEqual(['DefaultActions']);
  });

  it('reports a moved weight', async () => {
    const declared = [
      weighted(
        [
          [TG_Z, 10],
          [TG_A, 90],
        ],
        1
      ),
    ];
    const read = [
      weighted(
        [
          [TG_A, 10],
          [TG_Z, 90],
        ],
        1
      ),
    ];
    await expect(ccDrift(declared, read)).resolves.toEqual(['DefaultActions']);
  });

  it('reports reordered JWT claims or claim values: AWS returns both as sent', async () => {
    const declared = [jwt(CLAIMS, 1)];
    await expect(ccDrift(declared, [jwt([...CLAIMS].reverse(), 1)])).resolves.toEqual(['DefaultActions']);
    const values = [{ ...CLAIMS[0]!, Values: ['alpha', 'zeta', 'mu'] }, CLAIMS[1]!];
    await expect(ccDrift(declared, [jwt(values, 1)])).resolves.toEqual(['DefaultActions']);
  });
});

describe("a Cloud Control-routed rule's weighted forward (go-to-k/cdkd#8442)", () => {
  it('is clean with the stickiness both reads fill, and reports a moved weight', async () => {
    const RULE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
    const drift = async (declared: unknown[], read: unknown[]) =>
      (
        await computeDriftChanges({
          resource: {
            resourceType: RULE,
            physicalId: `${ARN}/rule`,
            properties: { Priority: 5, Actions: declared },
            attributes: {},
            provisionedBy: 'cc-api',
          } as unknown as ResourceState,
          logicalId: 'R',
          provider: {} as ResourceProvider,
          comparisonBaseline: { Priority: 5, Actions: declared },
          aws: { Priority: 5, Actions: read },
          resolvePrincipalUniqueId: async () => undefined,
        })
      ).map((c) => c.path);
    const declared = [
      weighted(
        [
          [TG_Z, 10],
          [TG_A, 90],
        ],
        1
      ),
    ];
    const read = (zWeight: number) => [
      weighted(
        [
          [TG_A, 100 - zWeight],
          [TG_Z, zWeight],
        ],
        1,
        FILLED_STICKINESS
      ),
    ];
    await expect(drift(declared, read(10))).resolves.toEqual([]);
    await expect(drift(declared, read(90))).resolves.toEqual(['Actions']);
  });
});

describe('one classification answers every route (go-to-k/cdkd#8442)', () => {
  it('declares the action list and the weighted target groups unordered, nothing else of the actions', () => {
    const paths = registryDriftUnorderedPaths(LISTENER);
    expect(paths).toContain('DefaultActions[]');
    expect(paths).toContain('DefaultActions.ForwardConfig.TargetGroups[]');
    expect(paths).not.toContain('DefaultActions.JwtValidationConfig.AdditionalClaims[]');
    expect(paths).not.toContain('DefaultActions.JwtValidationConfig.AdditionalClaims.Values[]');
    expect(paths).not.toContain('Certificates[]');
  });

  it('leaves the SDK provider no listener list of its own', () => {
    expect(new ELBv2Provider().getDriftUnorderedPaths(LISTENER)).toEqual([]);
  });
});

describe('a revert pairs an action whose nested target groups AWS reordered (go-to-k/cdkd#8442)', () => {
  const SECRET_PATH = [['DefaultActions', '*', 'AuthenticateOidcConfig', 'ClientSecret']];
  const declared = [
    { ...oidcDeclared, AuthenticateOidcConfig: { ...ENDPOINTS, ClientSecret: 'literal-oidc-secret' } },
    weighted([
      [TG_Z, 10],
      [TG_A, 90],
    ]),
  ];

  it('grafts the secret and keeps an accepted stickiness rather than sending the template whole', () => {
    const accepted = [
      oidcRead,
      weighted(
        [
          [TG_A, 90],
          [TG_Z, 10],
        ],
        2,
        { Enabled: true, DurationSeconds: 3600 }
      ),
    ];
    const out = withDeclaredWriteOnlyValues(
      { DefaultActions: accepted },
      { DefaultActions: declared },
      ['DefaultActions'],
      SECRET_PATH
    );
    expect(out.wholesale).toEqual([]);
    const [oidc, forward] = out.properties['DefaultActions'] as Array<Record<string, any>>;
    expect(oidc!['AuthenticateOidcConfig']['ClientSecret']).toBe('literal-oidc-secret');
    expect(forward!['ForwardConfig']['TargetGroupStickinessConfig']).toEqual({ Enabled: true, DurationSeconds: 3600 });
  });

  it('still sends the template whole when a target group differs', () => {
    const other = [
      oidcRead,
      weighted([
        [TG_A, 50],
        [TG_Z, 50],
      ]),
    ];
    const out = withDeclaredWriteOnlyValues(
      { DefaultActions: other },
      { DefaultActions: declared },
      ['DefaultActions'],
      SECRET_PATH
    );
    expect(out.wholesale).toEqual(['DefaultActions']);
  });

  it('sends the template whole when a read item fits two template items in another order', () => {
    // Each template item covers both read items: `{}` takes the element the
    // others leave. A greedy match would miss one fit and pair them crossed.
    const [x, y, z] = [{ K: 'x' }, { K: 'y' }, { K: 'z' }];
    const out = withDeclaredWriteOnlyValues(
      {
        L: [
          { N: [x, z, y] },
          { N: [y, z, x] },
        ],
      },
      {
        L: [
          { N: [{}, x, z], S: 's1' },
          { N: [{}, y, z], S: 's2' },
        ],
      },
      ['L'],
      [['L', '*', 'S']]
    );
    expect(out.wholesale).toEqual(['L']);
  });
});

