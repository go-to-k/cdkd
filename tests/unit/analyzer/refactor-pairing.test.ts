/**
 * go-to-k/cdkd#5201: `cdkd refactor`'s pair proposal. It may be loose (the
 * command confirms every pair with a real diff), but it must never guess
 * between look-alikes.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  changedDependencyOf,
  looselyEqual,
  mappingPairs,
  parseMappingFile,
  proposeRenames,
} from '../../../src/analyzer/refactor-pairing.js';

const queue = 'AWS::SQS::Queue';
const c = (logicalId: string, properties: Record<string, unknown> = {}, resourceType = queue) => ({
  logicalId,
  resourceType,
  properties,
});
const d = c;

describe('proposeRenames', () => {
  it('pairs a type with exactly one DELETE and one CREATE, whatever the properties', () => {
    const p = proposeRenames([c('New', { A: 1 })], [d('Old', { A: 2 })]);
    expect(p.renames).toEqual([{ from: 'Old', to: 'New', resourceType: queue, source: 'detected' }]);
    expect(p.ambiguous).toEqual([]);
  });

  it('never pairs across types', () => {
    const p = proposeRenames([c('New', {}, 'AWS::SNS::Topic')], [d('Old')]);
    expect(p.renames).toEqual([]);
  });

  it('splits look-alikes by their properties', () => {
    const p = proposeRenames(
      [c('NewA', { Timeout: 1 }), c('NewB', { Timeout: 2 })],
      [d('OldB', { Timeout: 2 }), d('OldA', { Timeout: 1 })]
    );
    expect(p.renames.map((r) => [r.from, r.to])).toEqual([
      ['OldA', 'NewA'],
      ['OldB', 'NewB'],
    ]);
  });

  it('leaves a CREATE with no matching record alone beside one that pairs', () => {
    const p = proposeRenames(
      [c('NewA', { T: 1 }), c('Brand', { T: 7 })],
      [d('OldA', { T: 1 }), d('Gone', { T: 9 })]
    );
    expect(p.renames.map((r) => [r.from, r.to])).toEqual([['OldA', 'NewA']]);
    expect(p.ambiguous).toEqual([]);
  });

  it('reports identical look-alikes as ambiguous instead of guessing', () => {
    const p = proposeRenames(
      [c('NewA', { Timeout: 1 }), c('NewB', { Timeout: 1 })],
      [d('OldA', { Timeout: 1 }), d('OldB', { Timeout: 1 })]
    );
    expect(p.renames).toEqual([]);
    expect(p.ambiguous).toEqual([{ resourceType: queue, from: ['OldA', 'OldB'], to: ['NewA', 'NewB'] }]);
  });

  it('reports a CREATE whose one candidate is also another CREATE\'s as ambiguous', () => {
    const p = proposeRenames(
      [c('NewA', { T: 1 }), c('NewB', { T: 1 })],
      [d('Old', { T: 1 }), d('Unrelated', { T: 9 })]
    );
    expect(p.renames).toEqual([]);
    expect(p.ambiguous).toEqual([{ resourceType: queue, from: ['Old'], to: ['NewA', 'NewB'] }]);
  });

  it('lets a mapping resolve an ambiguity and pairs the rest', () => {
    const p = proposeRenames(
      [c('NewA', { T: 1 }), c('NewB', { T: 1 })],
      [d('OldA', { T: 1 }), d('OldB', { T: 1 })],
      [{ from: 'OldA', to: 'NewB' }]
    );
    expect(p.renames).toEqual([
      { from: 'OldA', to: 'NewB', resourceType: queue, source: 'override' },
      { from: 'OldB', to: 'NewA', resourceType: queue, source: 'detected' },
    ]);
  });

  it.each([
    ['a from that is not a DELETE row', { from: 'Nope', to: 'New' }],
    ['a to that is not a CREATE row', { from: 'Old', to: 'Nope' }],
  ])('refuses %s', (_label, override) => {
    const p = proposeRenames([c('New')], [d('Old')], [override]);
    expect(p.refusedOverrides).toHaveLength(1);
    expect(p.refusedOverrides[0]).toMatchObject(override);
  });

  it('refuses a mapping across types and one naming an id twice', () => {
    const p = proposeRenames(
      [c('New'), c('Topic', {}, 'AWS::SNS::Topic'), c('New2')],
      [d('Old'), d('Old2')],
      [
        { from: 'Old', to: 'Topic' },
        { from: 'Old2', to: 'New' },
        { from: 'Old2', to: 'New2' },
      ]
    );
    expect(p.refusedOverrides.map((r) => r.to)).toEqual(['Topic', 'New2']);
  });

  it.each(['AWS::CloudFormation::Stack', 'AWS::CDK::Metadata'])(
    'never pairs a %s row, detected or named',
    (type) => {
      expect(proposeRenames([c('New', {}, type)], [d('Old', {}, type)]).renames).toEqual([]);
      const named = proposeRenames([c('New', {}, type)], [d('Old', {}, type)], [
        { from: 'Old', to: 'New' },
      ]);
      expect(named.renames).toEqual([]);
      expect(named.refusedOverrides).toHaveLength(1);
    }
  );
});

describe('looselyEqual', () => {
  it('treats an unresolved intrinsic on the template side as matching anything', () => {
    expect(looselyEqual({ Q: { Ref: 'X' }, T: 1 }, { Q: 'https://q', T: 1 })).toBe(true);
    expect(looselyEqual({ Q: { 'Fn::GetAtt': ['X', 'Arn'] } }, { Q: ['a'] })).toBe(true);
  });

  it('ignores keys whose value is undefined on either side', () => {
    expect(looselyEqual({ T: 1, U: undefined }, { T: 1 })).toBe(true);
    expect(looselyEqual({ T: 1 }, { T: 1, U: undefined })).toBe(true);
  });

  it('compares literals, key sets and array lengths', () => {
    expect(looselyEqual({ T: 1 }, { T: 2 })).toBe(false);
    expect(looselyEqual({ T: 1 }, { T: 1, U: 2 })).toBe(false);
    expect(looselyEqual([1], [1, 2])).toBe(false);
    expect(looselyEqual({ T: '1' }, { T: 1 })).toBe(true);
    expect(looselyEqual({ T: { Ref: 'X', Other: 1 } }, { T: 'v' })).toBe(false);
  });

  // go-to-k/cdkd#7389: two API Gateway permissions whose SourceArn differs only
  // in the route path were paired, and cdkd refactor then refused the pair.
  it('compares the literal text of a Fn::Join with a recorded string', () => {
    const sourceArn = (path: string) => ({
      'Fn::Join': [
        '',
        ['arn:', { Ref: 'AWS::Partition' }, ':execute-api:', { Ref: 'Api' }, `/*/*/${path}`],
      ],
    });
    const recorded = 'arn:aws:execute-api:abc123/*/*/b';
    expect(looselyEqual({ SourceArn: sourceArn('b') }, { SourceArn: recorded })).toBe(true);
    expect(looselyEqual({ SourceArn: sourceArn('c') }, { SourceArn: recorded })).toBe(false);
    expect(looselyEqual({ 'Fn::Join': ['-', ['a', 1, true]] }, 'a-1-true')).toBe(true);
    expect(looselyEqual({ 'Fn::Join': ['-', ['a', 'b']] }, 'a_b')).toBe(false);
  });

  it('compares the literal text of a Fn::Sub, in both forms, with a recorded string', () => {
    expect(looselyEqual({ 'Fn::Sub': 'arn:${AWS::Partition}:s3:::b-${Id}/*' }, 'arn:aws:s3:::b-1/*')).toBe(true);
    expect(looselyEqual({ 'Fn::Sub': 'arn:${AWS::Partition}:s3:::c-${Id}/*' }, 'arn:aws:s3:::b-1/*')).toBe(false);
    expect(looselyEqual({ 'Fn::Sub': ['q-${N}', { N: { Ref: 'X' } }] }, 'q-7')).toBe(true);
    expect(looselyEqual({ 'Fn::Sub': ['q-${N}', { N: { Ref: 'X' } }] }, 'r-7')).toBe(false);
    // `${!Literal}` is the literal text `${Literal}`.
    expect(looselyEqual({ 'Fn::Sub': 'a ${!Name}' }, 'a ${Name}')).toBe(true);
    expect(looselyEqual({ 'Fn::Sub': 'a ${!Name}' }, 'a x')).toBe(false);
    // Regular-expression characters in the literal text are matched literally.
    expect(looselyEqual({ 'Fn::Sub': 'a.b(${X})' }, 'aXb(1)')).toBe(false);
    expect(looselyEqual({ 'Fn::Sub': 'a.b(${X})' }, 'a.b(1)')).toBe(true);
  });

  it('reads a nested Fn::Join inside a Fn::Join', () => {
    const nested = { 'Fn::Join': [':', ['a', { 'Fn::Join': ['/', ['b', { Ref: 'X' }]] }, 'c']] };
    expect(looselyEqual(nested, 'a:b/zz:c')).toBe(true);
    expect(looselyEqual(nested, 'a:q/zz:c')).toBe(false);
  });

  it('stays loose where the recorded text may legitimately differ from the template literal', () => {
    // A dynamic reference is recorded resolved.
    expect(looselyEqual({ 'Fn::Join': ['', ['{{resolve:ssm:/prefix}}-', { Ref: 'X' }]] }, 'prod-abc')).toBe(true);
    expect(looselyEqual({ 'Fn::Sub': 'x-{{resolve:ssm:/p}}-${X}' }, 'x-v-1')).toBe(true);
    expect(looselyEqual({ 'Fn::Sub': 'x-{{resolve:ssm:/p}}-${X}' }, 'y-v-1')).toBe(false);
    // A record masked whole for a secret it embeds.
    expect(looselyEqual({ 'Fn::Join': ['', ['user:', { Ref: 'Secret' }]] }, '***')).toBe(true);
    // An element Fn::Join may drop, with its delimiter.
    const optional = { 'Fn::Join': [',', ['a', { 'Fn::If': ['C', 'x', { Ref: 'AWS::NoValue' }] }, 'b']] };
    expect(looselyEqual(optional, 'a,b')).toBe(true);
    expect(looselyEqual({ 'Fn::Join': [',', ['a', { Ref: 'AWS::NoValue' }, 'b']] }, 'a,b')).toBe(true);
  });

  it('matches in linear time: many adjacent intrinsics against a long record', () => {
    const parts = [...Array.from({ length: 8 }, (_, i) => ({ Ref: `R${i}` })), 'tail'];
    const record = 'x'.repeat(20000);
    const started = performance.now();
    expect(looselyEqual({ 'Fn::Join': ['', parts] }, record)).toBe(false);
    expect(looselyEqual({ 'Fn::Join': ['"', parts] }, record)).toBe(false);
    expect(looselyEqual({ 'Fn::Join': ['', parts] }, `${record}tail`)).toBe(true);
    // A backtracking matcher takes seconds to minutes here; linear takes ~1 ms.
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('stays loose for a recorded value that is not a string, and a shape it cannot read', () => {
    expect(looselyEqual({ 'Fn::Join': ['', ['a', { Ref: 'X' }]] }, ['b'])).toBe(true);
    expect(looselyEqual({ 'Fn::Join': ['', { 'Fn::Split': [',', 'a,b'] }] }, 'zzz')).toBe(true);
    expect(looselyEqual({ 'Fn::Join': [{ Ref: 'D' }, ['a', 'b']] }, 'zzz')).toBe(true);
    expect(looselyEqual({ 'Fn::Sub': { Ref: 'X' } }, 'zzz')).toBe(true);
    expect(looselyEqual({ 'Fn::Select': [0, ['a', 'b']] }, 'zzz')).toBe(true);
  });
});

describe('parseMappingFile / mappingPairs', () => {
  const text = JSON.stringify({
    environments: [
      { account: '123456789012', region: 'us-east-1', resources: { 'S.Old': 'S.New' } },
    ],
  });

  it('parses the cdk refactor shape and splits locations', () => {
    const [env] = parseMappingFile(text);
    expect(env).toEqual({ account: '123456789012', region: 'us-east-1', resources: { 'S.Old': 'S.New' } });
    expect(mappingPairs(env!.resources, false)).toEqual([
      { fromStack: 'S', from: 'Old', toStack: 'S', to: 'New' },
    ]);
    expect(mappingPairs(env!.resources, true)).toEqual([
      { fromStack: 'S', from: 'New', toStack: 'S', to: 'Old' },
    ]);
  });

  it.each([
    ['not JSON', '{'],
    ['no environments', '{}'],
    ['the stale "mappings" key', '{"mappings":[]}'],
    ['a non-string account', '{"environments":[{"account":1,"region":"r","resources":{}}]}'],
    ['a non-object resources', '{"environments":[{"account":"a","region":"r","resources":[]}]}'],
    ['a duplicate destination', '{"environments":[{"account":"a","region":"r","resources":{"S.A":"S.C","S.B":"S.C"}}]}'],
  ])('refuses %s', (_label, body) => {
    expect(() => parseMappingFile(body)).toThrow();
  });

  it.each([
    ['from', '{"environments":[{"account":"a","region":"r","resources":{"Old":"S.New"}}]}'],
    ['to', '{"environments":[{"account":"a","region":"r","resources":{"S.Old":"New."}}]}'],
  ])('refuses a malformed %s location at parse time', (_side, body) => {
    expect(() => parseMappingFile(body)).toThrow(/StackName/);
  });

  it('refuses a location without a stack', () => {
    expect(() => mappingPairs({ Old: 'S.New' }, false)).toThrow(/StackName/);
  });
});

// go-to-k/cdkd#6097: the AWS CDK CLI's digest covers what a resource
// references, transitively; a pair whose references changed is a new resource.
describe('changedDependencyOf', () => {
  const t = {
    Resources: {
      Ver: { Type: 'V', Properties: { FunctionName: { Ref: 'Fn' } } },
      Fn: { Type: 'F', Properties: { Role: { 'Fn::GetAtt': ['Role', 'Arn'] } }, DependsOn: ['Policy'] },
      Role: { Type: 'R', Properties: { Name: { 'Fn::Sub': '${Fn}-${AWS::Region}' } } },
      Policy: { Type: 'P', Properties: {} },
      Alone: { Type: 'Q', Properties: { Ref: 'not-an-intrinsic-arg', N: { Ref: 'Param' } } },
    },
  };
  const changed = (...ids: string[]) => (id: string) => ids.includes(id);

  it('names a directly referenced changed resource', () => {
    expect(changedDependencyOf(t, 'Ver', changed('Fn'))).toBe('Fn');
  });

  it('follows references through unchanged resources, DependsOn included', () => {
    expect(changedDependencyOf(t, 'Ver', changed('Role'))).toBe('Role');
    expect(changedDependencyOf(t, 'Ver', changed('Policy'))).toBe('Policy');
  });

  it('terminates on a reference cycle and never names the resource itself', () => {
    expect(changedDependencyOf(t, 'Fn', changed('Fn'))).toBeUndefined();
  });

  it('answers undefined when nothing referenced changed, and ignores non-resources', () => {
    expect(changedDependencyOf(t, 'Ver', changed())).toBeUndefined();
    expect(changedDependencyOf(t, 'Alone', changed('Param', 'not-an-intrinsic-arg'))).toBeUndefined();
    expect(changedDependencyOf(t, 'Missing', changed('Fn'))).toBeUndefined();
  });
});
