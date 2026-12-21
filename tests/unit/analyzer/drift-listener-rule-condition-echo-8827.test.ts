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
import { stripListenerRuleConditionEcho } from '../../../src/analyzer/drift-listener-rule-condition-echo.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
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

describe('stripListenerRuleConditionEcho', () => {
  it('returns its input by identity when nothing applies', () => {
    const declared = template();
    expect(stripListenerRuleConditionEcho(declared, TYPE, declared)).toBe(declared);
    const other = liveRead();
    expect(stripListenerRuleConditionEcho(other, 'AWS::ElasticLoadBalancingV2::Listener', {})).toBe(
      other
    );
    const notAList = { Conditions: {} };
    expect(stripListenerRuleConditionEcho(notAList, TYPE, {})).toBe(notAList);
  });

  it('drops the legacy Values from two reads when nothing is declared', () => {
    expect(stripListenerRuleConditionEcho(liveRead(), TYPE, undefined)).toEqual({
      ...liveRead(),
      Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/a/*'] } }],
    });
  });

  it('keeps a spelling one declared condition uses in every element', () => {
    const declared = {
      Conditions: [
        { Field: 'path-pattern', PathPatternConfig: { Values: ['/a/*'] } },
        { Field: 'host-header', Values: ['x.example.com'] },
      ],
    };
    const read = liveRead();
    // `Values` is declared somewhere, `PathPatternConfig` too: both stay.
    expect(stripListenerRuleConditionEcho(read, TYPE, declared)).toBe(read);
  });

  it('drops an empty echo even where another declared condition uses the legacy Values', () => {
    const declared = {
      Conditions: [
        { Field: 'path-pattern', PathPatternConfig: { Values: ['/a/*'] } },
        { Field: 'host-header', Values: ['x.example.com'] },
      ],
    };
    const read = {
      Conditions: [
        { Field: 'path-pattern', PathPatternConfig: { Values: ['/a/*'] }, Values: [] },
        { Field: 'host-header', Values: ['x.example.com'] },
      ],
    };
    expect(
      calculateResourceDrift(declared, read, { resourceType: TYPE, declaredProperties: declared })
    ).toEqual([]);
  });

  it('never drops a config holding more than the echoed member', () => {
    const read = {
      Conditions: [
        {
          Field: 'path-pattern',
          PathPatternConfig: { Values: ['/a/*'], RegexValues: ['^/a'] },
          Values: ['/a/*'],
        },
      ],
    };
    const legacy = { Conditions: [{ Field: 'path-pattern', Values: ['/a/*'] }] };
    expect(stripListenerRuleConditionEcho(read, TYPE, legacy)).toBe(read);
  });

  it('keeps an empty echo when a declared condition holds an empty Values itself', () => {
    const read = liveRead(['/a/*'], []);
    const declared = {
      Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/a/*'] }, Values: [] }],
    };
    expect(stripListenerRuleConditionEcho(read, TYPE, declared)).toBe(read);
  });

  it('does not mutate the bag it strips', () => {
    const read = liveRead();
    const before = JSON.stringify(read);
    stripListenerRuleConditionEcho(read, TYPE, template());
    expect(JSON.stringify(read)).toBe(before);
  });

  it('the comparator core strips only with a resource type', () => {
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
