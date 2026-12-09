/**
 * go-to-k/cdkd#7896: the registry scalar-type capture and its codegen. The
 * capture's rules are `extractPropertyTypes`' (tested with the SDK fixtures);
 * this pins the fold into a tree, which rows survive it, and that the
 * generated module is the committed capture rendered.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildSnapshot,
  scalarTypeTree,
  serializeSnapshot,
} from '../../../scripts/refresh-registry-scalar-types.ts';
import { collectScalarTypes } from '../../../scripts/gen-property-scalar-types.ts';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';

const schema = (typeName: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    typeName,
    handlers: { create: {} },
    definitions: {
      Rule: {
        type: 'object',
        properties: {
          Priority: { type: 'integer' },
          Weight: { type: 'number' },
          Label: { type: ['string', 'integer'] },
          Action: { $ref: '#/definitions/Action' },
        },
      },
      Action: { type: 'object', properties: { Multiplier: { type: 'string' } } },
    },
    properties: {
      Name: { type: 'string' },
      Enabled: { type: 'boolean' },
      Rules: { type: 'array', items: { $ref: '#/definitions/Rule' } },
      Ids: { type: 'array', items: { type: 'string' } },
      Tags: { type: 'object', additionalProperties: { type: 'string' } },
    },
    ...extra,
  });

describe('scalarTypeTree', () => {
  it('folds single-scalar rows into a tree, arrays under []', () => {
    expect(
      scalarTypeTree({
        Name: 'string',
        Rules: 'array',
        'Rules[]': 'object',
        'Rules[].Priority': 'integer',
        'Rules[].Label': 'integer|string',
        'Rules[].Action.Multiplier': 'string',
        'Grid[][]': 'number',
        Flag: 'boolean',
      })
    ).toEqual({
      Name: 's',
      Rules: { '[]': { Priority: 'i', Action: { Multiplier: 's' } } },
      Grid: { '[]': { '[]': 'n' } },
      Flag: 'b',
    });
  });
});

describe('buildSnapshot', () => {
  const many = (n: number): Map<string, string> =>
    new Map(Array.from({ length: n }, (_, i) => [`t${i}`, schema(`AWS::T::N${i}`)]));

  it('captures every handled type, a legacy one empty, and refuses a truncated bundle', () => {
    const entries = many(1500);
    entries.set('legacy', schema('AWS::Legacy::Thing', { handlers: undefined }));
    const snapshot = buildSnapshot(entries);
    expect(snapshot.types['AWS::T::N0']).toEqual({
      Name: 's',
      Enabled: 'b',
      Rules: { '[]': { Priority: 'i', Weight: 'n', Action: { Multiplier: 's' } } },
      Ids: { '[]': 's' },
    });
    expect(snapshot.types['AWS::Legacy::Thing']).toBeUndefined();
    expect(() => buildSnapshot(many(10))).toThrow(/refusing to write a truncated snapshot/);
  });

  it('takes a type from a fallback region only when us-east-1 lacks it', () => {
    const home = many(1500);
    const fallback = new Map([
      ['a', schema('AWS::T::N0', { properties: { Other: { type: 'integer' } } })],
      ['b', schema('AWS::Only::Elsewhere')],
    ]);
    const snapshot = buildSnapshot(home, [['us-west-2', fallback]]);
    expect(snapshot.types['AWS::T::N0']).toHaveProperty('Name', 's');
    expect(snapshot.types['AWS::Only::Elsewhere']).toHaveProperty('Name', 's');
    expect(JSON.parse(serializeSnapshot(snapshot)).types['AWS::Only::Elsewhere']).toEqual(
      snapshot.types['AWS::Only::Elsewhere']
    );
  });
});

describe('the generated module is the committed capture', () => {
  it('renders every captured type, unchanged', () => {
    const capture = JSON.parse(
      readFileSync(join(process.cwd(), 'tests/fixtures/cfn-registry-scalar-types.json'), 'utf8')
    ) as { types: Record<string, unknown> };
    const rows = collectScalarTypes(capture);
    expect(rows.length).toBeGreaterThan(1500);
    expect([...PROPERTY_SCALAR_TYPES.entries()]).toEqual(rows);
  });
});
