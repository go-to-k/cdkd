/**
 * go-to-k/cdkd#8827: an ELBv2 listener rule declaring a path condition in its
 * `PathPatternConfig` form is read back with the legacy top-level `Values`
 * beside it. That second spelling of the same condition is not drift, and a
 * deploy's settle proof does not keep `Conditions` unsettled over it, while a
 * pattern changed out of band still is drift.
 *
 * Driven through each entry point that compares the list: the drift
 * comparison (`compareDriftReadback`), the `--revert` verification
 * (`sentDiffPaths`) and a deploy's settle proof after an update
 * (`unsettledAfterUpdate`). The class over every registry position is
 * `drift-listener-rule-condition-echo-population-8827.test.ts`.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { canonicalizeListenerRuleConditions } from '../../../src/analyzer/drift-listener-rule-condition-echo.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import { conditionsToSend } from '../../../src/provisioning/elbv2-listener-rule-patch.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';

const TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
const LISTENER = 'arn:aws:elasticloadbalancing:us-east-1:111111111111:listener/app/a/1/2';
const TG = 'arn:aws:elasticloadbalancing:us-east-1:111111111111:targetgroup/t/3';

/** The hunt's rule A as CDK synthesizes it. */
const template = (patterns: string[] = ['/a/*']) => ({
  ListenerArn: LISTENER,
  Priority: 10,
  Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: patterns } }],
  Actions: [{ Type: 'forward', TargetGroupArn: TG }],
});

/** The read the hunt logged: each condition in both spellings. */
const liveRead = (patterns: string[] = ['/a/*'], echo: string[] = patterns) => ({
  ...template(),
  RuleArn: 'arn:aws:elasticloadbalancing:us-east-1:111111111111:listener-rule/app/a/1/2/4',
  Conditions: [
    { Field: 'path-pattern', PathPatternConfig: { Values: patterns }, Values: echo },
  ],
});

async function driftPaths(
  properties: Record<string, unknown>,
  aws: Record<string, unknown>,
  observedProperties?: Record<string, unknown>
): Promise<string[]> {
  const outcomes: Array<{ kind: string; changes?: Array<{ path: string }> }> = [];
  const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  await compareDriftReadback({
    region: 'us-east-1',
    resolvePrincipalUniqueId: () => Promise.resolve(undefined),
    outcomes: outcomes as never,
    logger: logger as never,
    secretResolvers: {} as never,
    producerRegions: { regions: [], complete: true },
    stackSecretNames: new Map(),
    resource: {
      resourceType: TYPE,
      physicalId: 'rule-arn',
      properties,
      ...(observedProperties && { observedProperties }),
      attributes: {},
    } as never,
    logicalId: 'RuleA',
    provider: {} as never,
    secrets: new Map(),
    printing: new Map(),
    aws,
    readOnlyPathsLookup: Promise.resolve(['RuleArn', 'IsDefault']),
  });
  expect(outcomes).toHaveLength(1);
  return (outcomes[0]!.changes ?? []).map((c) => c.path);
}

describe('cdkd drift on a listener rule (#8827)', () => {
  it('is clean when AWS reads the declared condition back with its legacy Values', async () => {
    expect(await driftPaths(template(), liveRead())).toEqual([]);
  });

  it('is clean when the echoed Values hold the patterns in another order, or are empty', async () => {
    const two = ['/a/*', '/b/*'];
    expect(await driftPaths(template(two), liveRead(two, ['/b/*', '/a/*']))).toEqual([]);
    expect(await driftPaths(template(), liveRead(['/a/*'], []))).toEqual([]);
  });

  it('reports a pattern changed out of band', async () => {
    expect(await driftPaths(template(), liveRead(['/z/*']))).toEqual(['Conditions']);
  });

  it('on an observed baseline holding the echo, stays clean and still sees a change', async () => {
    const observed = liveRead();
    expect(await driftPaths(template(), liveRead(), observed)).toEqual([]);
    expect(await driftPaths(template(), liveRead(['/z/*']), observed)).toEqual(['Conditions']);
  });

  it('compares the legacy spelling alone when the template declares it', async () => {
    const legacy = { ...template(), Conditions: [{ Field: 'path-pattern', Values: ['/a/*'] }] };
    expect(await driftPaths(legacy, liveRead())).toEqual([]);
    expect(await driftPaths(legacy, liveRead(['/z/*']))).toEqual(['Conditions']);
  });

  it('keeps a top-level Values that differs from the config (not an echo) compared', async () => {
    expect(await driftPaths(template(), liveRead(['/a/*'], ['/other']))).toEqual(['Conditions']);
  });
});

describe('cdkd drift --revert verification (#8827)', () => {
  it('passes a condition AWS echoes with its legacy Values', () => {
    expect(sentDiffPaths(template(), liveRead(), ['Conditions'], {}, TYPE, template())).toEqual([]);
  });

  it('fails a condition AWS did not restore', () => {
    expect(
      sentDiffPaths(template(), liveRead(['/z/*']), ['Conditions'], {}, TYPE, template())
    ).toEqual(['Conditions']);
  });
});

describe("a deploy's settle proof after an update (#8827)", () => {
  const settle = (live: Record<string, unknown>): Promise<string[]> =>
    unsettledAfterUpdate({
      provider: { readCurrentState: () => Promise.resolve(live) } as never,
      logicalId: 'RuleA',
      physicalId: 'rule-arn',
      resourceType: TYPE,
      recordedProperties: template(),
      names: new Set(['Conditions']),
      desired: template(),
    });

  it('proves the conditions settled when AWS holds them with the legacy echo', async () => {
    expect(await settle(liveRead())).toEqual([]);
  });

  it('keeps them unsettled while AWS holds another pattern', async () => {
    expect(await settle(liveRead(['/z/*']))).toEqual(['Conditions']);
  });
});

const drift = (declared: Record<string, unknown>, read: Record<string, unknown>) =>
  calculateResourceDrift(declared, read, { resourceType: TYPE, declaredProperties: declared }).map(
    (c) => c.path
  );

describe('mixed and legacy spellings (#8827 review)', () => {
  // The deprecated `pathPatterns` prop renders a legacy `Values` condition
  // beside a `HostHeaderConfig` one in the same rule.
  const mixed = {
    Conditions: [
      { Field: 'path-pattern', Values: ['/a*'] },
      { Field: 'host-header', HostHeaderConfig: { Values: ['b.example.com'] } },
    ],
  };
  const bothSpellings = (path: string, host: string) => ({
    Conditions: [
      { Field: 'path-pattern', PathPatternConfig: { Values: [path] }, Values: [path] },
      { Field: 'host-header', HostHeaderConfig: { Values: [host] }, Values: [host] },
    ],
  });

  it('a list mixing the legacy and config spellings compares clean against a read of both', () => {
    expect(drift(mixed, bothSpellings('/a*', 'b.example.com'))).toEqual([]);
    expect(drift(mixed, bothSpellings('/z*', 'b.example.com'))).toEqual(['Conditions']);
    expect(drift(mixed, bothSpellings('/a*', 'z.example.com'))).toEqual(['Conditions']);
  });

  it('a legacy declaration compares clean against a config read back with an empty echo', () => {
    const legacy = { Conditions: [{ Field: 'host-header', Values: ['b.example.com'] }] };
    const read = {
      Conditions: [
        { Field: 'host-header', HostHeaderConfig: { Values: ['b.example.com'] }, Values: [] },
      ],
    };
    expect(drift(legacy, read)).toEqual([]);
  });

  it('two reads compare alike whichever spelling a persisted baseline kept', () => {
    // An `--accept`ed legacy-only baseline against a later read of both
    // spellings: no change (the unapplied-key check compares two reads).
    const before = { Conditions: [{ Field: 'host-header', Values: ['b.example.com'] }] };
    const one = {
      Conditions: [
        { Field: 'host-header', HostHeaderConfig: { Values: ['b.example.com'] }, Values: ['b.example.com'] },
      ],
    };
    expect(calculateResourceDrift(before, one, { resourceType: TYPE })).toEqual([]);
    const moved = {
      Conditions: [
        { Field: 'host-header', HostHeaderConfig: { Values: ['new.example.com'] }, Values: ['new.example.com'] },
      ],
    };
    expect(calculateResourceDrift(before, moved, { resourceType: TYPE }).map((c) => c.path)).toEqual([
      'Conditions',
    ]);
  });

  it('a top-level RegexValues declaration compares clean against its config read back', () => {
    const declared = { Conditions: [{ Field: 'path-pattern', RegexValues: ['^/abc$'] }] };
    const read = (regex: string) => ({
      Conditions: [
        { Field: 'path-pattern', PathPatternConfig: { RegexValues: [regex] }, RegexValues: [regex] },
      ],
    });
    expect(drift(declared, read('^/abc$'))).toEqual([]);
    expect(drift(declared, read('^/xyz$'))).toEqual(['Conditions']);
    const configOnly = {
      Conditions: [{ Field: 'path-pattern', PathPatternConfig: { RegexValues: ['^/abc$'] } }],
    };
    expect(drift(declared, configOnly)).toEqual([]);
  });

  it('a top-level value the config already holds differently stays compared', () => {
    const declared = {
      Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/a*'] } }],
    };
    const read = {
      Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/a*'] }, Values: ['/b*'] }],
    };
    expect(drift(declared, read)).toEqual(['Conditions']);
  });

  it('the update patch sends an echoed RegexValues in the config spelling only', () => {
    expect(
      conditionsToSend([
        { Field: 'path-pattern', PathPatternConfig: { RegexValues: ['^/a'] }, RegexValues: ['^/a'] },
        { Field: 'path-pattern', PathPatternConfig: { RegexValues: ['^/a'] }, RegexValues: ['^/b'] },
      ])
    ).toEqual([
      { Field: 'path-pattern', PathPatternConfig: { RegexValues: ['^/a'] } },
      { Field: 'path-pattern', PathPatternConfig: { RegexValues: ['^/a'] }, RegexValues: ['^/b'] },
    ]);
  });

  it('a legacy Values on a field the API does not take it for stays as declared', () => {
    const method = {
      Conditions: [{ Field: 'http-request-method', Values: ['GET'] }],
    };
    expect(canonicalizeListenerRuleConditions(method, TYPE)).toBe(method);
  });
});

describe('canonicalizeListenerRuleConditions', () => {
  it('returns its input by identity when nothing applies', () => {
    const declared = template();
    expect(canonicalizeListenerRuleConditions(declared, TYPE)).toBe(declared);
    const other = liveRead();
    expect(
      canonicalizeListenerRuleConditions(other, 'AWS::ElasticLoadBalancingV2::Listener')
    ).toBe(other);
    const notAList = { Conditions: {} };
    expect(canonicalizeListenerRuleConditions(notAList, TYPE)).toBe(notAList);
  });

  it('drops the echo and keeps the config form', () => {
    expect(canonicalizeListenerRuleConditions(liveRead(), TYPE)).toEqual({
      ...liveRead(),
      Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/a/*'] } }],
    });
  });

  it('moves a legacy path or host Values into its config', () => {
    const legacy = { Conditions: [{ Field: 'path-pattern', Values: ['/a/*'] }] };
    expect(canonicalizeListenerRuleConditions(legacy, TYPE)).toEqual({
      Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/a/*'] } }],
    });
  });

  it('keeps a top-level value that is no echo of the config', () => {
    const read = liveRead(['/a/*'], ['/other']);
    expect(canonicalizeListenerRuleConditions(read, TYPE)).toBe(read);
  });

  it('does not mutate the bag it rewrites', () => {
    const read = liveRead();
    const before = JSON.stringify(read);
    canonicalizeListenerRuleConditions(read, TYPE);
    expect(JSON.stringify(read)).toBe(before);
  });

  it('the comparator core folds only with a resource type', () => {
    expect(
      calculateResourceDrift(template(), liveRead(), {
        resourceType: TYPE,
        declaredProperties: template(),
      })
    ).toEqual([]);
    expect(calculateResourceDrift(template(), liveRead()).map((c) => c.path)).toEqual([
      'Conditions',
    ]);
  });
});

describe("the deploy's unapplied-key check compares two reads (#8827 review)", () => {
  it('names Conditions unapplied when AWS still holds the old host behind a legacy-only baseline', async () => {
    const { unappliedSentKeys } = await import(
      '../../../src/deployment/deploy-engine/observed-capture-unapplied.js'
    );
    const legacy = (host: string) => ({
      ListenerArn: LISTENER,
      Priority: 10,
      Conditions: [{ Field: 'host-header', Values: [host] }],
      Actions: [{ Type: 'forward', TargetGroupArn: TG }],
    });
    const config = (host: string) => ({
      ...legacy(host),
      Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: [host] } }],
    });
    const readBoth = (host: string) => ({
      ...legacy(host),
      Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: [host] }, Values: [host] }],
    });
    const record = (properties: Record<string, unknown>) =>
      ({
        resourceType: TYPE,
        physicalId: 'rule-arn',
        provisionedBy: 'cc-api',
        properties,
        // What `--accept` persisted from a legacy declaration.
        observedProperties: legacy('b.example.com'),
      }) as never;
    const provider = { readCurrentState: () => Promise.resolve({}) } as never;
    expect(
      await unappliedSentKeys({
        provider,
        prior: record(legacy('b.example.com')),
        record: record(config('new.example.com')),
        readback: readBoth('b.example.com'),
      })
    ).toEqual(['Conditions']);
    expect(
      await unappliedSentKeys({
        provider,
        prior: record(legacy('b.example.com')),
        record: record(config('new.example.com')),
        readback: readBoth('new.example.com'),
      })
    ).toEqual([]);
  });
});
