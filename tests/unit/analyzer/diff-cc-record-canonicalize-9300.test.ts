import { describe, it, expect, vi } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { makeCanonicalizePropertiesFn } from '../../../src/provisioning/canonicalize-properties.js';
import {
  ProviderRegistry,
  STICKY_CC_MIGRATION_EXEMPT,
  wouldReturnToSdkProvider,
} from '../../../src/provisioning/provider-registry.js';
import { loadProviderClasses, registerAllProviders } from '../../../src/provisioning/register-providers.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const providerClasses = await loadProviderClasses();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

const stateOf = (
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api',
  properties: Record<string, unknown>
): StackState =>
  ({
    version: 3,
    region: 'us-east-1',
    stackName: 'stack',
    resources: {
      Res: { physicalId: 'res-1', resourceType, provisionedBy, properties, attributes: {} },
    },
    outputs: {},
    lastModified: 0,
  }) as unknown as StackState;

const templateOf = (resourceType: string, properties: Record<string, unknown>) =>
  ({ Resources: { Res: { Type: resourceType, Properties: properties } } }) as CloudFormationTemplate;

/**
 * #9300: Cloud Control sends and records a resource's bag unfolded, so a provider's
 * `canonicalizeDesiredProperties` fold must not touch one side of a record that stays there.
 */
describe('a cc-api record compares in the form its route sends (#9300)', () => {
  const registry = new ProviderRegistry();
  registerAllProviders(registry, providerClasses);
  // A nested stack's row diffs its child template, not its properties.
  const types = [...registry.providers.keys()].filter(
    (t) => !t.startsWith('Custom::') && t !== 'AWS::CloudFormation::Stack'
  );
  // A fold every type would apply: what any provider's canonicalizer could do to a bag.
  const foldEverything = makeCanonicalizePropertiesFn({
    hasProvider: () => true,
    getProvider: () =>
      ({
        canonicalizeDesiredProperties: (_t: string, bag: Record<string, unknown>) => ({
          ...bag,
          Folded: true,
        }),
      }) as never,
  });
  const declared = { Description: 'kept as declared' };

  const returningTypes = new Set<string>();
  const pinnedTypes = new Set<string>();

  it('covers every registered SDK type, exempt ones included', () => {
    expect(types.length).toBeGreaterThan(150);
    expect(types.filter((t) => STICKY_CC_MIGRATION_EXEMPT.has(t)).length).toBeGreaterThan(5);
  });

  it.each(types)('%s', async (resourceType) => {
    const calc = new DiffCalculator();
    const template = templateOf(resourceType, declared);

    const cc = await calc.calculateDiff(
      stateOf(resourceType, 'cc-api', declared),
      template,
      undefined,
      foldEverything
    );
    // A record returning to its SDK provider is sent folded; one staying on Cloud Control is not.
    const returning = wouldReturnToSdkProvider({
      resourceType,
      desiredProperties: declared,
      previousProperties: declared,
    });
    if (returning) returningTypes.add(resourceType);
    const expected = returning ? 'UPDATE' : 'NO_CHANGE';
    expect(cc.get('Res')?.changeType).toBe(expected);

    // `--pin-cc-api` holds a record on Cloud Control where the router honours it.
    const pinnedReturning = wouldReturnToSdkProvider({
      resourceType,
      desiredProperties: declared,
      previousProperties: declared,
      forceCcApi: true,
    });
    if (returning && !pinnedReturning) pinnedTypes.add(resourceType);
    const pinned = await calc.calculateDiff(
      stateOf(resourceType, 'cc-api', declared),
      template,
      undefined,
      foldEverything,
      ...new Array<undefined>(13),
      new Set(['Res'])
    );
    expect(pinned.get('Res')?.changeType).toBe(pinnedReturning ? 'UPDATE' : 'NO_CHANGE');

    const sdk = await calc.calculateDiff(
      stateOf(resourceType, 'sdk', declared),
      template,
      undefined,
      foldEverything
    );
    expect(sdk.get('Res')?.changeType).toBe('NO_CHANGE');
  });

  it('reached both arms: some records return to their SDK provider, most stay', () => {
    expect(returningTypes.size).toBeGreaterThan(0);
    expect(pinnedTypes.size).toBeGreaterThan(0);
    expect(types.length - returningTypes.size).toBeGreaterThan(100);
  });

  it('an S3 bucket on Cloud Control with a filterless lifecycle rule diffs clean through the real provider', async () => {
    const properties = {
      BucketName: 'b',
      AccessControl: 'LogDeliveryWrite',
      LifecycleConfiguration: {
        Rules: [
          {
            ExpirationInDays: 30,
            Id: 'expire',
            NoncurrentVersionExpiration: { NoncurrentDays: 7 },
            Status: 'Enabled',
          },
        ],
      },
    };
    const real = makeCanonicalizePropertiesFn(registry);
    expect(real('AWS::S3::Bucket', properties)).not.toEqual(properties);

    const changes = await new DiffCalculator().calculateDiff(
      stateOf('AWS::S3::Bucket', 'cc-api', properties),
      templateOf('AWS::S3::Bucket', properties),
      undefined,
      real
    );
    expect(changes.get('Res')?.changeType).toBe('NO_CHANGE');
  });
});
