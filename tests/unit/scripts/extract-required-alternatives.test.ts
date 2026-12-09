/**
 * The capture behind the member-alternatives coverage test (issue #7942):
 * `extractRequiredAlternatives` must record every `oneOf` / `anyOf` whose arms
 * each require members, at its path, and nothing that is a value-type union.
 */
import { describe, it, expect } from 'vite-plus/test';
import { extractRequiredAlternatives } from '../../../scripts/refresh-cfn-schemas.mjs';

describe('extractRequiredAlternatives', () => {
  it('captures nested, array-borne, top-level and multi-member alternatives, sorted', () => {
    const schema = JSON.stringify({
      oneOf: [{ required: ['ZoneName'] }, { required: ['ZoneId'] }],
      properties: {
        LaunchTemplate: { $ref: '#/definitions/Spec' },
        Indexes: { type: 'array', items: { $ref: '#/definitions/Index' } },
      },
      definitions: {
        Spec: {
          type: 'object',
          properties: { Id: { type: 'string' }, Name: { type: 'string' }, Version: { type: 'string' } },
          oneOf: [{ required: ['Version', 'Name'] }, { required: ['Id', 'Version'] }],
        },
        Index: {
          type: 'object',
          properties: { Warm: { $ref: '#/definitions/Warm' } },
        },
        Warm: { type: 'object', anyOf: [{ required: ['Write'] }, { required: ['Read'] }] },
      },
    });
    expect(extractRequiredAlternatives(schema)).toEqual({
      '#top': { kind: 'oneOf', arms: [['ZoneId'], ['ZoneName']] },
      'Indexes.Warm': { kind: 'anyOf', arms: [['Read'], ['Write']] },
      LaunchTemplate: {
        kind: 'oneOf',
        arms: [
          ['Id', 'Version'],
          ['Name', 'Version'],
        ],
      },
    });
  });

  it('skips a combinator none of whose arms requires anything (a value-type union)', () => {
    const schema = JSON.stringify({
      properties: {
        KeyId: { anyOf: [{ relationshipRef: { typeName: 'AWS::KMS::Key' } }, { type: 'string' }] },
        Shape: { oneOf: [{ type: 'array' }, { type: 'object' }] },
      },
    });
    expect(extractRequiredAlternatives(schema)).toEqual({});
  });

  it('refuses loudly a combinator mixing requiring and non-requiring arms', () => {
    const schema = JSON.stringify({
      properties: {
        KeyId: { anyOf: [{ relationshipRef: { typeName: 'AWS::KMS::Key' } }, { required: ['X'] }] },
      },
    });
    expect(() => extractRequiredAlternatives(schema)).toThrow(/KeyId.*mixes arms/);
  });

  it('refuses loudly oneOf and anyOf alternatives on one block', () => {
    const schema = JSON.stringify({
      properties: {
        Block: {
          oneOf: [{ required: ['A'] }, { required: ['B'] }],
          anyOf: [{ required: ['C'] }, { required: ['D'] }],
        },
      },
    });
    expect(() => extractRequiredAlternatives(schema)).toThrow(/'Block' carries two different/);
  });

  it("refuses loudly a node's own oneOf beside a different one on its $ref target", () => {
    const schema = JSON.stringify({
      properties: {
        Block: { $ref: '#/definitions/B', oneOf: [{ required: ['C'] }, { required: ['D'] }] },
      },
      definitions: { B: { type: 'object', oneOf: [{ required: ['A'] }, { required: ['B'] }] } },
    });
    expect(() => extractRequiredAlternatives(schema)).toThrow(/'Block' carries two different/);
  });

  it('captures a combinator inside an allOf member, and the properties an allOf member declares', () => {
    const schema = JSON.stringify({
      properties: {
        Block: {
          allOf: [
            { oneOf: [{ required: ['A'] }, { required: ['B'] }] },
            { properties: { Inner: { anyOf: [{ required: ['C'] }, { required: ['D'] }] } } },
          ],
        },
      },
    });
    expect(extractRequiredAlternatives(schema)).toEqual({
      Block: { kind: 'oneOf', arms: [['A'], ['B']] },
      'Block.Inner': { kind: 'anyOf', arms: [['C'], ['D']] },
    });
  });

  it('survives a recursive definition', () => {
    const schema = JSON.stringify({
      properties: { Node: { $ref: '#/definitions/Node' } },
      definitions: {
        Node: {
          type: 'object',
          properties: { Child: { $ref: '#/definitions/Node' } },
          oneOf: [{ required: ['A'] }, { required: ['B'] }],
        },
      },
    });
    expect(extractRequiredAlternatives(schema)).toEqual({
      Node: { kind: 'oneOf', arms: [['A'], ['B']] },
    });
  });
});
