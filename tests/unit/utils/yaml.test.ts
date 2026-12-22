import { describe, it, expect } from 'vite-plus/test';
import { parse as parseYaml } from 'yaml';
import { toYaml } from '../../../src/utils/yaml.js';

const HOSTILE_SCALARS: readonly string[] = [
  '*',
  '&anchor',
  '!Ref',
  '|block',
  '>fold',
  '%directive',
  '@reserved',
  '`backtick',
  '[bracket',
  ']bracket',
  '{brace',
  '}brace',
  ',comma',
  '#hash',
  "'single",
  '"double',
  '- dash',
  '? question',
  ': colon',
  'key: value',
  'value #comment',
  '',
  ' leading',
  'trailing ',
  '  ',
  'true',
  'false',
  'null',
  '~',
  '42',
  '-1',
  '+5',
  '3.14',
  '1e5',
  '0x1f',
  '012',
  '111111111111',
  '.inf',
  '.nan',
  'yes',
  'no',
  'on',
  'off',
  '2026-09-03',
  '12:30:00',
  '0o17',
  '<<',
  'line1\nline2',
  'line1\n\nline3',
  'trailing-newline\n',
];

const PLAIN_SCALARS: readonly string[] = [
  'hello',
  'AWS::S3::Bucket',
  'arn:aws:iam::123456789012:role/cdkd',
  'us-east-1',
  'a#b',
  'echo "hello"',
  "it's",
];

describe('toYaml', () => {
  describe('round-trips every scalar it emits (issue #2421)', () => {
    for (const value of [...HOSTILE_SCALARS, ...PLAIN_SCALARS]) {
      it(`round-trips ${JSON.stringify(value)}`, () => {
        expect(parseYaml(toYaml(value))).toBe(value);
        expect(parseYaml(toYaml({ Key: value }))).toEqual({ Key: value });
        expect(parseYaml(toYaml([value]))).toEqual([value]);
        expect(parseYaml(toYaml({ [value]: 'v' }))).toEqual({ [value]: 'v' });
      });
    }

    // `yq` reads YAML 1.1, so assert under a 1.1 parser: the default 1.2 core parser does not
    // resolve `yes` / `on` / dates and would leave them untested.
    it('round-trips under a YAML 1.1 reader too, at every position (`yq` semantics)', () => {
      for (const value of [...HOSTILE_SCALARS, ...PLAIN_SCALARS]) {
        const opts = { schema: 'yaml-1.1' } as const;
        expect(parseYaml(toYaml(value), opts)).toBe(value);
        expect(parseYaml(toYaml({ Key: value }), opts)).toEqual({ Key: value });
        expect(parseYaml(toYaml([value]), opts)).toEqual([value]);
        expect(parseYaml(toYaml({ [value]: 'v' }), opts)).toEqual({ [value]: 'v' });
      }
    });

    it('leaves plain scalars unquoted, at every position', () => {
      for (const value of PLAIN_SCALARS) {
        expect(toYaml(value)).toBe(`${value}\n`);
        expect(toYaml({ Key: value })).toBe(`Key: ${value}\n`);
        expect(toYaml([value])).toBe(`- ${value}\n`);
        expect(toYaml({ [value]: 'v' })).toBe(`${value}: v\n`);
      }
    });
  });

  it('preserves scalar TYPES, in both directions', () => {
    expect(parseYaml(toYaml(42))).toBe(42);
    expect(parseYaml(toYaml('42'))).toBe('42');
    expect(parseYaml(toYaml(true))).toBe(true);
    expect(parseYaml(toYaml('true'))).toBe('true');
    expect(parseYaml(toYaml(null))).toBe(null);
    expect(parseYaml(toYaml('null'))).toBe('null');
    expect(toYaml(42)).toBe('42\n');
    expect(toYaml('42')).toBe('"42"\n');
  });

  it('renders a CloudFormation template so it parses back identically', () => {
    const template = {
      Resources: {
        Bucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {
            CorsConfiguration: {
              CorsRules: [{ AllowedHeaders: ['*'], AllowedMethods: ['GET'], AllowedOrigins: ['*'] }],
            },
            LifecycleConfiguration: { Rules: [{ ExpirationInDays: 90, Status: 'Enabled' }] },
          },
        },
      },
      Outputs: { BucketArn: { Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] } } },
    };

    const emitted = toYaml(template);

    expect(parseYaml(emitted)).toEqual(template);
    expect(emitted).toContain('- "*"');
    expect(emitted).toContain('Fn::GetAtt:');
    expect(emitted).not.toContain('!GetAtt');
  });

  it('never emits YAML anchors for a template holding one object twice', () => {
    const shared = { Ref: 'Bucket' };
    const emitted = toYaml({ Outputs: { A: { Value: shared }, B: { Value: shared } } });

    // Check the raw `&`/`*` (fixture has neither): an anchor regex depends on `anchorPrefix`, and
    // aliased YAML still parses deep-equal.
    expect(emitted).not.toContain('&');
    expect(emitted).not.toContain('*');
    expect(parseYaml(emitted)).toEqual({
      Outputs: { A: { Value: { Ref: 'Bucket' } }, B: { Value: { Ref: 'Bucket' } } },
    });
  });

  it('does not fold long values onto extra lines', () => {
    // The value must contain spaces: `yaml` folds only at a space, so a single long token never
    // tests `lineWidth`.
    const long = `Deny every action on ${'the resource '.repeat(30)}always`;

    expect(toYaml({ Description: long })).toBe(`Description: ${long}\n`);
  });

  it('omits an undefined object VALUE, matching JSON.stringify', () => {
    expect(toYaml({ a: undefined, b: 1 })).toBe('b: 1\n');
    expect(toYaml([undefined, 1])).toBe('- null\n- 1\n');
  });

  it('renders undefined as null', () => {
    expect(toYaml(undefined)).toBe('null\n');
    expect(toYaml(null)).toBe('null\n');
  });

  describe('output shape', () => {
    it('starts the document at column 0 (issue #2421 leading-newline contract)', () => {
      expect(toYaml({ Resources: { Bucket: { Type: 'AWS::S3::Bucket' } } })).toBe(
        'Resources:\n  Bucket:\n    Type: AWS::S3::Bucket\n'
      );
      expect(toYaml([{ id: 'StackA' }])).toBe('- id: StackA\n');
    });

    it('renders nested objects with two-space indentation', () => {
      expect(toYaml({ a: { b: { c: 'd' } } })).toBe('a:\n  b:\n    c: d\n');
    });

    it('renders arrays of records', () => {
      expect(
        toYaml([
          { id: 'StackA', name: 'StackA' },
          { id: 'StackB', name: 'StackB' },
        ])
      ).toBe('- id: StackA\n  name: StackA\n- id: StackB\n  name: StackB\n');
    });

    it('renders empty containers inline', () => {
      expect(toYaml([])).toBe('[]\n');
      expect(toYaml({})).toBe('{}\n');
      expect(toYaml({ id: 'StackA', dependencies: [] })).toBe('id: StackA\ndependencies: []\n');
      expect(toYaml({ name: 'X', tags: {} })).toBe('name: X\ntags: {}\n');
    });

    it('renders booleans and null unquoted', () => {
      expect(toYaml(true)).toBe('true\n');
      expect(toYaml(false)).toBe('false\n');
      expect(toYaml(null)).toBe('null\n');
    });
  });
});
