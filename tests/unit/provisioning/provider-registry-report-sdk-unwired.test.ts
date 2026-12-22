import { describe, it, expect, beforeEach, vi } from 'vite-plus/test';
import { CFN_ENFORCED_TOP_LEVEL_TYPES } from '../../../src/provisioning/top-level-required.js';
import { existsSync } from 'node:fs';
import {
  ProviderRegistry,
  STICKY_CC_MIGRATION_EXEMPT,
} from '../../../src/provisioning/provider-registry.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.js';

function pickSdkUnwiredFixture(): { resourceType: string; property: string } {
  for (const [resourceType, cov] of PROPERTY_COVERAGE_BY_TYPE) {
    // A bare stub bag would trip the top-level `required` pre-flight.
    if (CFN_ENFORCED_TOP_LEVEL_TYPES.has(resourceType)) continue;
    // Sticky-exempt types do not keep a cc-api record, which the sticky cases depend on.
    if (STICKY_CC_MIGRATION_EXEMPT.has(resourceType)) continue;
    const first = cov.sdkUnwired.entries().next();
    if (!first.done) {
      const [property] = first.value;
      return { resourceType, property };
    }
  }
  throw new Error(
    'PROPERTY_COVERAGE_BY_TYPE has no SDK-unwired entries — every Tier 1 ' +
      'type is fully handled. Update this test to use a synthetic fixture.'
  );
}

function pickSdkUnwiredPair(): { resourceType: string; propA: string; propB: string } {
  for (const [resourceType, cov] of PROPERTY_COVERAGE_BY_TYPE) {
    if (CFN_ENFORCED_TOP_LEVEL_TYPES.has(resourceType)) continue;
    if (cov.sdkUnwired.size >= 2) {
      const sorted = Array.from(cov.sdkUnwired.keys()).sort((x, y) => x.localeCompare(y));
      return { resourceType, propA: sorted[0]!, propB: sorted[1]! };
    }
  }
  throw new Error(
    'PROPERTY_COVERAGE_BY_TYPE has no type with ≥2 SDK-unwired entries — the ' +
      'mixed allow-set case needs one. Update it to use a synthetic fixture.'
  );
}

function makeRegistry() {
  const registry = new ProviderRegistry();
  const info = vi.fn();
  const warn = vi.fn();
  const debug = vi.fn();
  const error = vi.fn();
  (registry as unknown as { logger: { info: typeof info; warn: typeof warn; debug: typeof debug; error: typeof error } }).logger = {
    info,
    warn,
    debug,
    error,
  };
  return { registry, info, warn };
}

function pickCreateOnlyDropFixture(): { resourceType: string; property: string } {
  for (const [resourceType, cov] of PROPERTY_COVERAGE_BY_TYPE) {
    if (CFN_ENFORCED_TOP_LEVEL_TYPES.has(resourceType)) continue;
    const first = [...cov.createOnlyDrops].sort((a, b) => a.localeCompare(b))[0];
    if (first !== undefined) return { resourceType, property: first };
  }
  throw new Error('no type has a create-only SDK-unwired property — use a synthetic fixture');
}

function pickPlainSdkUnwiredFixtureForWarn(): { resourceType: string; property: string } {
  for (const [resourceType, cov] of PROPERTY_COVERAGE_BY_TYPE) {
    if (CFN_ENFORCED_TOP_LEVEL_TYPES.has(resourceType)) continue;
    for (const property of cov.sdkUnwired.keys()) {
      if (!cov.createOnlyDrops.has(property)) return { resourceType, property };
    }
  }
  throw new Error('every SDK-unwired property is create-only — use a synthetic fixture');
}

describe('ProviderRegistry.validateResourceProperties (post-#614, now a report path)', () => {
  let fx: { resourceType: string; property: string };

  beforeEach(() => {
    fx = pickSdkUnwiredFixture();
  });

  it('never throws — even for a resource with SDK-unwired properties', () => {
    const { registry } = makeRegistry();
    expect(() =>
      registry.validateResourceProperties([
        {
          logicalId: 'MyResource',
          resourceType: fx.resourceType,
          properties: { [fx.property]: 'x' },
        },
      ])
    ).not.toThrow();
  });

  it('emits an info log with the auto-route routing decision + override hint', () => {
    const { registry, info } = makeRegistry();
    registry.validateResourceProperties([
      {
        logicalId: 'MyLambda',
        resourceType: fx.resourceType,
        properties: { [fx.property]: 'x' },
      },
    ]);
    expect(info).toHaveBeenCalledTimes(1);
    const msg = info.mock.calls[0]![0] as string;
    expect(msg).toContain('MyLambda');
    expect(msg).toContain(fx.resourceType);
    expect(msg).toContain('routing via Cloud Control API');
    expect(msg).toContain(fx.property);
    expect(msg).toContain('--prefer-sdk-route');
    expect(msg).toContain(`${fx.resourceType}:${fx.property}`);
  });

  it('emits a warn log when the user has explicitly accepted leaving the property unwritten', () => {
    const { registry, info, warn } = makeRegistry();
    registry.allowUnsupportedProperties([`${fx.resourceType}:${fx.property}`]);
    registry.validateResourceProperties([
      {
        logicalId: 'MyResource',
        resourceType: fx.resourceType,
        properties: { [fx.property]: 'x' },
      },
    ]);
    expect(info).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = warn.mock.calls[0]![0] as string;
    expect(msg).toContain('MyResource');
    expect(msg).toContain(fx.resourceType);
    expect(msg).toContain(fx.property);
    expect(msg).toContain('left unwritten');
    expect(msg).toContain('--prefer-sdk-route');
  });

  it('does NOT warn that an overridden drop will be DROPPED when a sibling auto-routes', () => {
    const pair = pickSdkUnwiredPair();
    const { registry, info, warn } = makeRegistry();
    registry.allowUnsupportedProperties([`${pair.resourceType}:${pair.propA}`]);
    registry.validateResourceProperties([
      {
        logicalId: 'MixedResource',
        resourceType: pair.resourceType,
        properties: { [pair.propA]: 'x', [pair.propB]: 'y' },
      },
    ]);
    const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned, "the FALSE 'will be dropped' warn is back").not.toMatch(
      /silently dropped|will not be written|missing the field/
    );
    expect(warned, 'the inert-preference warning is gone').toContain('had no effect');
    expect(warn, 'a second warning appeared on this path').toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledTimes(1);
    const msg = info.mock.calls[0]![0] as string;
    expect(msg).toContain('routing via Cloud Control API');
    expect(msg).toContain(pair.propB);
    expect(msg).not.toContain(pair.propA);
  });

  it('does NOT warn about an overridden drop on a resource already recorded cc-api', () => {
    const fx = pickSdkUnwiredFixture();
    const { registry, info, warn } = makeRegistry();
    registry.allowUnsupportedProperties([`${fx.resourceType}:${fx.property}`]);
    registry.validateResourceProperties([
      {
        logicalId: 'StickyResource',
        resourceType: fx.resourceType,
        properties: { [fx.property]: 'x' },
        provisionedBy: 'cc-api',
      },
    ]);
    const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned, "the FALSE 'will be dropped' warn is back").not.toMatch(
      /silently dropped|will not be written|missing the field/
    );
    expect(warned, 'the inert-preference warning is gone').toContain('had no effect');
    expect(warn, 'a second warning appeared on this path').toHaveBeenCalledTimes(1);
    expect(warned, 'the sticky case prescribes a command that is usually refused').not.toContain(
      '--recreate-via-sdk-provider'
    );
    expect(warned, 'the sticky remedy hides that it is destructive').toContain(
      'destroy-and-recreate'
    );
    expect(warned, 'the remedy has no hand-off — the outcome is stated and abandoned').toContain(
      'see https://cdkd.dev/cli-deploy-safety/. Widening'
    );
    expect(warned, 'the "widening alone is not enough" clause is gone').toMatch(
      /Widening --prefer-sdk-route alone cannot/
    );
    expect(
      existsSync(new URL('../../../docs/cli-deploy-safety.md', import.meta.url)),
      'the warning points at a docs page that no longer exists'
    ).toBe(true);
    expect(warned, 'the sticky case prescribes a remedy that is a no-op').not.toMatch(
      /add .* to --prefer-sdk-route as well/
    );
    expect(info).not.toHaveBeenCalled();
  });

  it('STILL warns for the same bag on a resource recorded sdk', () => {
    const fx = pickSdkUnwiredFixture();
    const { registry, warn } = makeRegistry();
    registry.allowUnsupportedProperties([`${fx.resourceType}:${fx.property}`]);
    registry.validateResourceProperties([
      {
        logicalId: 'SdkResource',
        resourceType: fx.resourceType,
        properties: { [fx.property]: 'x' },
        provisionedBy: 'sdk',
      },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0] as string).toContain('left unwritten');
  });

  it('tells a create-only drop it needs a RECREATE, not a flag removal', () => {
    const fx = pickCreateOnlyDropFixture();
    const { registry, warn } = makeRegistry();
    registry.allowUnsupportedProperties([`${fx.resourceType}:${fx.property}`]);
    registry.validateResourceProperties([
      {
        logicalId: 'CreateOnlyResource',
        resourceType: fx.resourceType,
        properties: { [fx.property]: 'x' },
        provisionedBy: 'sdk',
      },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = warn.mock.calls[0]![0] as string;
    expect(msg).toContain(fx.property);
    expect(msg).toContain('create-only');
    expect(msg).toContain('can only be applied by recreating the resource');
    expect(msg).toContain(
      'Where cdkd created the resource without it, a deploy without the override refuses'
    );
    expect(msg).not.toContain('Remove the override');
    expect(msg).not.toContain('--recreate-via-cc-api');
  });

  it('keeps the flag-removal remedy for a NON-create-only drop', () => {
    const fx = pickPlainSdkUnwiredFixtureForWarn();
    const { registry, warn } = makeRegistry();
    registry.allowUnsupportedProperties([`${fx.resourceType}:${fx.property}`]);
    registry.validateResourceProperties([
      {
        logicalId: 'PlainResource',
        resourceType: fx.resourceType,
        properties: { [fx.property]: 'x' },
        provisionedBy: 'sdk',
      },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = warn.mock.calls[0]![0] as string;
    expect(msg).toContain(`Remove the override for ${fx.property}`);
    expect(msg).not.toContain('create-only');
  });

  it('exposes the allow set for the diff to narrow with (#2750)', () => {
    const registry = new ProviderRegistry();
    expect(registry.getAllowedUnsupportedProperties()).toBeInstanceOf(Set);
    expect(registry.getAllowedUnsupportedProperties().size).toBe(0);
    registry.allowUnsupportedProperties(['AWS::Logs::LogGroup:ResourcePolicyDocument']);
    expect(Array.from(registry.getAllowedUnsupportedProperties())).toEqual([
      'AWS::Logs::LogGroup:ResourcePolicyDocument',
    ]);
  });

  it('skips resources with no SDK-unwired properties (no log noise)', () => {
    const { registry, info, warn } = makeRegistry();
    registry.validateResourceProperties([
      {
        logicalId: 'CleanResource',
        resourceType: 'AWS::Made::Up',
        properties: { Anything: 'goes' },
      },
    ]);
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('--prefer-sdk-route had no effect', () => {
  function twoDrops() {
    const { resourceType, propA, propB } = pickSdkUnwiredPair();
    const { registry, warn } = makeRegistry();
    return { registry, warn, resourceType, covered: propA, uncovered: propB };
  }

  it('warns, naming the covered property and the sibling that overrode it', () => {
    const { registry, warn, resourceType, covered, uncovered } = twoDrops();
    registry.allowUnsupportedProperties([`${resourceType}:${covered}`]);

    registry.validateResourceProperties([
      {
        logicalId: 'Target',
        resourceType,
        properties: { [covered]: 'x', [uncovered]: 'y' },
        provisionedBy: 'sdk',
      },
    ]);

    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text, 'no warning names the inert preference').toContain('had no effect');
    expect(text).toContain(covered);
    expect(text).toContain(uncovered);
    expect(text).toContain('--prefer-sdk-route');
    expect(
      text,
      'the warning names a property the user never passed — the allow-set filter is gone'
    ).toMatch(new RegExp(`had no effect for [^—]*\\b${covered}\\b`));
    expect(
      text.slice(0, text.indexOf('—')),
      'the uncovered sibling is being reported as the victim, not the cause'
    ).not.toContain(uncovered);
  });

  it('stays silent when the preference COVERS every drop on the resource', () => {
    const { registry, warn, resourceType, covered, uncovered } = twoDrops();
    registry.allowUnsupportedProperties([
      `${resourceType}:${covered}`,
      `${resourceType}:${uncovered}`,
    ]);

    registry.validateResourceProperties([
      {
        logicalId: 'Target',
        resourceType,
        properties: { [covered]: 'x', [uncovered]: 'y' },
        provisionedBy: 'sdk',
      },
    ]);

    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text, 'warned that the preference was inert when it was honoured').not.toContain(
      'had no effect'
    );
  });
});
