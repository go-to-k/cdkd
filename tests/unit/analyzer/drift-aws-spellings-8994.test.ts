import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { ARRAY_ELEMENT_FILLED_DEFAULTS } from '../../../src/analyzer/drift-array-element-members.js';
import { EMPTY_OMITTED_PATHS, ENUM_CASE_PATHS } from '../../../src/analyzer/drift-aws-spellings.js';
import {
  UNMARKED_UNORDERED_LISTS,
  measuredUnorderedPathsOf,
} from '../../../src/provisioning/positional-list-classification.js';

/**
 * go-to-k/cdkd#8994: every row that says "AWS only spells or fills this differently" is driven from
 * its own table, both ways: the respelled value is no drift, and any other value still is.
 */
const ACCOUNT = '000000000000';
const OWN = [`arn:aws:svc:us-east-1:${ACCOUNT}:thing/self`];

/** Drift paths found against a template baseline and against a snapshot. */
function drift(
  resourceType: string,
  state: Record<string, unknown>,
  aws: Record<string, unknown>,
  ownArns: readonly string[] = OWN
): string[] {
  return [false, true].flatMap((unionWalkObjects) =>
    calculateResourceDrift(state, aws, {
      resourceType,
      unionWalkObjects,
      declaredProperties: state,
      ownArns,
    }).map((d) => d.path)
  );
}

/** `value` at `path`, `*` being the one element of a list; `beside` joins the last container. */
function at(path: readonly string[], value: unknown, beside: Record<string, unknown>): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) return value;
  if (segment === '*') return [at(rest, value, beside)];
  if (rest.length > 0) return { [segment]: at(rest, value, beside) };
  return value === undefined ? { ...beside } : { ...beside, [segment]: value };
}
const bag = (path: readonly string[], value: unknown, beside: Record<string, unknown> = {}) =>
  at(path, value, beside) as Record<string, unknown>;

describe('members AWS fills in list elements', () => {
  const rows = Object.entries(ARRAY_ELEMENT_FILLED_DEFAULTS).flatMap(([type, list]) =>
    list.flatMap((row) => (row.values ?? []).map((value) => ({ type, path: row.path, value })))
  );

  it('covers the types measured for #8994', () => {
    const types = new Set(rows.map((r) => r.type));
    for (const type of [
      'AWS::S3::Bucket',
      'AWS::Backup::BackupPlan',
      'AWS::SSM::PatchBaseline',
      'AWS::ECS::TaskDefinition',
    ]) {
      expect(types).toContain(type);
    }
  });

  it.each(rows)('$type $path: the filled value is no drift, another one is', (row) => {
    const beside = { Marker: 'kept' };
    const state = bag(row.path, undefined, beside);
    expect(drift(row.type, state, bag(row.path, row.value, beside))).toEqual([]);
    expect(drift(row.type, state, bag(row.path, 'changed-outside', beside))).not.toEqual([]);
  });

  it('has a case here or in the #8430 test for every derived row', () => {
    const derived = Object.entries(ARRAY_ELEMENT_FILLED_DEFAULTS).flatMap(([type, list]) =>
      list.filter((row) => row.derived !== undefined).map((row) => `${type} ${row.path.at(-1)}`)
    );
    expect(derived.sort()).toEqual([
      'AWS::ECS::TaskDefinition HostPort',
      'AWS::ElasticLoadBalancingV2::Listener ForwardConfig',
      'AWS::ElasticLoadBalancingV2::ListenerRule ForwardConfig',
    ]);
  });

  it.each([
    [{ ContainerPort: 80 }, { ContainerPort: 80, HostPort: 80, Protocol: 'tcp' }, true],
    [{ ContainerPort: 80 }, { ContainerPort: 80, HostPort: 0, Protocol: 'tcp' }, true],
    [{ ContainerPort: 80 }, { ContainerPort: 80, HostPort: 8080, Protocol: 'tcp' }, false],
    [{ ContainerPort: 80 }, { ContainerPort: 80, HostPort: 80, Protocol: 'udp' }, false],
    [{ ContainerPort: 80, HostPort: 8080 }, { ContainerPort: 80, HostPort: 80 }, false],
  ])('ECS port mapping %j read as %j: clean is %s', (sent, read, clean) => {
    const wrap = (mapping: unknown) => ({ ContainerDefinitions: [{ PortMappings: [mapping] }] });
    expect(drift('AWS::ECS::TaskDefinition', wrap(sent), wrap(read)).length === 0).toBe(clean);
  });
});

describe('enum members in another letter case', () => {
  const rows = Object.entries(ENUM_CASE_PATHS).flatMap(([type, paths]) =>
    paths.map((path) => ({ type, path }))
  );

  it.each(rows)('$type $path', ({ type, path }) => {
    expect(drift(type, bag(path, 'renderingFailure'), bag(path, 'RENDERING_FAILURE'))).toEqual([]);
    expect(drift(type, bag(path, 'renderingFailure'), bag(path, 'BOUNCE'))).not.toEqual([]);
  });

  it('reports an event type removed or added beside respelled ones', () => {
    const type = 'AWS::SES::ConfigurationSetEventDestination';
    const events = (list: string[]) => ({ EventDestination: { MatchingEventTypes: list } });
    const sent = events(['send', 'bounce']);
    expect(drift(type, sent, events(['BOUNCE', 'SEND']))).toEqual([]);
    expect(drift(type, sent, events(['SEND']))).not.toEqual([]);
    expect(drift(type, sent, events(['BOUNCE', 'SEND', 'OPEN']))).not.toEqual([]);
  });

  it('folds no other type', () => {
    expect(drift('AWS::SQS::Queue', { Type: 'managed' }, { Type: 'MANAGED' })).not.toEqual([]);
  });
});

describe('members sent empty that the read omits', () => {
  const rows = Object.entries(EMPTY_OMITTED_PATHS).flatMap(([type, paths]) =>
    paths.map((path) => ({ type, path }))
  );

  it.each(rows)('$type $path', ({ type, path }) => {
    const beside = { Marker: 'kept' };
    for (const empty of [{}, []]) {
      expect(drift(type, bag(path, empty, beside), bag(path, undefined, beside))).toEqual([]);
    }
    const held = { Value: 'x' };
    expect(drift(type, bag(path, held, beside), bag(path, undefined, beside))).not.toEqual([]);
    expect(drift(type, bag(path, [], beside), bag(path, [held], beside))).not.toEqual([]);
  });

  it('still reports an empty marker object swapped for another', () => {
    const action = (kind: string) => ({ DefaultAction: { [kind]: {} } });
    expect(drift('AWS::WAFv2::WebACL', action('Block'), action('Allow'))).not.toEqual([]);
  });
});

describe('lists AWS returns in its own order', () => {
  const rows = Object.keys(UNMARKED_UNORDERED_LISTS).flatMap((type) =>
    measuredUnorderedPathsOf(type).map((path) => ({ type, path }))
  );

  it.each(rows)('$type $path', ({ type, path }) => {
    const list = (values: string[]) => {
      const segments = path.replace(/\[\]$/, '').split('.');
      return segments.reduceRight<unknown>(
        (value, key) => ({ [key]: value }),
        values
      ) as Record<string, unknown>;
    };
    expect(drift(type, list(['z', 'a', 'm']), list(['a', 'm', 'z']))).toEqual([]);
    expect(drift(type, list(['z', 'a', 'm']), list(['a', 'z']))).not.toEqual([]);
    expect(drift(type, list(['z', 'a', 'm']), list(['a', 'm', 'x']))).not.toEqual([]);
  });
});

describe('a name and the ARN of the same resource', () => {
  const arn = (resource: string, account = ACCOUNT, region = 'us-east-1', partition = 'aws') =>
    `arn:${partition}:svc:${region}:${account}:${resource}`;
  const same: [string, string][] = [
    ['fn', 'function:fn'],
    ['cluster-1', 'cluster/cluster-1'],
    ['alias/aws/s3', 'alias/aws/s3'],
    ['1234-abcd', 'key/1234-abcd'],
    ['family', 'task-definition/family:7'],
    ['family:7', 'task-definition/family:7'],
  ];

  it.each(same)('%s is %s, sent or read as either', (name, resource) => {
    expect(drift('T', { P: name }, { P: arn(resource) })).toEqual([]);
    expect(drift('T', { L: [name, 'x'] }, { L: [arn(resource), 'x'] })).toEqual([]);
    if (resource.endsWith(name)) {
      expect(drift('T', { P: arn(resource) }, { P: name })).toEqual([]);
    }
  });

  it.each(same)('%s is not %s of another account, Region or partition', (name, resource) => {
    for (const other of [
      arn(resource, '1'.repeat(12)),
      arn(resource, ACCOUNT, 'eu-west-1'),
      arn(resource, ACCOUNT, 'us-east-1', 'aws-cn'),
    ]) {
      expect(drift('T', { P: name }, { P: other })).not.toEqual([]);
    }
    expect(drift('T', { P: name }, { P: arn(resource) }, [])).not.toEqual([]);
  });

  it.each([
    ['fn', 'function:fn:3'],
    ['fn', 'function:other-fn'],
    ['fn', 'function:fn2'],
    ['family:7', 'task-definition/family:8'],
    ['family', 'task-definition/family-2:7'],
    ['name', 'role/path/name'],
    ['', 'cluster/'],
  ])('%s is not %s', (name, resource) => {
    expect(drift('T', { P: name }, { P: arn(resource) })).not.toEqual([]);
  });

  it('keeps a policy document verbatim', () => {
    const doc = (resource: string) => ({
      D: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: 'a:b', Resource: resource }],
      },
    });
    expect(drift('T', doc('fn'), doc(arn('function:fn')))).not.toEqual([]);
  });

  it('never pairs one ARN with two sent spellings', () => {
    const found = drift(
      'T',
      { L: ['fn', arn('function:fn')] },
      { L: [arn('function:fn'), 'other'] }
    );
    expect(found).not.toEqual([]);
  });

  it('reads a KMS alias target without an ARN of its own', () => {
    const key = `arn:aws:kms:us-east-1:${ACCOUNT}:key/1234-abcd`;
    const target = (value: string) => ({ TargetKeyId: value });
    expect(drift('AWS::KMS::Alias', target(key), target('1234-abcd'), [])).toEqual([]);
    expect(drift('AWS::KMS::Alias', target(key), target('9999-abcd'), [])).not.toEqual([]);
  });
});

describe('a user pool schema', () => {
  const standard = (name: string, over: Record<string, unknown> = {}) => ({
    Name: name,
    AttributeDataType: 'String',
    DeveloperOnlyAttribute: false,
    Mutable: true,
    Required: false,
    StringAttributeConstraints: { MinLength: '0', MaxLength: '2048' },
    ...over,
  });
  const plan = standard('custom:plan', {
    StringAttributeConstraints: { MinLength: '1', MaxLength: '5' },
  });
  const read = [
    standard('sub', { Required: true }),
    plan,
    standard('email', { Required: true }),
    standard('name'),
  ];
  const sentPlan = {
    Name: 'plan',
    AttributeDataType: 'String',
    Mutable: true,
    StringAttributeConstraints: { MinLength: 1, MaxLength: '5' },
  };
  const sent = [{ Name: 'email', Required: true, Mutable: true }, sentPlan];
  const compare = (state: unknown, aws: unknown) =>
    drift('AWS::Cognito::UserPool', { Schema: state }, { Schema: aws });

  it('is no drift against the declared attributes', () => {
    expect(compare(sent, read)).toEqual([]);
  });

  it('reports a custom attribute added outside, a missing one and a differing one', () => {
    expect(compare(sent, [...read, standard('custom:extra')])).not.toEqual([]);
    expect(compare(sent, [...read, standard('dev:custom:extra')])).not.toEqual([]);
    expect(
      compare(
        sent,
        read.filter((a) => a !== plan)
      )
    ).not.toEqual([]);
    expect(
      compare(
        sent,
        read.map((a) => (a === plan ? { ...a, Mutable: false } : a))
      )
    ).not.toEqual([]);
  });

  it('leaves a baseline read from AWS as it is', () => {
    expect(compare(read, read)).toEqual([]);
    expect(compare(read, [...read, standard('custom:extra')])).not.toEqual([]);
  });
});

describe('a container the read omits (#8993)', () => {
  const ignorePaths = ['Code.ZipFile', 'Code.S3Bucket', 'Deep.Inner.Secret'];
  const found = (state: Record<string, unknown>, aws: Record<string, unknown>) =>
    calculateResourceDrift(state, aws, { ignorePaths }).map((d) => d.path);

  it('is no drift when every member it was sent with is unreadable', () => {
    expect(found({ Code: { ZipFile: 'x' } }, {})).toEqual([]);
    expect(found({ Code: { ZipFile: 'x', S3Bucket: 'b' } }, {})).toEqual([]);
    expect(found({ Deep: { Inner: { Secret: 's' } } }, {})).toEqual([]);
  });

  it('is drift when a readable member went with it, or it was sent empty', () => {
    expect(found({ Code: { ZipFile: 'x', ImageUri: 'i' } }, {})).toEqual(['Code']);
    expect(found({ Code: { ImageUri: 'i' } }, {})).toEqual(['Code']);
    expect(found({ Code: {} }, {})).toEqual(['Code']);
    expect(found({ Deep: { Inner: { Secret: 's', Shown: 1 } } }, {})).toEqual(['Deep']);
  });
});
