import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { ARRAY_ELEMENT_FILLED_DEFAULTS } from '../../../src/analyzer/drift-array-element-members.js';
import { FILLED_ON_READ } from '../../../src/analyzer/drift-aws-spellings.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { NESTED_REQUIRED } from '../../../src/provisioning/nested-required.generated.js';
import { READ_ONLY_ELEMENT_PATHS } from '../../../src/provisioning/read-only-element-paths.generated.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import { namedSchemaTreeAboveMaps } from '../_named-schema-tree.js';

/**
 * go-to-k/cdkd#9183: every optional scalar member of a list element, of each type with an SDK
 * provider, is one of: filled in by AWS and reported without a row (a row in `src`), or, measured on
 * AWS with a template that omits it,
 * - `clean`: an untouched resource is no drift (absent, not compared, or completed by the provider);
 * - `refused`: AWS, or cdkd before it, does not take the element without it;
 * - `reported`: AWS drops the element, or its value depends on the element's own key: the report stays;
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

// Members below a map are left out: none is measured yet, and the baseline does not count them.
const treeOf = (type: string): Tree =>
  namedSchemaTreeAboveMaps(JSON.parse(PROPERTY_SCALAR_TYPES.get(type)!) as { [key: string]: Tree });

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
  walk(treeOf(type), [], false);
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
    const tree = treeOf(type);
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

  it('is the time DLM picks beside copy rules in another order', () => {
    const [east, west] = [
      { Target: 'us-east-2', Encrypted: true },
      { Target: 'us-west-2', Encrypted: false },
    ];
    const policy = (CrossRegionCopyRules: unknown[], rule: Record<string, unknown> = {}) => ({
      PolicyDetails: {
        Schedules: [{ Name: 's', CreateRule: { Interval: 24, ...rule }, CrossRegionCopyRules }],
      },
    });
    const found = (copies: unknown[]) => {
      const state = policy([west, east]);
      return calculateResourceDrift(state, policy(copies, { Times: ['04:24'] }), {
        resourceType: 'AWS::DLM::LifecyclePolicy',
        declaredProperties: state,
        unorderedPaths: ['PolicyDetails.Schedules.CrossRegionCopyRules'],
      });
    };
    expect(found([east, west])).toEqual([]);
    expect(found([east, east])).not.toEqual([]);
    expect(found([east, { ...west, Encrypted: true }])).not.toEqual([]);
  });

  it('is the version of a document an SSM document requires', () => {
    const type = 'AWS::SSM::Document';
    const requires = (...Requires: object[]) => ({ Requires });
    const sent = requires({ Name: 'a' });
    expect(drifted(type, sent, requires({ Name: 'a', Version: '2' }))).toEqual(clean);
    expect(drifted(type, sent, requires({ Name: 'b', Version: '2' }))).toEqual(reported);
    const mixed = requires({ Name: 'a', Version: '1' }, { Name: 'b' });
    const read = (a: string) => requires({ Name: 'b', Version: '3' }, { Name: 'a', Version: a });
    expect(drifted(type, mixed, read('1'))).toEqual(clean);
    expect(drifted(type, mixed, read('2'))).toEqual(reported);
    const [one, two] = [requires({ Name: 'a', Version: '1' }), requires({ Name: 'a', Version: '2' })];
    expect(drifted(type, one, two, sent)).toEqual(reported);
  });

  it('is the launch template name or id an override leaves out', () => {
    const type = 'AWS::AutoScaling::AutoScalingGroup';
    const group = (spec: object) => ({
      MixedInstancesPolicy: {
        LaunchTemplate: { Overrides: [{ InstanceType: 't3.micro', LaunchTemplateSpecification: spec }] },
      },
    });
    const both = { LaunchTemplateId: 'lt-1', LaunchTemplateName: 'n', Version: '1' };
    const { LaunchTemplateId: _id, ...byName } = both;
    expect(drifted(type, group(byName), group(both))).toEqual(clean);
    expect(drifted(type, group(byName), group({ ...both, LaunchTemplateName: 'm' }))).toEqual(reported);
    const { LaunchTemplateName: _name, ...byId } = both;
    expect(drifted(type, group(byId), group(both))).toEqual(clean);
    expect(drifted(type, group(byId), group({ ...both, LaunchTemplateId: 'lt-2' }))).toEqual(reported);
    expect(drifted(type, group(both), group({ ...both, LaunchTemplateName: 'm' }))).toEqual(reported);
  });

  it.each([
    ['AWS::S3::Bucket', 'ReplicationConfiguration'],
    ['AWS::S3Express::DirectoryBucket', 'LifecycleConfiguration'],
  ])('is the id %s generates for a rule of %s', (type, key) => {
    const rules = (...Rules: object[]) => ({ [key]: { Rules } });
    const rule = (over: object = {}) => ({ Status: 'Enabled', Prefix: 'p/', ...over });
    expect(drifted(type, rules(rule()), rules(rule({ Id: 'generated' })))).toEqual(clean);
    const disabled = rules(rule({ Id: 'generated', Status: 'Disabled' }));
    expect(drifted(type, rules(rule()), disabled)).toEqual(reported);
    expect(drifted(type, rules(rule({ Id: 'a' })), rules(rule({ Id: 'b' })))).toEqual(reported);
    expect(drifted(type, rules(rule()), rules(rule({ Id: 'a' }), rule({ Id: 'b' })))).toEqual(reported);
  });

  it('is the storage of an EMR fleet, which a snapshot keeps compared', () => {
    const type = 'AWS::EMR::InstanceFleetConfig';
    const fleet = (volume?: object, count = 2) => ({
      InstanceTypeConfigs: [
        {
          InstanceType: 'm5.xlarge',
          ...(volume && {
            EbsConfiguration: {
              EbsBlockDeviceConfigs: [{ VolumeSpecification: volume, VolumesPerInstance: count }],
            },
          }),
        },
      ],
    });
    const picked = fleet({ VolumeType: 'gp2', SizeInGB: 32 });
    const grown = fleet({ VolumeType: 'gp3', SizeInGB: 500 }, 4);
    expect(drifted(type, fleet(), picked)).toEqual(clean);
    expect(drifted(type, picked, picked, fleet())).toEqual(clean);
    expect(drifted(type, picked, grown, fleet())).toEqual(reported);
    expect(drifted(type, picked, grown)).toEqual(reported);
  });

  it('is the timeout of a lifecycle hook, declared in part on a sibling', () => {
    const type = 'AWS::ECS::Service';
    const hooks = (...timeouts: Array<object | undefined>) => ({
      DeploymentConfiguration: {
        LifecycleHooks: timeouts.map((TimeoutConfiguration, i) => ({
          HookTargetArn: `hook-${i}`,
          ...(TimeoutConfiguration && { TimeoutConfiguration }),
        })),
      },
    });
    const full = { Action: 'ROLLBACK', TimeoutInMinutes: 1440 };
    const sent = hooks(undefined, { TimeoutInMinutes: 1440 });
    expect(drifted(type, sent, hooks(full, full))).toEqual(clean);
    expect(drifted(type, sent, hooks({ ...full, TimeoutInMinutes: 5 }, full))).toEqual(reported);
    expect(drifted(type, sent, hooks(full, { ...full, Action: 'CONTINUE' }))).toEqual(reported);
  });

  it('is the file system an EFS replication creates', () => {
    const type = 'AWS::EFS::FileSystem';
    const replica = (id?: string) => ({
      ReplicationConfiguration: { Destinations: [{ Region: 'us-west-2', ...(id && { FileSystemId: id }) }] },
    });
    expect(drifted(type, replica(), replica('fs-1'))).toEqual(clean);
    expect(drifted(type, replica('fs-1'), replica('fs-2'), replica())).toEqual(reported);
  });
});

it('strips no member a snapshot has to keep', () => {
  const both = Object.entries(FILLED_ON_READ).flatMap(([type, rows]) =>
    rows.flatMap(({ path, members }) =>
      Object.keys(members)
        .map((member) => [...path, member].join('.'))
        .filter((at) =>
          (ARRAY_ELEMENT_FILLED_DEFAULTS[type] ?? []).some((row) => row.path.join('.') === at)
        )
        .map((at) => `${type} ${at}`)
    )
  );
  expect(both).toEqual([]);
});
