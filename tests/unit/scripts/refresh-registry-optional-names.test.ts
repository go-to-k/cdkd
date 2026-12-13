/**
 * go-to-k/cdkd#8095: the optional-name capture's refresh
 * (`scripts/refresh-registry-optional-names.ts`). Over a pinned sample of real
 * registry schemas, the script's rows must equal the rows the first, hand-run
 * capture recorded for those types (pinned beside them, so a refresh that
 * changes one of them reddens only the #8086 decisions, not this test). The
 * committed capture must also re-serialize byte for byte, so a refresh of an
 * unchanged bundle writes nothing.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildSnapshot,
  extractOptionalNames,
  GENERATED_NAME_DESCRIPTION,
  serializeSnapshot,
  type OptionalNameRow,
} from '../../../scripts/refresh-registry-optional-names.ts';

const committedText = readFileSync(
  join(process.cwd(), 'tests/fixtures/cfn-registry-optional-names.json'),
  'utf8'
);
const committed = JSON.parse(committedText) as {
  _about: string[];
  types: Record<string, OptionalNameRow[]>;
};
const sample = JSON.parse(
  readFileSync(join(process.cwd(), 'tests/unit/scripts/fixtures/registry-optional-names-sample.json'), 'utf8')
) as { expected: Record<string, OptionalNameRow[]>; schemas: Record<string, unknown> };

const schema = (typeName: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    typeName,
    properties: {
      BucketName: { type: 'string', pattern: '^[a-z][a-z0-9-]*$', maxLength: 63 },
      DisplayName: { type: 'string', description: 'Must begin with a letter.' },
      ResourceId: { type: 'string', description: 'Can only begin with a letter, such as Example.' },
      RoleName: { type: 'string' },
      KeyId: { type: 'string' },
      PolicyName: { $ref: '#/definitions/Name' },
      SizeId: { type: 'integer' },
      Description: { type: 'string' },
    },
    required: ['RoleName'],
    readOnlyProperties: ['/properties/KeyId'],
    ...extra,
  });

describe('extractOptionalNames', () => {
  it('keeps optional, writable, string *Name / *Identifier / *Id properties in schema order', () => {
    expect(extractOptionalNames(schema('AWS::X::Y'))).toEqual([
      { property: 'BucketName', pattern: '^[a-z][a-z0-9-]*$', maxLength: 63, letterFirstBySchema: true },
      { property: 'DisplayName', letterFirstBySchema: true },
      { property: 'ResourceId' },
      // A suffix name whose $ref does not resolve stays a row (#8241, fail closed).
      { property: 'PolicyName', signal: 'suffix' },
    ]);
  });

  it('reproduces the hand-run capture for every type of the pinned real-schema sample', () => {
    const types = Object.keys(sample.schemas);
    expect(types.length).toBeGreaterThanOrEqual(9);
    expect(Object.keys(sample.expected).sort()).toEqual([...types].sort());
    for (const type of types) {
      expect(extractOptionalNames(JSON.stringify(sample.schemas[type])), type).toEqual(sample.expected[type]);
    }
    // The sample reaches every arm of the selection: a pattern-only and a
    // description-only letter-first row, the "can only begin" non-requirement,
    // a row with neither, and a non-ASCII pattern the serializer escapes.
    const rows = types.flatMap((t) => sample.expected[t]!.map((r) => [t, r] as const));
    const find = (t: string, p: string) => rows.find(([type, r]) => type === t && r.property === p)?.[1];
    expect(find('AWS::Backup::ReportPlan', 'ReportPlanName')?.letterFirstBySchema).toBe(true);
    expect(find('AWS::DMS::Endpoint', 'EndpointIdentifier')).toEqual({
      property: 'EndpointIdentifier',
      letterFirstBySchema: true,
    });
    expect(find('AWS::DMS::ReplicationInstance', 'ResourceIdentifier')?.letterFirstBySchema).toBeUndefined();
    expect(find('AWS::DocDB::DBClusterParameterGroup', 'Name')?.letterFirstBySchema).toBeUndefined();
    expect(find('AWS::SCN::Instance', 'InstanceName')?.pattern).toMatch(/[^\x00-\x7f]/);
  });
});

describe('extractOptionalNames: rows outside the name suffix (#8241)', () => {
  const generated = "If you don't specify a name, AWS CloudFormation generates a unique physical ID.";
  const widened = JSON.stringify({
    typeName: 'AWS::X::Wide',
    definitions: {
      Name: { type: 'string', pattern: '^[a-z][a-z0-9]*$', maxLength: 32 },
      Rule: {
        type: 'object',
        properties: {
          Id: { type: 'string', description: "If you don't specify a value, AWS CloudFormation generates a random ID." },
          Label: { type: 'string', description: 'A label.' },
          Pinned: { type: 'string', description: generated },
          Gone: { type: 'string', description: generated },
        },
        required: ['Pinned'],
      },
      Config: { type: 'object', properties: { Rules: { type: 'array', items: { $ref: '#/definitions/Rule' } } } },
      Schedule: { type: 'object', properties: { ScheduleId: { type: 'string' } } },
      // A self-referencing definition: the walk reads it once and stops at the cycle.
      Node: {
        type: 'object',
        properties: { Child: { $ref: '#/definitions/Node' }, NodeId: { type: 'string', description: generated } },
      },
    },
    properties: {
      PolicyName: { $ref: '#/definitions/Name' },
      ArrayName: { type: ['string'] },
      Family: { type: 'string', description: generated },
      Alias: { type: 'string' },
      Label: { type: 'string' },
      Config: { $ref: '#/definitions/Config' },
      Required: { $ref: '#/definitions/Config' },
      Arn: { type: 'string' },
      Schedule: { $ref: '#/definitions/Schedule' },
      Tree: { $ref: '#/definitions/Node' },
      Pointer: { $ref: '#/properties/Arn' },
    },
    required: ['Required', 'Schedule'],
    primaryIdentifier: ['/properties/Alias', '/properties/Arn', '/properties/Schedule/ScheduleId'],
    readOnlyProperties: ['/properties/Arn', '/properties/Config/Rules/*/Gone', '/properties/Required/Rules/*/Gone'],
  });

  it('adds every signal, each with its own tag, after no suffix row', () => {
    expect(extractOptionalNames(widened)).toEqual([
      { property: 'PolicyName', pattern: '^[a-z][a-z0-9]*$', maxLength: 32, letterFirstBySchema: true, signal: 'suffix' },
      { property: 'ArrayName', signal: 'suffix' },
      { property: 'Family', signal: 'description' },
      { property: 'Alias', signal: 'primaryIdentifier' },
      // Nested: only a described member, never a required or read-only one; a required
      // top-level object is walked too.
      { property: 'Config/Rules/*/Id', signal: 'description' },
      { property: 'Required/Rules/*/Id', signal: 'description' },
      // A nested primary-identifier member, inside a required object.
      { property: 'Schedule/ScheduleId', signal: 'primaryIdentifier' },
      { property: 'Tree/NodeId', signal: 'description' },
    ]);
  });

  it('keeps a candidate whose $ref does not resolve (fail closed), and leaves a non-string out', () => {
    const rows = extractOptionalNames(
      JSON.stringify({
        typeName: 'AWS::X::Odd',
        properties: {
          RemoteName: { $ref: 'other.json#/Name' },
          LoopName: { $ref: '#/definitions/A' },
          CountId: { type: 'integer' },
          Other: { $ref: 'other.json#/Thing' },
          Described: { $ref: 'other.json#/Thing', description: 'If omitted, the service generates one.' },
        },
        definitions: { A: { $ref: '#/definitions/A' } },
      })
    );
    expect(rows).toEqual([
      { property: 'RemoteName', signal: 'suffix' },
      { property: 'LoopName', signal: 'suffix' },
      { property: 'Described', signal: 'description' },
    ]);
  });

  it.each([
    "If you don't specify a name, AWS CloudFormation generates a unique physical ID",
    'If omitted, CloudFormation generates a unique name.',
    "If a custom name isn't specified, MediaConnect generates a unique 12-character ID",
    'Either auto-generated by ElastiCache or user supplied.',
    'If you do not specify a name, one will be generated automatically.',
    'The identifier is generated when left out.',
    'If not specified, the CNAME is generated automatically by appending a random alphanumeric string.',
    'When omitted, the service generates a UUID.',
    "If you don't specify a name, one is generated for you.",
    'The value is system-generated if not provided.',
    'The component identifier of the resource, generated when DNS target resource is used.',
  ])('reads %j as a generated value', (text) => {
    expect(GENERATED_NAME_DESCRIPTION.test(text)).toBe(true);
  });

  it.each(['A name for the queue.', 'The name must begin with a letter.'])(
    'does not read %j as generated',
    (text) => {
      expect(GENERATED_NAME_DESCRIPTION.test(text)).toBe(false);
    }
  );
});

describe('buildSnapshot / serializeSnapshot', () => {
  const bundle = (): Map<string, string> => {
    const entries = new Map<string, string>();
    for (let i = 0; i < 1500; i++) entries.set(`t${i}`, schema(`AWS::T::N${String(i).padStart(4, '0')}`));
    entries.set('none', schema('AWS::No::Rows', { properties: { Description: { type: 'string' } } }));
    return entries;
  };

  it('keeps only types with a row, sorted, and refuses a truncated bundle', () => {
    const snapshot = buildSnapshot(bundle());
    expect(Object.keys(snapshot.types)).toHaveLength(1500);
    expect(snapshot.types['AWS::No::Rows']).toBeUndefined();
    expect(() => buildSnapshot(new Map([['a', schema('AWS::A::B')]]))).toThrow(/truncated/);
  });

  it('writes no capture date, so a refresh of an unchanged bundle is byte-identical', () => {
    const { _about } = buildSnapshot(bundle());
    expect(_about.join(' ')).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(committed._about).toEqual(_about);
  });

  it('re-serializes the committed capture byte for byte (sorted keys, one-space indent, \\u escapes)', () => {
    expect(serializeSnapshot(committed)).toBe(committedText);
  });
});
