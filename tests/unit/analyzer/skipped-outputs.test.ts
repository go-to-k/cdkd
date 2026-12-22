import { describe, it, expect, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import {
  skippedOutputDigest,
  collectSkippedOutputs,
  skippedOutputsEqual,
  bindingSkippedOutputs,
  referencedLogicalIds,
} from '../../../src/analyzer/skipped-outputs.js';
import { resolveTemplateOutputs, computeOutputsDiff } from '../../../src/analyzer/outputs-diff.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const SECRET_REF = '{{resolve:secretsmanager:cdkd/db:SecretString:missing}}';

function base(): CloudFormationTemplate {
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Parameters: { Env: { Type: 'String', Default: 'dev' } },
    Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] } },
    Mappings: { Keys: { dev: { Field: 'missing' } } },
    Resources: { A: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } } },
    Outputs: {
      // No `Export` on purpose: a literal export name on a secret-bearing stack fails the preview
      // by itself, hiding what these cases measure.
      Leak: { Value: SECRET_REF },
      Other: { Value: 'plain' },
    },
  };
}

describe('skippedOutputDigest', () => {
  const reference = skippedOutputDigest(base(), 'Leak');

  it('is a 64-hex sha256, stable across calls and across object key order', () => {
    expect(reference).toMatch(/^[0-9a-f]{64}$/);
    expect(skippedOutputDigest(base(), 'Leak')).toBe(reference);
    const reversed = JSON.parse(
      JSON.stringify(base(), (_k, v: unknown) =>
        v !== null && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v as Record<string, unknown>).reverse())
          : v
      )
    ) as CloudFormationTemplate;
    expect(skippedOutputDigest(reversed, 'Leak')).toBe(reference);
  });

  it('does NOT move on a Resources edit or a sibling Output edit', () => {
    const resourceEdit = base();
    resourceEdit.Resources['A']!.Properties = { Value: 'y' };
    resourceEdit.Resources['B'] = { Type: 'AWS::SSM::Parameter', Properties: { Value: 'z' } };
    expect(skippedOutputDigest(resourceEdit, 'Leak')).toBe(reference);

    const siblingEdit = base();
    siblingEdit.Outputs!['Other'] = { Value: 'changed', Export: { Name: 'S:Other' } };
    siblingEdit.Outputs!['New'] = { Value: 'added' };
    expect(skippedOutputDigest(siblingEdit, 'Leak')).toBe(reference);
  });

  it.each<[string, (t: CloudFormationTemplate) => void]>([
    ['Value', (t) => (t.Outputs!['Leak']!.Value = SECRET_REF.replace('missing', 'password'))],
    ['Export added', (t) => (t.Outputs!['Leak']!.Export = { Name: 'S:Leak' })],
    ['Condition added', (t) => (t.Outputs!['Leak']!.Condition = 'IsProd')],
    ['Parameters default', (t) => (t.Parameters!['Env']!.Default = 'prod')],
    ['Conditions body', (t) => (t.Conditions!['IsProd'] = { 'Fn::Equals': ['a', 'a'] })],
    ['Mappings entry', (t) => (t.Mappings!['Keys'] = { dev: { Field: 'password' } })],
    ['Rules section added', (t) => (t.Rules = { R: { Assertions: [] } })],
  ])('moves when %s changes', (_label, mutate) => {
    const t = base();
    mutate(t);
    expect(skippedOutputDigest(t, 'Leak')).not.toBe(reference);
  });

  it('moves when an existing Export.Name is renamed or removed', () => {
    const exported = base();
    exported.Outputs!['Leak']!.Export = { Name: 'S:Leak' };
    const exportedDigest = skippedOutputDigest(exported, 'Leak');
    const renamed = base();
    renamed.Outputs!['Leak']!.Export = { Name: 'S:Renamed' };
    expect(skippedOutputDigest(renamed, 'Leak')).not.toBe(exportedDigest);
    expect(reference).not.toBe(exportedDigest);
  });

  it('keeps a NoEcho parameter DEFAULT out of the digest, while still hashing the rest of it', () => {
    const withSecretDefault = (def: string): CloudFormationTemplate => {
      const t = base();
      t.Parameters = { ...t.Parameters, DbPassword: { Type: 'String', NoEcho: true, Default: def } };
      return t;
    };
    expect(skippedOutputDigest(withSecretDefault('hunter2'), 'Leak')).toBe(
      skippedOutputDigest(withSecretDefault('correct-horse'), 'Leak')
    );
    const other = withSecretDefault('hunter2');
    (other.Parameters as unknown as Record<string, Record<string, unknown>>)['DbPassword']!['Type'] =
      'Number';
    expect(skippedOutputDigest(other, 'Leak')).not.toBe(
      skippedOutputDigest(withSecretDefault('hunter2'), 'Leak')
    );
    const noEchoOff = withSecretDefault('hunter2');
    (noEchoOff.Parameters as unknown as Record<string, Record<string, unknown>>)['DbPassword']![
      'NoEcho'
    ] = false;
    expect(skippedOutputDigest(noEchoOff, 'Leak')).not.toBe(
      skippedOutputDigest(withSecretDefault('hunter2'), 'Leak')
    );
    const plain = (def: string): CloudFormationTemplate => {
      const t = base();
      t.Parameters = { ...t.Parameters, Region: { Type: 'String', Default: def } };
      return t;
    };
    expect(skippedOutputDigest(plain('a'), 'Leak')).not.toBe(
      skippedOutputDigest(plain('b'), 'Leak')
    );
    const elsewhere = (def: string): CloudFormationTemplate => {
      const t = base();
      (t as unknown as Record<string, unknown>)['Metadata'] = {
        Looks: { Type: 'String', NoEcho: true, Default: def },
      };
      return t;
    };
    expect(skippedOutputDigest(elsewhere('a'), 'Leak')).not.toBe(
      skippedOutputDigest(elsewhere('b'), 'Leak')
    );
    const withAllowed = (allowed: string[]): CloudFormationTemplate => {
      const t = base();
      t.Parameters = {
        ...t.Parameters,
        DbPassword: { Type: 'String', NoEcho: true, Default: 'hunter2', AllowedValues: allowed },
      };
      return t;
    };
    expect(skippedOutputDigest(withAllowed(['a']), 'Leak')).not.toBe(
      skippedOutputDigest(withAllowed(['b']), 'Leak')
    );
    const handedIn = withSecretDefault('hunter2');
    const pristine = structuredClone(handedIn);
    skippedOutputDigest(handedIn, 'Leak');
    expect(handedIn).toEqual(pristine);
  });

  it('masks on its BOUNDARIES only: a declared NoEcho, a Default present, and the container guards each observable', () => {
    const withParam = (decl: unknown): CloudFormationTemplate => {
      const t = base();
      t.Parameters = { ...t.Parameters, P: decl as never };
      return t;
    };
    const withSection = (section: unknown): CloudFormationTemplate => {
      const t = base();
      (t as unknown as Record<string, unknown>)['Parameters'] = section;
      return t;
    };
    expect(skippedOutputDigest(withParam({ Type: 'String', NoEcho: 'true', Default: 'a' }), 'Leak')).toBe(
      skippedOutputDigest(withParam({ Type: 'String', NoEcho: 'true', Default: 'b' }), 'Leak')
    );
    expect(skippedOutputDigest(withParam({ Type: 'String', NoEcho: 'yes', Default: 'a' }), 'Leak')).not.toBe(
      skippedOutputDigest(withParam({ Type: 'String', NoEcho: 'yes', Default: 'b' }), 'Leak')
    );
    expect(skippedOutputDigest(withParam({ Type: 'String', NoEcho: true }), 'Leak')).not.toBe(
      skippedOutputDigest(withParam({ Type: 'String', NoEcho: true, Default: 'x' }), 'Leak')
    );
    expect(() => skippedOutputDigest(withParam(null), 'Leak')).not.toThrow();
    expect(() => skippedOutputDigest(withParam(undefined), 'Leak')).not.toThrow();
    expect(skippedOutputDigest(withParam(undefined), 'Leak')).toBe(
      skippedOutputDigest(base(), 'Leak')
    );
    expect(() => skippedOutputDigest(withSection(null), 'Leak')).not.toThrow();
    expect(skippedOutputDigest(withSection(7), 'Leak')).not.toBe(
      skippedOutputDigest(withSection({}), 'Leak')
    );
    const decl = { Type: 'String', Default: 'kept' };
    expect(skippedOutputDigest(withSection([decl]), 'Leak')).not.toBe(
      skippedOutputDigest(withSection({ '0': decl }), 'Leak')
    );
  });

  it('keeps a parameter literally named `__proto__` beside a masked one (the accumulator is null-prototype)', () => {
    // Injected as parsed text: `__proto__` in an object literal sets the prototype instead of
    // defining a key.
    const withProto = (protoDefault: string): CloudFormationTemplate => {
      const t = base();
      const json = JSON.parse(
        `{"__proto__":{"Type":"String","Default":"${protoDefault}"},"Secret":{"Type":"String","NoEcho":true,"Default":"hunter2"}}`
      ) as Record<string, unknown>;
      expect(Object.keys(json)).toEqual(['__proto__', 'Secret']);
      t.Parameters = json as never;
      return t;
    };
    expect(skippedOutputDigest(withProto('a'), 'Leak')).not.toBe(
      skippedOutputDigest(withProto('b'), 'Leak')
    );
  });

  it('sees a template key spelled `__proto__` (a Mappings entry) like any other key', () => {
    // Must be parsed from JSON so `__proto__` is a data key, not the prototype link.
    const withProto = JSON.parse(
      JSON.stringify(base()).replace('"Keys":', '"__proto__":')
    ) as CloudFormationTemplate;
    expect(Object.keys(withProto.Mappings!)).toEqual(['__proto__']);
    const before = skippedOutputDigest(withProto, 'Leak');
    const repaired = JSON.parse(
      JSON.stringify(withProto).replace('"Field":"missing"', '"Field":"password"')
    ) as CloudFormationTemplate;
    expect(skippedOutputDigest(repaired, 'Leak')).not.toBe(before);
  });

  it('sees a TOP-LEVEL template section spelled `__proto__` like any other section', () => {
    // Injected as parsed text: `__proto__` in an object literal sets the prototype instead of
    // defining a key.
    const withProto = JSON.parse(
      JSON.stringify(base()).replace('{', '{"__proto__":{"Marker":"before"},')
    ) as CloudFormationTemplate;
    expect(Object.keys(withProto)).toContain('__proto__');
    const before = skippedOutputDigest(withProto, 'Leak');
    const changed = JSON.parse(
      JSON.stringify(withProto).replace('"Marker":"before"', '"Marker":"after"')
    ) as CloudFormationTemplate;
    expect(Object.keys(changed)).toContain('__proto__');
    expect(skippedOutputDigest(changed, 'Leak')).not.toBe(before);
  });

  it('keeps an array distinct from an object with the same index keys (arrays are positional, not re-keyed)', () => {
    const asArray = base();
    asArray.Outputs!['Leak']!.Value = { 'Fn::Join': ['', ['a', 'b']] };
    const asObject = base();
    asObject.Outputs!['Leak']!.Value = { 'Fn::Join': ['', { '0': 'a', '1': 'b' }] };
    expect(skippedOutputDigest(asArray, 'Leak')).not.toBe(skippedOutputDigest(asObject, 'Leak'));
    const reordered = base();
    reordered.Outputs!['Leak']!.Value = { 'Fn::Join': ['', ['b', 'a']] };
    expect(skippedOutputDigest(asArray, 'Leak')).not.toBe(skippedOutputDigest(reordered, 'Leak'));
  });

  it('is per key: two outputs of one template digest differently', () => {
    expect(skippedOutputDigest(base(), 'Other')).not.toBe(reference);
  });
});

describe('collectSkippedOutputs / skippedOutputsEqual', () => {
  it('records exactly the undefined-valued keys, with their digests; undefined when none', () => {
    const t = base();
    expect(collectSkippedOutputs(t, { Leak: 'v', Other: 'plain' })).toBeUndefined();
    expect(collectSkippedOutputs(t, {})).toBeUndefined();
    expect(collectSkippedOutputs(t, { Leak: undefined, Other: 'plain', 'S:Other': 'plain' })).toEqual(
      { Leak: skippedOutputDigest(t, 'Leak') }
    );
    expect(collectSkippedOutputs(t, { Leak: undefined, Other: undefined })).toEqual({
      Leak: skippedOutputDigest(t, 'Leak'),
      Other: skippedOutputDigest(t, 'Other'),
    });
    expect(collectSkippedOutputs(t, { Leak: null, Other: 'plain' })).toBeUndefined();
  });

  it('digests a `null` leaf without throwing, and distinctly from the leaf being absent', () => {
    const withNull = base();
    (withNull.Outputs!['Leak'] as unknown as Record<string, unknown>)['Description'] = null;
    expect(() => skippedOutputDigest(withNull, 'Leak')).not.toThrow();
    expect(skippedOutputDigest(withNull, 'Leak')).not.toBe(skippedOutputDigest(base(), 'Leak'));
  });

  it('compares key sets and digests, treating an EMPTY record as an absent one', () => {
    expect(skippedOutputsEqual(undefined, undefined)).toBe(true);
    expect(skippedOutputsEqual(undefined, {})).toBe(true);
    expect(skippedOutputsEqual({}, undefined)).toBe(true);
    expect(skippedOutputsEqual(null as unknown as Record<string, string>, {})).toBe(true);
    expect(skippedOutputsEqual({ Leak: 'a' }, null as unknown as Record<string, string>)).toBe(
      false
    );
    expect(skippedOutputsEqual({ Leak: 'a' }, { Leak: 'a' })).toBe(true);
    expect(skippedOutputsEqual({ Leak: 'a' }, { Leak: 'b' })).toBe(false);
    expect(skippedOutputsEqual({ Leak: 'a' }, { Leak: 'a', Other: 'c' })).toBe(false);
    expect(skippedOutputsEqual({ Leak: 'a', Other: 'c' }, { Leak: 'a' })).toBe(false);
    const inherited = Object.create({ Leak: 'a' }) as Record<string, string>;
    inherited['Other'] = 'z';
    expect(skippedOutputsEqual({ Leak: 'a' }, inherited)).toBe(false);
  });
});

describe('referencedLogicalIds', () => {
  it('collects Ref, both Fn::GetAtt spellings and Fn::Sub placeholders, at any depth', () => {
    expect([
      ...referencedLogicalIds({
        Value: {
          'Fn::Join': [
            '',
            [
              { Ref: 'ByRef' },
              { 'Fn::GetAtt': ['ByAttArray', 'Arn'] },
              { 'Fn::GetAtt': 'ByAttString.Arn' },
              { 'Fn::Sub': 'x${BySub}y${BySubAttr.Arn}z' },
            ],
          ],
        },
        Export: { Name: { 'Fn::Sub': ['${ByExportSub}', {}] } as unknown as string },
      }),
    ].sort()).toEqual([
      'ByAttArray',
      'ByAttString',
      'ByExportSub',
      'ByRef',
      'BySub',
      'BySubAttr',
    ]);
  });

  it('walks BOTH branches of an Fn::If, and does not read the condition NAME as a reference', () => {
    expect(
      [
        ...referencedLogicalIds({
          Value: {
            'Fn::Join': [
              '-',
              [
                {
                  'Fn::If': [
                    'IsProd',
                    { Ref: 'ThenRef' },
                    { 'Fn::If': ['IsDev', { 'Fn::GetAtt': ['ElseAtt', 'Arn'] }, { 'Fn::Sub': '${ElseSub}' }] },
                  ],
                },
              ],
            ],
          },
        }),
      ].sort()
    ).toEqual(['ElseAtt', 'ElseSub', 'ThenRef']);
  });

  it('drops pseudo parameters and the ${!Literal} escape, and answers empty for a literal', () => {
    expect([
      ...referencedLogicalIds({
        Value: { 'Fn::Sub': '${AWS::Region}-${!NotARef}-${Real}' },
      }),
    ]).toEqual(['Real']);
    expect([...referencedLogicalIds({ Value: { Ref: 'AWS::AccountId' } })]).toEqual([]);
    expect([...referencedLogicalIds({ Value: 'a literal' })]).toEqual([]);
    expect([...referencedLogicalIds(undefined)]).toEqual([]);
  });

  it("a two-argument Fn::Sub's OWN variables shadow the template, so they are not resource references", () => {
    expect([
      ...referencedLogicalIds({
        Value: {
          'Fn::Sub': [
            '{{resolve:secretsmanager:${Secret}:SecretString:missing}}-${Real}',
            { Secret: 'external-secret' },
          ],
        },
      }),
    ]).toEqual(['Real']);
    expect([
      ...referencedLogicalIds({
        Value: { 'Fn::Sub': ['${Secret}', { Secret: { Ref: 'RealSecret' } }] },
      }),
    ]).toEqual(['RealSecret']);
    expect([
      ...referencedLogicalIds({ Value: { 'Fn::Sub': ['${A.Arn}', { A: 'unused' }] } }),
    ]).toEqual(['A']);
    expect([
      ...referencedLogicalIds({ Value: { 'Fn::Sub': ['${A.Arn}', { 'A.Arn': 'external' }] } }),
    ]).toEqual([]);
    const inheritedVars = Object.create({ Shadowed: 'x' }) as Record<string, unknown>;
    expect([
      ...referencedLogicalIds({ Value: { 'Fn::Sub': ['${Shadowed}', inheritedVars] } }),
    ]).toEqual(['Shadowed']);
  });

  it('does NOT read a variable NAME as an intrinsic: a variable called `Ref` is a variable', () => {
    expect([
      ...referencedLogicalIds({
        Value: {
          'Fn::Sub': [
            '{{resolve:secretsmanager:${Ref}:SecretString:missing}}',
            { Ref: 'Unrelated' },
          ],
        },
      }),
    ]).toEqual([]);
    expect([
      ...referencedLogicalIds({
        Value: { 'Fn::Sub': ['${V}', { V: { 'Fn::GetAtt': ['RealRes', 'Arn'] } }] },
      }),
    ]).toEqual(['RealRes']);
  });


  it("walks a two-argument Fn::Sub's non-string template and any element past the map", () => {
    expect(
      [
        ...referencedLogicalIds({
          Value: {
            'Fn::Sub': [
              { 'Fn::Join': ['', ['x-', { Ref: 'InsideTheJoin' }]] },
              { V: 'literal' },
              { Ref: 'PastTheMap' },
            ],
          },
        }),
      ].sort()
    ).toEqual(['InsideTheJoin', 'PastTheMap']);
  });

  it('walks an Fn::Sub whose value is a plain OBJECT, the one shape that used to fall through', () => {
    expect([
      ...referencedLogicalIds({
        Value: { 'Fn::Sub': { Anything: { Ref: 'InsideTheObject' } } },
      } as unknown as Parameters<typeof referencedLogicalIds>[0]),
    ]).toEqual(['InsideTheObject']);
  });

  it('treats an empty name as no reference at all', () => {
    expect([...referencedLogicalIds({ Value: { Ref: '' } })]).toEqual([]);
    expect([...referencedLogicalIds({ Value: { 'Fn::Sub': '${}' } })]).toEqual([]);
  });

  it('walks a template whose leaves are null / malformed without throwing or inventing a name', () => {
    const entry = {
      Value: {
        'Fn::Join': [
          '',
          [
            null,
            { 'Fn::GetAtt': 'NoDotHere' },
            { Ref: { 'Fn::Sub': '${Nested}' } },
            { 'Fn::Sub': ['${Nested2}', null] },
          ],
        ],
      },
    } as unknown as Parameters<typeof referencedLogicalIds>[0];
    expect(() => referencedLogicalIds(entry)).not.toThrow();
    expect([...referencedLogicalIds(entry)].sort()).toEqual([
      'Nested',
      'Nested2',
      'NoDotHere',
    ]);
  });

  it('is a deliberate SUPERSET: a Ref to a template PARAMETER is collected too', () => {
    expect([...referencedLogicalIds({ Value: { Ref: 'Env' } })]).toEqual(['Env']);
  });
});

describe('bindingSkippedOutputs', () => {
  it('does not bind a key whose entry references a CHANGED logical id, and still binds the others', () => {
    const t = base();
    t.Outputs!['Leak'] = { Value: { 'Fn::GetAtt': ['MyRes', 'Arn'] } };
    const record = {
      Leak: skippedOutputDigest(t, 'Leak'),
      Other: skippedOutputDigest(t, 'Other'),
    };
    expect([...bindingSkippedOutputs(t, record, new Set(['MyRes']))]).toEqual(['Other']);
    expect([...bindingSkippedOutputs(t, record, new Set(['Unrelated']))].sort()).toEqual([
      'Leak',
      'Other',
    ]);
    expect([...bindingSkippedOutputs(t, record, new Set())].sort()).toEqual(['Leak', 'Other']);
    expect([...bindingSkippedOutputs(t, record)].sort()).toEqual(['Leak', 'Other']);
  });

  it('tolerates a hand-edited `null` record instead of throwing out of Object.entries', () => {
    expect(
      bindingSkippedOutputs(base(), null as unknown as Record<string, string>).size
    ).toBe(0);
  });

  it('keeps the keys whose recorded digest equals today\x27s, drops the rest, and answers empty for no record', () => {
    const t = base();
    const record = {
      Leak: skippedOutputDigest(t, 'Leak'),
      Other: 'not-the-digest',
      Gone: skippedOutputDigest(t, 'Gone'),
    };
    const repaired = base();
    repaired.Outputs!['Leak']!.Value = 'repaired';
    expect([...bindingSkippedOutputs(t, record)]).toEqual(['Leak']);
    expect([...bindingSkippedOutputs(repaired, record)]).toEqual([]);
    expect([...bindingSkippedOutputs(t, { Other: skippedOutputDigest(t, 'Other') })]).toEqual([
      'Other',
    ]);
    expect(bindingSkippedOutputs(t, undefined).size).toBe(0);
  });

  it('an INHERITED template output is not a declaration, and a template with no Outputs binds nothing', () => {
    const t = base();
    const record = { Leak: skippedOutputDigest(t, 'Leak') };
    const inheritedOutputs = base();
    inheritedOutputs.Outputs = Object.create({ Leak: t.Outputs!['Leak'] }) as NonNullable<
      CloudFormationTemplate['Outputs']
    >;
    expect([...bindingSkippedOutputs(inheritedOutputs, record)]).toEqual([]);
    const noOutputs = base();
    delete noOutputs.Outputs;
    expect([...bindingSkippedOutputs(noOutputs, record)]).toEqual([]);
  });

  it('a record for an undeclared key never binds, even against the template it was computed on', () => {
    const t = base();
    const record = { Gone: skippedOutputDigest(t, 'Gone') };
    expect([...bindingSkippedOutputs(t, record)]).toEqual([]);
  });
});

describe('resolveTemplateOutputs with binding skipped-output keys (issue #2740)', () => {
  const assembling = async (v: unknown): Promise<unknown> => v;

  async function diffRows(
    template: CloudFormationTemplate,
    stored: Record<string, unknown>,
    record: Record<string, string> | undefined
  ) {
    const binding = bindingSkippedOutputs(structuredClone(template), record);
    const resolved = await resolveTemplateOutputs(template, assembling, undefined, stored, binding);
    const rows = computeOutputsDiff(stored, resolved.outputs, resolved.exportNames);
    return { resolved, rows };
  }

  it('CONTROL: without a record the never-resolved output previews as a phantom ADD', async () => {
    const { resolved, rows } = await diffRows(base(), { Other: 'plain' }, undefined);
    expect(resolved.resolutionFailed).toBe(false);
    expect(rows.map((r) => [r.name, r.changeType])).toEqual([['Leak', 'ADD']]);
  });

  it('a binding record (key absent from state, digest unchanged) previews the key as ABSENT: no row, no failure flag', async () => {
    const t = base();
    const record = { Leak: skippedOutputDigest(t, 'Leak') };
    const { resolved, rows } = await diffRows(t, { Other: 'plain' }, record);
    expect(resolved.resolutionFailed).toBe(false);
    expect(resolved.failedKeys.size).toBe(0);
    expect(resolved.outputs).not.toHaveProperty('Leak');
    expect(rows).toEqual([]);
  });

  it('a binding record on an exported output previews the literal alias as absent too', async () => {
    const t = base();
    t.Outputs!['Leak']!.Export = { Name: 'S:Leak' };
    const record = { Leak: skippedOutputDigest(t, 'Leak') };
    const { resolved, rows } = await diffRows(t, { Other: 'plain' }, record);
    expect(resolved.resolutionFailed).toBe(false);
    expect(resolved.outputs).not.toHaveProperty('S:Leak');
    expect(resolved.exportNames.has('S:Leak')).toBe(false);
    expect(rows).toEqual([]);
  });

  it('the record does NOT bind when the digest moved: the repaired output is an ordinary ADD again', async () => {
    const t = base();
    const record = { Leak: skippedOutputDigest(t, 'Leak') };
    const repaired = base();
    repaired.Outputs!['Leak']!.Value = SECRET_REF.replace('missing', 'password');
    const { resolved, rows } = await diffRows(repaired, { Other: 'plain' }, record);
    expect(resolved.resolutionFailed).toBe(false);
    expect(rows.map((r) => [r.name, r.changeType])).toEqual([['Leak', 'ADD']]);
  });

  it('an INHERITED key on the stored bag does not count as "state holds the key"', async () => {
    const t = base();
    const record = { Leak: skippedOutputDigest(t, 'Leak') };
    const stored = Object.create({ Leak: 'inherited' }) as Record<string, unknown>;
    stored['Other'] = 'plain';
    const { resolved, rows } = await diffRows(t, stored, record);
    expect(resolved.outputs).not.toHaveProperty('Leak');
    expect(rows).toEqual([]);
  });

  it('the record does NOT bind when state holds the key: a later deploy resolved it', async () => {
    const t = base();
    const record = { Leak: skippedOutputDigest(t, 'Leak') };
    const stored = { Other: 'plain', Leak: 'was-resolved' };
    const { resolved, rows } = await diffRows(t, stored, record);
    expect(resolved.resolutionFailed).toBe(false);
    expect(rows.map((r) => [r.name, r.changeType])).toEqual([['Leak', 'MODIFY']]);
  });

  it('a record for a key today\x27s template no longer declares is inert', async () => {
    const t = base();
    const record = { Gone: skippedOutputDigest(t, 'Gone') };
    const { resolved, rows } = await diffRows(t, { Other: 'plain' }, record);
    expect(resolved.resolutionFailed).toBe(false);
    expect(rows.map((r) => [r.name, r.changeType])).toEqual([['Leak', 'ADD']]);
  });

  it('co-exists with a resolutionFailed raised by a DIFFERENT output: no row of its own, no extra failed key', async () => {
    const t = base();
    t.Outputs!['Pending'] = { Value: { 'Fn::GetAtt': ['NotYet', 'Arn'] } };
    const record = { Leak: skippedOutputDigest(t, 'Leak') };
    // Mock returns `undefined` for Fn::GetAtt (not identity) to model a provider that cannot
    // construct the attribute.
    const pending = async (v: unknown): Promise<unknown> =>
      v !== null && typeof v === 'object' && 'Fn::GetAtt' in (v as object) ? undefined : v;
    const binding = bindingSkippedOutputs(structuredClone(t), record);
    const resolved = await resolveTemplateOutputs(t, pending, undefined, { Other: 'plain' }, binding);
    expect(resolved.resolutionFailed).toBe(true);
    expect([...resolved.failedKeys]).toEqual(['Pending']);
    expect(resolved.outputs).not.toHaveProperty('Leak');
    expect(resolved.outputs).not.toHaveProperty('Pending');
  });

  it('un-binding a GetAtt-shaped record flips resolutionFailed and lands the key in failedKeys', async () => {
    const t = base();
    t.Outputs!['Leak'] = { Value: { 'Fn::GetAtt': ['MyRes', 'Arn'] } };
    t.Resources!['MyRes'] = { Type: 'AWS::SSM::Parameter', Properties: { Value: 'y' } };
    const record = { Leak: skippedOutputDigest(t, 'Leak') };
    const pending = async (v: unknown): Promise<unknown> =>
      v !== null && typeof v === 'object' && 'Fn::GetAtt' in (v as object) ? undefined : v;

    const bound = await resolveTemplateOutputs(
      t,
      pending,
      undefined,
      { Other: 'plain' },
      bindingSkippedOutputs(structuredClone(t), record, new Set())
    );
    expect(bound.resolutionFailed).toBe(false);
    expect([...bound.failedKeys]).toEqual([]);
    expect(bound.outputs).not.toHaveProperty('Leak');

    const unbound = await resolveTemplateOutputs(
      t,
      pending,
      undefined,
      { Other: 'plain' },
      bindingSkippedOutputs(structuredClone(t), record, new Set(['MyRes']))
    );
    expect(unbound.resolutionFailed).toBe(true);
    expect([...unbound.failedKeys]).toEqual(['Leak']);
    expect(unbound.outputs).not.toHaveProperty('Leak');
  });

  it('a binding record on one key leaves a sibling\x27s genuine change VISIBLE (the section is not suppressed)', async () => {
    const t = base();
    const record = { Leak: skippedOutputDigest(t, 'Leak') };
    const { resolved, rows } = await diffRows(t, { Other: 'old' }, record);
    expect(resolved.resolutionFailed).toBe(false);
    expect(rows.map((r) => [r.name, r.changeType])).toEqual([['Other', 'MODIFY']]);
  });
});
