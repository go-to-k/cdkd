import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { ARRAY_ELEMENT_FILLED_DEFAULTS } from '../../../src/analyzer/drift-array-element-members.js';
import { FILLED_ON_READ } from '../../../src/analyzer/drift-aws-spellings.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { NESTED_REQUIRED } from '../../../src/provisioning/nested-required.generated.js';
import { READ_ONLY_ELEMENT_PATHS } from '../../../src/provisioning/read-only-element-paths.generated.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';

/**
 * go-to-k/cdkd#9183: every optional scalar member of a list element, of each type with an SDK
 * provider, is one of: filled in by AWS and reported without a row (a row in `src`), or, measured on
 * AWS with a template that omits it,
 * - `clean`: an untouched resource is no drift (absent, not compared, or completed by the provider);
 * - `refused`: AWS, or cdkd before it, does not take the element without it;
 * - `reported`: the value depends on the element's own name or key, and the report stays;
 * - `unmeasured`: AWS needs a third-party credential to take the element.
 *
 * To settle a member: deploy a template that omits it with `--no-capture-observed-state` and run
 * `cdkd drift` on the untouched stack. A report is a row in `drift-array-element-members.ts`.
 */
const ledger = JSON.parse(
  readFileSync(new URL('../../fixtures/drift-omitted-list-members-9183.json', import.meta.url), 'utf8')
) as Record<'clean' | 'refused' | 'reported' | 'unmeasured', Record<string, string[]>>;

const sdkTypes = new Set(
  [
    ...readFileSync(
      new URL('../../../src/provisioning/register-providers.ts', import.meta.url),
      'utf8'
    ).matchAll(/'(AWS::[A-Za-z0-9]+::[A-Za-z0-9]+)'/g),
  ].map((match) => match[1]!)
);

type Tree = string | { [key: string]: Tree };

const plain = (path: readonly string[]): string => path.filter((key) => key !== '*').join('.');

/** The members a template may set; no comparison takes the read-only ones. */
function optionalElementMembers(type: string): string[] {
  const required = NESTED_REQUIRED.get(type);
  const readOnly = new Set((READ_ONLY_ELEMENT_PATHS.get(type) ?? []).map(plain));
  const found: string[] = [];
  const walk = (node: Tree, path: string[], inList: boolean): void => {
    if (typeof node === 'string') return;
    for (const [key, child] of Object.entries(node)) {
      if (key === '[]') {
        walk(child, path, true);
        continue;
      }
      const container = path.join('.');
      if (inList && typeof child === 'string' && !required?.get(container)?.includes(key)) {
        const member = [...path, key].join('.');
        if (!readOnly.has(member)) found.push(member);
      }
      walk(child, [...path, key], inList);
    }
  };
  walk(JSON.parse(PROPERTY_SCALAR_TYPES.get(type)!) as Tree, [], false);
  return found;
}

/** Every scalar member the rows of `type` fill in, those inside an object or list value included. */
function filledMembers(type: string): Set<string> {
  const out = new Set<string>();
  const add = (path: string, value: unknown): void => {
    out.add(path);
    if (Array.isArray(value)) value.forEach((item) => add(path, item));
    else if (typeof value === 'object' && value !== null) {
      for (const [key, inner] of Object.entries(value)) add(`${path}.${key}`, inner);
    }
  };
  for (const row of ARRAY_ELEMENT_FILLED_DEFAULTS[type] ?? []) {
    add(plain(row.path), row.values?.[0]);
  }
  for (const row of FILLED_ON_READ[type] ?? []) {
    for (const [key, value] of Object.entries(row.members)) add(plain([...row.path, key]), value);
  }
  return out;
}

const population = [...PROPERTY_SCALAR_TYPES.keys()]
  .filter((type) => sdkTypes.has(type))
  .map((type) => ({ type, members: optionalElementMembers(type) }))
  .filter(({ members }) => members.length > 0);

describe('list-element members a template may omit', () => {
  it('covers the types with an SDK provider', () => {
    expect(population.length).toBeGreaterThanOrEqual(60);
    expect(population.flatMap((p) => p.members).length).toBeGreaterThanOrEqual(850);
  });

  it.each(population)('$type: every member is settled or listed as not measured', ({ type, members }) => {
    const settled = new Set([
      ...filledMembers(type),
      ...(ledger.clean[type] ?? []),
      ...(ledger.refused[type] ?? []),
      ...(ledger.reported[type] ?? []),
    ]);
    expect(members.filter((member) => !settled.has(member)).sort()).toEqual(ledger.unmeasured[type] ?? []);
  });

  it('lists only members of the population, and none twice', () => {
    const known = new Map(population.map((p) => [p.type, new Set(p.members)]));
    const measured = [ledger.clean, ledger.refused, ledger.reported];
    for (const type of new Set(measured.flatMap((list) => Object.keys(list)))) {
      const listed = measured.flatMap((list) => list[type] ?? []);
      const filled = filledMembers(type);
      expect(listed.filter((m) => !known.get(type)?.has(m) || filled.has(m)), type).toEqual([]);
      expect(new Set(listed).size, type).toBe(listed.length);
    }
    expect(Object.keys(ledger.unmeasured).filter((type) => !known.has(type))).toEqual([]);
  });

  // A member that is not in a row is compared, so a change made outside cdkd is reported.
  it.each(
    population.flatMap(({ type }) => (ledger.clean[type] ?? []).map((member) => ({ type, member })))
  )('$type $member: a value that appears is drift', ({ type, member }) => {
    const tree = JSON.parse(PROPERTY_SCALAR_TYPES.get(type)!) as Tree;
    const build = (node: Tree, keys: readonly string[], leaf: unknown): unknown => {
      if (typeof node !== 'string' && node['[]'] !== undefined) return [build(node['[]'], keys, leaf)];
      if (keys.length === 0 || typeof node === 'string') return leaf;
      const child = build(node[keys[0]!]!, keys.slice(1), leaf);
      return child === undefined ? { Marker: 'k' } : { Marker: 'k', [keys[0]!]: child };
    };
    const keys = member.split('.');
    const state = build(tree, keys, undefined) as Record<string, unknown>;
    const read = build(tree, keys, 'changed-outside') as Record<string, unknown>;
    const options = { resourceType: type, declaredProperties: state };
    expect(calculateResourceDrift(state, state, options)).toEqual([]);
    expect(calculateResourceDrift(state, read, options)).not.toEqual([]);
  });
});

describe('a member whose filled value is not one constant', () => {
  const drifted = (type: string, state: Record<string, unknown>, aws: Record<string, unknown>, declared = state) =>
    [false, true].map(
      (unionWalkObjects) =>
        calculateResourceDrift(state, aws, { resourceType: type, unionWalkObjects, declaredProperties: declared })
          .length > 0
    );
  const clean = [false, false];
  const reported = [true, true];

  it('is the only target group of a forward action', () => {
    for (const [type, list] of [
      ['AWS::ElasticLoadBalancingV2::Listener', 'DefaultActions'],
      ['AWS::ElasticLoadBalancingV2::ListenerRule', 'Actions'],
    ] as const) {
      const groups = (...arns: string[]) => ({
        [list]: [{ Type: 'forward', ForwardConfig: { TargetGroups: arns.map((TargetGroupArn) => ({ TargetGroupArn })) } }],
      });
      const read = (own: string, weights: Record<string, number>) => ({
        [list]: [
          {
            Type: 'forward',
            TargetGroupArn: own,
            ForwardConfig: {
              TargetGroups: Object.entries(weights).map(([TargetGroupArn, Weight]) => ({ TargetGroupArn, Weight })),
            },
          },
        ],
      });
      expect(drifted(type, groups('a'), read('a', { a: 1 }))).toEqual(clean);
      expect(drifted(type, groups('a'), read('b', { a: 1 }))).toEqual(reported);
      expect(drifted(type, groups('a'), read('b', { b: 1 }))).toEqual(reported);
      expect(drifted(type, groups('a'), read('a', { a: 2 }))).toEqual(reported);
      expect(drifted(type, groups('a', 'b'), read('a', { a: 1, b: 1 }))).toEqual(reported);
    }
  });

  it('is the zone of a target', () => {
    const type = 'AWS::ElasticLoadBalancingV2::TargetGroup';
    const own = { Id: '10.1.0.5', AvailabilityZone: 'us-east-1a' };
    const targets = (...Targets: Record<string, unknown>[]) => ({ Targets });
    const sent = targets(own, { Id: '10.0.0.9' });
    const zoned = { Id: '10.0.0.9', AvailabilityZone: 'us-east-1c' };
    expect(drifted(type, sent, targets(own, zoned))).toEqual(clean);
    expect(drifted(type, sent, targets(zoned, own))).toEqual(clean);
    expect(drifted(type, sent, targets({ ...own, AvailabilityZone: 'us-east-1b' }, zoned))).toEqual(reported);
    expect(drifted(type, sent, targets(own, { ...zoned, Port: 81 }))).toEqual(reported);
    const [change] = calculateResourceDrift(sent, targets(own, zoned, { Id: '10.0.0.77', AvailabilityZone: 'us-east-1c' }), {
      resourceType: type,
      declaredProperties: sent,
    });
    expect(change?.awsValue).toEqual(expect.arrayContaining([own, zoned]));
  });

  it('is absent data resources of a CloudTrail selector', () => {
    const type = 'AWS::CloudTrail::Trail';
    const selector = { ReadWriteType: 'All', IncludeManagementEvents: true };
    const read = (DataResources: unknown[]) => ({
      EventSelectors: [{ ...selector, DataResources, ExcludeManagementEventSources: [] }],
    });
    expect(drifted(type, { EventSelectors: [selector] }, read([]))).toEqual(clean);
    expect(
      drifted(type, { EventSelectors: [selector] }, read([{ Type: 'AWS::S3::Object', Values: ['arn:aws:s3'] }]))
    ).toEqual(reported);
  });

  it('is the time DLM picks, which a snapshot keeps compared', () => {
    const type = 'AWS::DLM::LifecyclePolicy';
    const policy = (rule: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
      PolicyDetails: {
        Schedules: [
          { Name: 's', CreateRule: { Interval: 24, IntervalUnit: 'HOURS', ...rule }, RetainRule: { Count: 1 }, ...over },
          { Name: 't', CreateRule: { CronExpression: 'cron(0 0 * * ? *)' }, RetainRule: { Count: 2 } },
        ],
      },
    });
    const picked = policy({ Times: ['04:24'] });
    expect(drifted(type, policy({}), picked)).toEqual(clean);
    expect(drifted(type, policy({}), policy({ Times: ['04:24'], Interval: 12 }))).toEqual(reported);
    expect(drifted(type, policy({}), policy({ Times: ['04:24'] }, { RetainRule: { Count: 5 } }))).toEqual(reported);
    expect(drifted(type, policy({ Times: ['09:00'] }), picked)).toEqual(reported);
    expect(drifted(type, picked, policy({ Times: ['09:00'] }), policy({}))).toEqual(reported);
  });
});
