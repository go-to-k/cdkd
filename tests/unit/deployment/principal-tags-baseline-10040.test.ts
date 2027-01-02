/**
 * go-to-k/cdkd#10040: `PrincipalTags` of a Cognito principal tag mapping is not the tags of the
 * resource. What Cognito holds after a write of the mapping is the drift baseline.
 */
import { expect, it } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { installExpectedBaseline } from '../../../src/deployment/deploy-engine/observed-capture-expected.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

type Tags = Record<string, string>;

const registry = loadProviderRegistries().realAws;
const TYPE = 'AWS::Cognito::IdentityPoolPrincipalTag';
const IDS = { IdentityPoolId: 'us-east-1:pool', IdentityProviderName: 'cognito-idp/pool' };
const DEFAULTS = { client: 'aud', username: 'sub' };

const mapping = (UseDefaults: boolean, tags?: Tags) => ({
  ...IDS,
  UseDefaults,
  ...(tags && { PrincipalTags: tags }),
});

async function driftAfterDeploy(from: object, to: object, held: object, later = held) {
  const base = {
    physicalId: 'us-east-1:pool|cognito-idp/pool',
    resourceType: TYPE,
    provisionedBy: 'cc-api' as const,
    attributes: {},
    dependencies: [],
  };
  const prior = { ...base, properties: from, observedProperties: from } as ResourceState;
  const record = { ...base, properties: to } as ResourceState;
  await installExpectedBaseline(
    { logger: { debug: () => undefined }, providerRegistry: registry },
    'Mapping',
    record,
    held as Record<string, unknown>,
    { Mapping: record },
    prior
  );
  const { provider } = registry.getProviderFor({ resourceType: TYPE, provisionedBy: 'cc-api' });
  const changes = await computeDriftChanges({
    logicalId: 'Mapping',
    resource: record,
    provider,
    logger: undefined,
    comparisonBaseline: record.observedProperties ?? {},
    aws: later as Record<string, unknown>,
  } as never);
  return changes.map(({ path }) => path);
}

it.each([
  ['custom to default', mapping(false, { dept: 'custom:dept', n: 'sub' }), mapping(true), mapping(true, DEFAULTS)],
  ['default to custom', mapping(true), mapping(false, { n: 'sub' }), mapping(false, { n: 'sub' })],
  ['custom to custom', mapping(false, { n: 'sub' }), mapping(false, { n: 'aud' }), mapping(false, { n: 'aud' })],
])('%s: no drift after the deploy, a later change outside cdkd is drift', async (_what, from, to, held) => {
  expect(await driftAfterDeploy(from, to, held)).toEqual([]);
  const edited = { ...held, PrincipalTags: { ...(held as { PrincipalTags: Tags }).PrincipalTags, hand: 'email' } };
  expect(await driftAfterDeploy(from, to, held, edited)).toEqual(['PrincipalTags.hand']);
});
