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
