/**
 * Issue [#2718](https://github.com/go-to-k/cdkd/issues/2718) — the deploy-time
 * warn for a top-level template property cdkd's committed CFn schema snapshot
 * does not know about.
 *
 * The failure class: `ProviderRegistry.getProviderFor` decides SDK-vs-Cloud-
 * Control from `property-coverage.generated.ts`, built offline from
 * `tests/fixtures/cfn-schemas/*.json`, with no runtime `DescribeType` on that
 * path. So a property AWS publishes AFTER the snapshot produces no
 * `sdkUnwired` entry. Issue #3713 routes such a key through Cloud Control;
 * the warn covers what stays on the SDK route (read-only keys, unroutable
 * types, keys unchanged since an SDK-route deploy).
 *
 * The suite is built around the fact that makes the warn safe — an SDK
 * provider writes only what it declares in `handledProperties`, so an
 * unrecognized top-level property is dropped under every reading (a
 * post-snapshot AWS addition, a typo, a read-only attribute, or a deliberate
 * `addPropertyOverride`). Every case below is
 * therefore about the ROUTE (does this resource actually take the SDK path?)
 * rather than about guessing intent, because intent is not decidable here and
 * the code does not try.
 *
 * Fixtures are picked OFF THE REAL generated table rather than hand-written:
 * a hand-written type name silently stops discriminating the day the table
 * changes, which is precisely the staleness class this issue is about.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { TOP_LEVEL_REQUIRED } from '../../../src/provisioning/top-level-required.generated.js';
import { CFN_ENFORCED_TOP_LEVEL_TYPES } from '../../../src/provisioning/top-level-required.js';
import {
  ProviderRegistry,
  STICKY_CC_MIGRATION_EXEMPT,
} from '../../../src/provisioning/provider-registry.js';
import {
  findActionableSdkUnwired,
  findRoutableUnrecognizedProperties,
  findUnrecognizedProperties,
  PROPERTY_COVERAGE_BY_TYPE,
  UNRECOGNIZED_PROPERTY_RATIONALE,
} from '../../../src/provisioning/property-coverage.js';
import { SDK_PROVIDER_NON_PROVISIONABLE_TYPES } from '../../../src/provisioning/unsupported-types.js';

/** A property name no CFn schema will ever carry. */
const UNKNOWN_PROP = 'CdkdTotallyNewPropertyFromTheFuture';

/**
 * A Tier 1 type with at least one SDK-unwired entry AND at least one handled
 * property, so one type can serve every control in this file.
 */
function pickRoutableFixture(): {
  resourceType: string;
  handledProperty: string;
  sdkUnwiredProperty: string;
} {
  for (const [resourceType, cov] of PROPERTY_COVERAGE_BY_TYPE) {
    // A bare stub bag would trip the top-level `required` pre-flight (#7571).
    if (CFN_ENFORCED_TOP_LEVEL_TYPES.has(resourceType)) continue;
    // Routable only: an unrecognized key must be able to move the resource.
    if (cov.ccRouteUnavailable) continue;
    // Sticky-exempt types return to the SDK provider, which the sticky cases
    // below would read as a broken sticky route.
    if (STICKY_CC_MIGRATION_EXEMPT.has(resourceType)) continue;
    const drop = cov.sdkUnwired.entries().next();
    const handled = cov.handled.values().next();
    if (!drop.done && !handled.done) {
      return {
        resourceType,
        handledProperty: handled.value,
        sdkUnwiredProperty: drop.value[0],
      };
    }
  }
  throw new Error(
    'No Tier 1 type carries both a handled and an SDK-unwired property — the ' +
      'generated coverage table changed shape; update this fixture picker.'
  );
}

function makeRegistry() {
  const registry = new ProviderRegistry();
  const info = vi.fn();
  const warn = vi.fn();
  const debug = vi.fn();
  const error = vi.fn();
  (
    registry as unknown as {
      logger: {
        info: typeof info;
        warn: typeof warn;
        debug: typeof debug;
        error: typeof error;
      };
    }
  ).logger = { info, warn, debug, error };
  return { registry, info, warn, debug };
}

/** Every warn line mentioning the unknown property. */
function unknownWarns(warn: ReturnType<typeof vi.fn>): string[] {
  return warn.mock.calls.map((c) => String(c[0])).filter((line) => line.includes(UNKNOWN_PROP));
}

describe('findUnrecognizedProperties (issue #2718)', () => {
  const fx = pickRoutableFixture();

  it('reports a property the type’s schema snapshot does not carry', () => {
    expect(findUnrecognizedProperties(fx.resourceType, { [UNKNOWN_PROP]: 1 })).toEqual([
      UNKNOWN_PROP,
    ]);
  });

  it('does NOT report a handled property (the provider writes it)', () => {
    expect(findUnrecognizedProperties(fx.resourceType, { [fx.handledProperty]: 1 })).toEqual([]);
  });

  it('does NOT report an SDK-unwired property (the #614 auto-route owns that case)', () => {
    expect(findUnrecognizedProperties(fx.resourceType, { [fx.sdkUnwiredProperty]: 1 })).toEqual([]);
  });

  it('returns [] for a type with no coverage record — Cloud Control forwards everything', () => {
    expect(findUnrecognizedProperties('AWS::Definitely::NotATier1Type', { [UNKNOWN_PROP]: 1 })).toEqual(
      []
    );
  });

  it('does NOT report a whole-bag intrinsic — the one false warn it could emit', () => {
    // `Properties: { 'Fn::If': [...] }` is legal CloudFormation (and what
    // `CfnInclude` / a raw `addOverride` can produce). The resolver expands it
    // into real properties later, so calling `Fn::If` "not in the schema"
    // would be a warn about something that is not a property at all.
    expect(
      findUnrecognizedProperties(fx.resourceType, { 'Fn::If': ['C', {}, {}] })
    ).toEqual([]);
    // A MIXED bag too: `resolveValue` dispatches on `'Fn::If' in obj`, so the
    // whole bag is still resolved as an intrinsic. An earlier revision used a
    // SOLE-KEY rule here on the belief that the resolver did — it does not
    // (that rule governs only UNKNOWN intrinsic keys), so this case pins the
    // corrected behaviour: the intrinsic key is never reported, the real
    // unknown beside it still is.
    expect(
      findUnrecognizedProperties(fx.resourceType, { 'Fn::If': ['C', {}, {}], [UNKNOWN_PROP]: 1 })
    ).toEqual([UNKNOWN_PROP]);
    // `Ref` sits in the same position and takes the same path.
    expect(findUnrecognizedProperties(fx.resourceType, { Ref: 'X' })).toEqual([]);
  });

  it('returns [] for undefined properties', () => {
    expect(findUnrecognizedProperties(fx.resourceType, undefined)).toEqual([]);
  });

  it('sorts and reports every unrecognized property, not just the first', () => {
    expect(
      findUnrecognizedProperties(fx.resourceType, { ZzzUnknownProp: 1, AaaUnknownProp: 2 })
    ).toEqual(['AaaUnknownProp', 'ZzzUnknownProp']);
  });

  /**
   * The mutation this issue's acceptance clause asks for, at the runtime layer:
   * a property MISSING from the snapshot is exactly a property absent from the
   * baked-in coverage record, and it must be visible rather than silent. The
   * control twin is the assertion above it — the SAME property, present in the
   * record, stays silent — so a helper that reported everything would fail
   * there rather than passing both.
   */
  it('a property present in the record and one absent from it get OPPOSITE verdicts', () => {
    const present = findUnrecognizedProperties(fx.resourceType, {
      [fx.handledProperty]: 1,
    });
    const absent = findUnrecognizedProperties(fx.resourceType, { [UNKNOWN_PROP]: 1 });
    expect(present).toEqual([]);
    expect(absent).toEqual([UNKNOWN_PROP]);
  });
});

/** A routable Tier 1 type with a read-only property in its schema snapshot. */
function pickReadOnlyFixture(): { resourceType: string; readOnlyProperty: string } {
  for (const [resourceType, cov] of PROPERTY_COVERAGE_BY_TYPE) {
    // A bare stub bag would trip the top-level `required` pre-flight (#7571).
    if (CFN_ENFORCED_TOP_LEVEL_TYPES.has(resourceType)) continue;
    if (cov.ccRouteUnavailable) continue;
    const ro = [...cov.readOnly].find((p) => !cov.handled.has(p) && !cov.sdkUnwired.has(p));
    if (ro !== undefined) return { resourceType, readOnlyProperty: ro };
  }
  throw new Error('No routable Tier 1 type declares a read-only property — update this picker.');
}

/**
 * A Tier 1 type whose SDK provider declares `disableCcApiFallback` — flagged
 * `ccRouteUnavailable` for THAT reason, so the `'cc-broken'` exemptions (the
 * flag's other source) are skipped and have cases of their own.
 */
function pickUnroutableType(): string {
  for (const [resourceType, cov] of PROPERTY_COVERAGE_BY_TYPE) {
    // A bare stub bag would trip the top-level `required` pre-flight (#7571).
    if (CFN_ENFORCED_TOP_LEVEL_TYPES.has(resourceType)) continue;
    if (!cov.ccRouteUnavailable) continue;
    if (STICKY_CC_MIGRATION_EXEMPT.get(resourceType)?.mode === 'cc-broken') continue;
    // Its reason comes from the registry's NON_PROVISIONABLE arm, not the
    // coverage flag's arm this picker is for (issue #3871).
    if (SDK_PROVIDER_NON_PROVISIONABLE_TYPES.has(resourceType)) continue;
    return resourceType;
  }
  throw new Error('No Tier 1 type is ccRouteUnavailable — update this picker.');
}

/** The shipped table's `'cc-broken'` members — at least one, or the cases are vacuous. */
function ccBrokenTypes(): string[] {
  const types = [...STICKY_CC_MIGRATION_EXEMPT]
    .filter(([, entry]) => entry.mode === 'cc-broken')
    .map(([type]) => type);
  expect(types.length).toBeGreaterThanOrEqual(1);
  return types;
}

describe('findRoutableUnrecognizedProperties (issue #3713)', () => {
  const fx = pickRoutableFixture();
  const none = new Set<string>();

  it('routes an unknown key on a new resource (no record)', () => {
    expect(findRoutableUnrecognizedProperties(fx.resourceType, { [UNKNOWN_PROP]: 1 }, none)).toEqual(
      [UNKNOWN_PROP]
    );
  });

  it('routes an unknown key ADDED to, or CHANGED against, the record', () => {
    const props = { [UNKNOWN_PROP]: { a: 1 } };
    expect(findRoutableUnrecognizedProperties(fx.resourceType, props, none, {})).toEqual([
      UNKNOWN_PROP,
    ]);
    expect(
      findRoutableUnrecognizedProperties(fx.resourceType, props, none, { [UNKNOWN_PROP]: { a: 2 } })
    ).toEqual([UNKNOWN_PROP]);
  });

  it('does NOT route an unknown key the record holds with a deep-equal value', () => {
    // Key order differs on purpose: the baseline is a structural comparison.
    expect(
      findRoutableUnrecognizedProperties(
        fx.resourceType,
        { [UNKNOWN_PROP]: { a: 1, b: [1, 2] } },
        none,
        { [UNKNOWN_PROP]: { b: [1, 2], a: 1 } }
      )
    ).toEqual([]);
  });

  it('does NOT route a read-only key — CloudFormation ignores one', () => {
    const ro = pickReadOnlyFixture();
    expect(
      findRoutableUnrecognizedProperties(ro.resourceType, { [ro.readOnlyProperty]: 'x' }, none)
    ).toEqual([]);
    // Control: the same type still routes a genuinely unknown key.
    expect(
      findRoutableUnrecognizedProperties(ro.resourceType, { [UNKNOWN_PROP]: 'x' }, none)
    ).toEqual([UNKNOWN_PROP]);
  });

  it('does NOT route on a type Cloud Control cannot take over', () => {
    expect(
      findRoutableUnrecognizedProperties(pickUnroutableType(), { [UNKNOWN_PROP]: 1 }, none)
    ).toEqual([]);
  });

  it('does NOT route an allow-listed key, an intrinsic key, or on a non-Tier-1 type', () => {
    expect(
      findRoutableUnrecognizedProperties(
        fx.resourceType,
        { [UNKNOWN_PROP]: 1 },
        new Set([`${fx.resourceType}:${UNKNOWN_PROP}`])
      )
    ).toEqual([]);
    expect(
      findRoutableUnrecognizedProperties(fx.resourceType, { 'Fn::If': ['C', {}, {}] }, none)
    ).toEqual([]);
    expect(
      findRoutableUnrecognizedProperties('AWS::Definitely::NotATier1Type', { [UNKNOWN_PROP]: 1 }, none)
    ).toEqual([]);
  });

  it('joins findActionableSdkUnwired with its own rationale, sorted with the drops', () => {
    expect(
      findActionableSdkUnwired(
        fx.resourceType,
        { [fx.sdkUnwiredProperty]: 1, [UNKNOWN_PROP]: 1 },
        none
      ).map((d) => d.property)
    ).toEqual([fx.sdkUnwiredProperty, UNKNOWN_PROP].sort((a, b) => a.localeCompare(b)));
    expect(
      findActionableSdkUnwired(fx.resourceType, { [UNKNOWN_PROP]: 1 }, none)[0]?.rationale
    ).toBe(UNRECOGNIZED_PROPERTY_RATIONALE);
  });
});

describe('ProviderRegistry routes an unrecognized property via Cloud Control (issue #3713)', () => {
  const fx = pickRoutableFixture();

  /** A registry with a stub SDK provider registered for `resourceType`. */
  function registryWithSdk(resourceType: string) {
    const made = makeRegistry();
    made.registry.register(resourceType, {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    } as never);
    return made;
  }

  it('auto-routes a new resource carrying one, naming it in the plan reason', () => {
    const { registry } = registryWithSdk(fx.resourceType);
    const decision = registry.getProviderFor({
      resourceType: fx.resourceType,
      properties: { [UNKNOWN_PROP]: 1 },
    });
    expect(decision.provisionedBy).toBe('cc-api');
    expect(decision.ccRouteReason).toEqual({ properties: [UNKNOWN_PROP] });
  });

  it('keeps an existing SDK resource on the SDK route while the key is unchanged', () => {
    const { registry } = registryWithSdk(fx.resourceType);
    const decision = registry.getProviderFor({
      resourceType: fx.resourceType,
      properties: { [UNKNOWN_PROP]: 1 },
      provisionedBy: 'sdk',
      previousProperties: { [UNKNOWN_PROP]: 1 },
    });
    expect(decision.provisionedBy).toBe('sdk');
  });

  it('routes an existing SDK resource once the key changes', () => {
    const { registry } = registryWithSdk(fx.resourceType);
    const decision = registry.getProviderFor({
      resourceType: fx.resourceType,
      properties: { [UNKNOWN_PROP]: 2 },
      provisionedBy: 'sdk',
      previousProperties: { [UNKNOWN_PROP]: 1 },
    });
    expect(decision.provisionedBy).toBe('cc-api');
  });

  it('keeps a read-only key and an unroutable type on the SDK route, without throwing', () => {
    const ro = pickReadOnlyFixture();
    const a = registryWithSdk(ro.resourceType);
    expect(
      a.registry.getProviderFor({
        resourceType: ro.resourceType,
        properties: { [ro.readOnlyProperty]: 'x' },
      }).provisionedBy
    ).toBe('sdk');
    const unroutable = pickUnroutableType();
    const b = registryWithSdk(unroutable);
    expect(
      b.registry.getProviderFor({ resourceType: unroutable, properties: { [UNKNOWN_PROP]: 1 } })
        .provisionedBy
    ).toBe('sdk');
  });

  it('logs the route at info and names the key as unrecognized, with no drop warn', () => {
    const { registry, info, warn } = makeRegistry();
    registry.validateResourceProperties([
      { logicalId: 'MyResource', resourceType: fx.resourceType, properties: { [UNKNOWN_PROP]: 1 } },
    ]);
    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('routing via Cloud Control API');
    expect(lines[0]).toContain(`${UNKNOWN_PROP} is not in cdkd's CFn schema snapshot`);
    expect(lines[0]).toContain(`--prefer-sdk-route ${fx.resourceType}:${UNKNOWN_PROP}`);
    expect(unknownWarns(warn)).toEqual([]);
  });

  it('still routes when an override names a different property', () => {
    const { registry, info, warn } = makeRegistry();
    registry.allowUnsupportedProperties([`${fx.resourceType}:SomeOtherProperty`]);
    registry.validateResourceProperties([
      { logicalId: 'MyResource', resourceType: fx.resourceType, properties: { [UNKNOWN_PROP]: 1 } },
    ]);
    expect(info.mock.calls.map((c) => String(c[0])).join('\n')).toContain(UNKNOWN_PROP);
    expect(unknownWarns(warn)).toEqual([]);
  });

  /**
   * A `'cc-broken'` exemption (`AWS::Scheduler::Schedule`) returns a `cc-api`
   * record to its SDK provider unconditionally, because its Cloud Control
   * handler cannot manage the type. An unrecognized key must therefore NOT
   * route it back there: the type is `ccRouteUnavailable`, the resource stays
   * on the SDK route, and the key is warned about with the cc-broken reason.
   */
  it('keeps a cc-broken sticky-exempt type on the SDK route and warns with its reason', () => {
    for (const exemptType of ccBrokenTypes()) {
      expect(PROPERTY_COVERAGE_BY_TYPE.get(exemptType)?.ccRouteUnavailable, exemptType).toBe(true);
      // The routing decision: the sticky-escape falls through to the SDK stub.
      const routed = registryWithSdk(exemptType);
      const decision = routed.registry.getProviderFor({
        resourceType: exemptType,
        properties: { [UNKNOWN_PROP]: 1 },
        provisionedBy: 'cc-api',
        previousProperties: {},
      });
      expect(decision.provisionedBy, exemptType).toBe('sdk');
      expect(decision.sdkMigration, exemptType).toBe(true);
      expect(decision.ccRouteReason, exemptType).toBeUndefined();

      // The pre-flight report: no route line, one warn naming the cc-broken reason.
      const { registry, info, debug, warn } = makeRegistry();
      registry.validateResourceProperties([
        {
          logicalId: 'MyResource',
          resourceType: exemptType,
          // The required properties, so only the unknown key is under test (#7571).
          properties: {
            ...Object.fromEntries((TOP_LEVEL_REQUIRED.get(exemptType) ?? []).map((p) => [p, 'x'])),
            [UNKNOWN_PROP]: 1,
          },
          provisionedBy: 'cc-api',
        },
      ]);
      const routeLines = [...info.mock.calls, ...debug.mock.calls]
        .map((c) => String(c[0]))
        .filter((l) => l.includes('routing via Cloud Control API'));
      expect(routeLines, exemptType).toEqual([]);
      const lines = unknownWarns(warn);
      expect(lines, exemptType).toHaveLength(1);
      expect(lines[0]).toContain('cannot be routed via Cloud Control API');
      expect(lines[0]).toContain("Cloud Control's handler cannot manage this type correctly");
      expect(lines[0]).not.toContain('disableCcApiFallback');
    }
  });
});

describe('ProviderRegistry warns about unrecognized properties left on the SDK route (issues #2718, #3713)', () => {
  const fx = pickRoutableFixture();

  it('warns for an UNCHANGED key on an existing resource, naming why it stays', () => {
    const { registry, warn } = makeRegistry();
    registry.validateResourceProperties([
      {
        logicalId: 'MyResource',
        resourceType: fx.resourceType,
        properties: { [UNKNOWN_PROP]: 1 },
        provisionedBy: 'sdk',
        previousProperties: { [UNKNOWN_PROP]: 1 },
      },
    ]);
    const lines = unknownWarns(warn);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('MyResource');
    expect(lines[0]).toContain(fx.resourceType);
    expect(lines[0]).toContain('will NOT reach AWS');
    expect(lines[0]).toContain(`${UNKNOWN_PROP} is not in cdkd's CFn schema snapshot and unchanged`);
    expect(lines[0]).toContain('so it stays there and cdkd does not send it.');
    expect(lines[0]).not.toContain('never reached AWS');
    expect(lines[0]).toContain('rejects a misspelled one');
    expect(lines[0]).toContain(`--prefer-sdk-route ${fx.resourceType}:${UNKNOWN_PROP}`);
  });

  it('warns for a READ-ONLY key, naming it as an attribute', () => {
    const ro = pickReadOnlyFixture();
    const { registry, warn } = makeRegistry();
    registry.validateResourceProperties([
      {
        logicalId: 'MyResource',
        resourceType: ro.resourceType,
        properties: { [ro.readOnlyProperty]: 'x' },
      },
    ]);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`${ro.readOnlyProperty} is read-only`);
    expect(lines[0]).toContain('CloudFormation ignores it too');
    expect(lines[0]).not.toContain('never reached AWS');
  });

  it('warns on a type Cloud Control cannot take, with the report link for that property', () => {
    const unroutable = pickUnroutableType();
    const { registry, warn } = makeRegistry();
    registry.validateResourceProperties([
      { logicalId: 'MyResource', resourceType: unroutable, properties: { [UNKNOWN_PROP]: 1 } },
    ]);
    const lines = unknownWarns(warn);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('cannot be routed via Cloud Control API');
    // No provider is registered here, so the reason comes from the COVERAGE
    // flag's arm — the one the routing predicate reads.
    expect(lines[0]).toContain('(disableCcApiFallback)');
    expect(lines[0]).not.toContain("Cloud Control's handler cannot manage");
    expect(lines[0]).toContain(encodeURIComponent(`Support property ${unroutable}.${UNKNOWN_PROP}`));
  });

  /**
   * The REGISTRY's reason is the left operand of the unroutable choice, and it
   * is observable only where the coverage flag disagrees with the registered
   * provider — normally impossible (`property-coverage-cc-fallback-binding.test.ts`
   * binds them). A stub declaring `disableCcApiFallback` on a type the coverage
   * table calls routable makes it reachable. The key must be UNCHANGED against
   * the record: a changed one still qualifies to route (the predicate reads the
   * coverage flag only), and `reportSdkUnwiredDecisions` then refuses the
   * resource before any warn. Unchanged, nothing routes, and the registry's
   * reason turns the "unchanged" sentence into the "no route" one.
   */
  it('names the registered provider’s own opt-out when it disagrees with the coverage flag', () => {
    expect(PROPERTY_COVERAGE_BY_TYPE.get(fx.resourceType)?.ccRouteUnavailable).toBe(false);
    const { registry, warn } = makeRegistry();
    registry.register(fx.resourceType, {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      disableCcApiFallback: true,
    } as never);
    registry.validateResourceProperties([
      {
        logicalId: 'MyResource',
        resourceType: fx.resourceType,
        properties: { [UNKNOWN_PROP]: 1 },
        provisionedBy: 'sdk',
        previousProperties: { [UNKNOWN_PROP]: 1 },
      },
    ]);
    const lines = unknownWarns(warn);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      "cannot be routed via Cloud Control API (the type's SDK provider opts out of the Cloud " +
        'Control fallback (disableCcApiFallback))'
    );
    expect(lines[0]).not.toContain('does not send it');
  });

  it('stays silent for a handled property', () => {
    const { registry, warn } = makeRegistry();
    registry.validateResourceProperties([
      {
        logicalId: 'MyResource',
        resourceType: fx.resourceType,
        properties: { [fx.handledProperty]: 1 },
      },
    ]);
    expect(unknownWarns(warn)).toEqual([]);
  });

  it('stays silent when an SDK-unwired property auto-routes the resource to Cloud Control', () => {
    const { registry, warn } = makeRegistry();
    registry.validateResourceProperties([
      {
        logicalId: 'MyResource',
        resourceType: fx.resourceType,
        properties: { [fx.sdkUnwiredProperty]: 1, [UNKNOWN_PROP]: 1 },
        provisionedBy: 'sdk',
        previousProperties: { [UNKNOWN_PROP]: 1 },
      },
    ]);
    expect(unknownWarns(warn)).toEqual([]);
  });

  it('stays silent for a resource already recorded as provisionedBy: cc-api (sticky route)', () => {
    const { registry, warn } = makeRegistry();
    registry.validateResourceProperties([
      {
        logicalId: 'MyResource',
        resourceType: fx.resourceType,
        properties: { [UNKNOWN_PROP]: 1 },
        provisionedBy: 'cc-api',
        previousProperties: { [UNKNOWN_PROP]: 1 },
      },
    ]);
    expect(unknownWarns(warn)).toEqual([]);
  });

  it('is suppressed by --prefer-sdk-route for that exact key', () => {
    const { registry, warn, info } = makeRegistry();
    registry.allowUnsupportedProperties([`${fx.resourceType}:${UNKNOWN_PROP}`]);
    registry.validateResourceProperties([
      { logicalId: 'MyResource', resourceType: fx.resourceType, properties: { [UNKNOWN_PROP]: 1 } },
    ]);
    expect(unknownWarns(warn)).toEqual([]);
    // And the allow-listed key does not route either.
    expect(info).not.toHaveBeenCalled();
  });

  it('emits ONE aggregated line per resource, with plural agreement', () => {
    const { registry, warn } = makeRegistry();
    const bag = { [UNKNOWN_PROP]: 1, [`${UNKNOWN_PROP}Two`]: 2 };
    registry.validateResourceProperties([
      {
        logicalId: 'MyResource',
        resourceType: fx.resourceType,
        properties: bag,
        provisionedBy: 'sdk',
        previousProperties: bag,
      },
    ]);
    const lines = unknownWarns(warn);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`${UNKNOWN_PROP}Two`);
    expect(lines[0]).toContain('are not in');
    expect(lines[0]).toContain('so it stays there and cdkd does not send them.');
    expect(lines[0]).not.toContain('never reached AWS');
  });

  it('still warns when the only SDK-unwired property is allow-listed and the key is unchanged', () => {
    const { registry, warn } = makeRegistry();
    registry.allowUnsupportedProperties([`${fx.resourceType}:${fx.sdkUnwiredProperty}`]);
    registry.validateResourceProperties([
      {
        logicalId: 'MyResource',
        resourceType: fx.resourceType,
        properties: { [fx.sdkUnwiredProperty]: 1, [UNKNOWN_PROP]: 1 },
        provisionedBy: 'sdk',
        previousProperties: { [UNKNOWN_PROP]: 1 },
      },
    ]);
    expect(unknownWarns(warn)).toHaveLength(1);
  });

  it('never throws for an unrecognized property on any route', () => {
    const { registry } = makeRegistry();
    expect(() =>
      registry.validateResourceProperties([
        { logicalId: 'A', resourceType: fx.resourceType, properties: { [UNKNOWN_PROP]: 1 } },
        { logicalId: 'B', resourceType: pickUnroutableType(), properties: { [UNKNOWN_PROP]: 1 } },
      ])
    ).not.toThrow();
  });
});

describe('the baseline comparison (issue #3713)', () => {
  const fx = pickRoutableFixture();
  const none = new Set<string>();

  it('ignores a prototype difference — a null-prototype desired bag is still unchanged', () => {
    const desiredValue = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
    expect(
      findRoutableUnrecognizedProperties(
        fx.resourceType,
        { [UNKNOWN_PROP]: desiredValue },
        none,
        { [UNKNOWN_PROP]: { a: 1 } }
      )
    ).toEqual([]);
  });

  it('treats a recorded dynamic-reference secret as unchanged, since it cannot be compared', () => {
    const recorded = { [UNKNOWN_PROP]: 'prefix-{{resolve:secretsmanager:s:SecretString:k}}' };
    expect(
      findRoutableUnrecognizedProperties(
        fx.resourceType,
        { [UNKNOWN_PROP]: 'prefix-the-resolved-secret' },
        none,
        recorded
      )
    ).toEqual([]);
    // Control: without the expression, the same difference routes.
    expect(
      findRoutableUnrecognizedProperties(
        fx.resourceType,
        { [UNKNOWN_PROP]: 'prefix-the-resolved-secret' },
        none,
        { [UNKNOWN_PROP]: 'prefix-other' }
      )
    ).toEqual([UNKNOWN_PROP]);
  });

  it('treats a desired value holding an intrinsic as unchanged — it cannot be compared unresolved', () => {
    const recorded = { [UNKNOWN_PROP]: 'us-east-1' };
    // Top-level, nested in an object, and inside an array: every position the
    // walk claims to see.
    for (const desired of [
      { Ref: 'AWS::Region' },
      { Nested: { 'Fn::Sub': '${AWS::Region}' } },
      ['a', { 'Fn::GetAtt': ['Other', 'Arn'] }],
    ]) {
      expect(
        findRoutableUnrecognizedProperties(fx.resourceType, { [UNKNOWN_PROP]: desired }, none, recorded),
        JSON.stringify(desired)
      ).toEqual([]);
    }
    // Control: a plain value that differs from the record still routes, and
    // so does an object whose keys only LOOK like intrinsics.
    expect(
      findRoutableUnrecognizedProperties(fx.resourceType, { [UNKNOWN_PROP]: 'eu-west-1' }, none, recorded)
    ).toEqual([UNKNOWN_PROP]);
    expect(
      findRoutableUnrecognizedProperties(
        fx.resourceType,
        { [UNKNOWN_PROP]: { Reference: 'x', FnSub: 'y' } },
        none,
        recorded
      )
    ).toEqual([UNKNOWN_PROP]);
    // Without a record the intrinsic still routes on presence: the arm is
    // part of the BASELINE comparison, never a blanket exclusion.
    expect(
      findRoutableUnrecognizedProperties(fx.resourceType, { [UNKNOWN_PROP]: { Ref: 'AWS::Region' } }, none)
    ).toEqual([UNKNOWN_PROP]);
  });

  it('reads a null or non-object recorded bag as no baseline — no throw, the key routes', () => {
    // A hand-edited or legacy record can carry `properties: null`; the type
    // says otherwise, hence the casts. `Object.hasOwn(null, …)` throws.
    expect(
      findRoutableUnrecognizedProperties(
        fx.resourceType,
        { [UNKNOWN_PROP]: 1 },
        none,
        null as unknown as Record<string, unknown>
      )
    ).toEqual([UNKNOWN_PROP]);
    // A string record: `Object.hasOwn('abc', 'length')` is TRUE, so without
    // the object guard its `.length` would read as a recorded baseline.
    expect(
      findRoutableUnrecognizedProperties(
        fx.resourceType,
        { length: 3 },
        none,
        'abc' as unknown as Record<string, unknown>
      )
    ).toEqual(['length']);
  });
});

describe('an intrinsic-valued unrecognized key in the pre-flight report (issue #3713)', () => {
  const fx = pickRoutableFixture();

  it('is neither announced as routing nor warned as unchanged, but as undecided', () => {
    const { registry, info, warn } = makeRegistry();
    registry.validateResourceProperties([
      {
        logicalId: 'MyResource',
        resourceType: fx.resourceType,
        properties: { [UNKNOWN_PROP]: { Ref: 'AWS::Region' } },
        provisionedBy: 'sdk',
        previousProperties: { [UNKNOWN_PROP]: 'us-east-1' },
      },
    ]);
    expect(info.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
      'routing via Cloud Control API'
    );
    const lines = unknownWarns(warn);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('its value holds an intrinsic');
    expect(lines[0]).toContain('the route is decided once it resolves');
    expect(lines[0]).not.toContain('and unchanged since');
    // Only the undecided bucket is present, so the header must not be definite.
    expect(lines[0]).toContain('a property may not reach AWS');
  });

  it('keeps the definite header when a definite bucket is present too', () => {
    const { registry, warn } = makeRegistry();
    registry.validateResourceProperties([
      {
        logicalId: 'MyResource',
        resourceType: fx.resourceType,
        properties: { [UNKNOWN_PROP]: { Ref: 'AWS::Region' }, [`${UNKNOWN_PROP}Two`]: 1 },
        provisionedBy: 'sdk',
        previousProperties: { [UNKNOWN_PROP]: 'us-east-1', [`${UNKNOWN_PROP}Two`]: 1 },
      },
    ]);
    const line = unknownWarns(warn)[0]!;
    expect(line).toContain('properties will NOT reach AWS');
    expect(line).toContain(`${UNKNOWN_PROP}Two is not in cdkd's CFn schema snapshot and unchanged`);
    expect(line).toContain(`${UNKNOWN_PROP} is not in cdkd's CFn schema snapshot and its value holds`);
  });

  it('on a type Cloud Control cannot take, names it as unroutable rather than undecided', () => {
    const unroutable = pickUnroutableType();
    const { registry, warn } = makeRegistry();
    registry.validateResourceProperties([
      {
        logicalId: 'MyResource',
        resourceType: unroutable,
        properties: { [UNKNOWN_PROP]: { Ref: 'X' } },
        provisionedBy: 'sdk',
        previousProperties: { [UNKNOWN_PROP]: 'v' },
      },
    ]);
    const line = unknownWarns(warn)[0]!;
    expect(line).toContain('cannot be routed via Cloud Control API');
    expect(line).not.toContain('the route is decided once it resolves');
  });

  it('routes the same raw key when the caller asks for the refusing side', () => {
    const props = { [UNKNOWN_PROP]: { Ref: 'AWS::Region' } };
    const recorded = { [UNKNOWN_PROP]: 'us-east-1' };
    const none = new Set<string>();
    expect(findRoutableUnrecognizedProperties(fx.resourceType, props, none, recorded)).toEqual([]);
    expect(
      findRoutableUnrecognizedProperties(fx.resourceType, props, none, recorded, {
        unresolvedAs: 'changed',
      })
    ).toEqual([UNKNOWN_PROP]);
  });
});
