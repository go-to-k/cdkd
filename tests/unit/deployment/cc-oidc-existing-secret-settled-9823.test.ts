/**
 * go-to-k/cdkd#9823: Cloud Control reads `UseExistingClientSecret` as `false` whatever the update
 * sent, so the deploy's settled check must not take that for an update AWS did not apply.
 */
import { describe, expect, it } from 'vite-plus/test';
import { unappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const { realAws } = loadProviderRegistries();

const TYPES: Array<[string, string]> = [
  ['AWS::ElasticLoadBalancingV2::ListenerRule', 'Actions'],
  ['AWS::ElasticLoadBalancingV2::Listener', 'DefaultActions'],
];

describe.each(TYPES)('%s on the Cloud Control route', (resourceType, list) => {
  const bag = (oidc: Record<string, unknown>): Record<string, unknown> => ({
    [list]: [
      {
        Type: 'authenticate-oidc',
        Order: 1,
        AuthenticateOidcConfig: { Issuer: 'https://idp.example.com', ClientId: 'c', ...oidc },
      },
    ],
  });
  const read = (scope: string) => bag({ Scope: scope, UseExistingClientSecret: false });
  const record = (properties: Record<string, unknown>, observed?: Record<string, unknown>) =>
    ({
      physicalId: 'arn:x',
      resourceType,
      provisionedBy: 'cc-api',
      properties,
      attributes: {},
      dependencies: [],
      ...(observed && { observedProperties: observed }),
    }) as ResourceState;
  const unapplied = (after: Record<string, unknown>, readback: Record<string, unknown>) =>
    unappliedSentKeys({
      provider: realAws.getProviderFor({ resourceType, provisionedBy: 'cc-api' }).provider,
      prior: record(
        bag({ Scope: 'openid', ClientSecret: 's', UseExistingClientSecret: false }),
        read('openid')
      ),
      record: record(after),
      readback,
    });

  it('a change to the flag alone is settled', async () => {
    const after = bag({ Scope: 'openid', UseExistingClientSecret: true });
    expect(await unapplied(after, read('openid'))).toEqual([]);
  });

  it('another member the read does not show changed is not', async () => {
    const after = bag({ Scope: 'openid email', UseExistingClientSecret: true });
    expect(await unapplied(after, read('openid'))).toEqual([list]);
    expect(await unapplied(after, read('openid email'))).toEqual([]);
  });
});
