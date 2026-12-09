/**
 * The closed-object parse shared by the schema snapshot and the live
 * confirmation of the nested undeclared-member pre-flight (issue #7944).
 *
 * The behaviors every case below varies: a path is listed only when EVERY
 * object that can sit there is a closed struct (`properties` +
 * `additionalProperties: false`, no `patternProperties`); maps, free-form
 * objects and open combinator arms open it, and a map's values are never
 * walked, since their keys are data.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  MAX_CLOSED_OBJECT_DEPTH,
  extractClosedObjectMembers,
} from '../../../src/provisioning/closed-object-members.js';

const str = { type: 'string' };
const closed = (props: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  properties: props,
});

describe('extractClosedObjectMembers', () => {
  it('lists a closed struct, through $ref and arrays, array-transparent', () => {
    const schema = {
      definitions: {
        Rec: closed({ Name: str, Alias: { $ref: '#/definitions/Alias' } }),
        Alias: closed({ DNSName: str }),
      },
      properties: {
        Records: { type: 'array', items: { $ref: '#/definitions/Rec' } },
        Top: str,
      },
    };
    expect(extractClosedObjectMembers(schema)).toEqual({
      Records: ['Alias', 'Name'],
      'Records.Alias': ['DNSName'],
    });
  });

  it('never lists a map, a pattern map, a free-form object or an open struct', () => {
    const schema = {
      properties: {
        MapOfStructs: { type: 'object', additionalProperties: closed({ Inner: str }) },
        PatternMap: { type: 'object', patternProperties: { '^.+$': str } },
        ClosedWithPattern: {
          type: 'object',
          additionalProperties: false,
          properties: { A: str },
          patternProperties: { '^x-': str },
        },
        FreeForm: { type: 'object' },
        OpenStruct: { type: 'object', properties: { A: str } },
        TrueStruct: { type: 'object', additionalProperties: true, properties: { A: str } },
        Env: closed({ Variables: { type: 'object', patternProperties: { '.*': str } } }),
      },
    };
    // A map's VALUE schema is never walked either: `MapOfStructs.Inner` is
    // absent although its value schema is closed.
    expect(extractClosedObjectMembers(schema)).toEqual({ Env: ['Variables'] });
  });

  it('an open occurrence at a path wins over a closed one; closed arms union', () => {
    const schema = {
      properties: {
        Mixed: { oneOf: [closed({ A: str }), { type: 'object', properties: { B: str } }] },
        Arms: { oneOf: [closed({ A: str }), closed({ B: str })] },
        ScalarOrStruct: { oneOf: [str, closed({ C: str })] },
      },
    };
    expect(extractClosedObjectMembers(schema)).toEqual({
      Arms: ['A', 'B'],
      ScalarOrStruct: ['C'],
    });
  });

  it('nothing at or below a path a map arm can fill is checked', () => {
    const schema = {
      properties: {
        Either: {
          oneOf: [
            closed({ X: closed({ Y: str }) }),
            { type: 'object', additionalProperties: { type: 'object' } },
          ],
        },
        Kept: closed({ Z: str }),
        // S3 `TargetObjectKeyFormat`: a typed object whose members come only
        // from closed arms is checked against their union, and below.
        ArmsOnly: {
          type: 'object',
          oneOf: [
            { additionalProperties: false, properties: { Simple: { type: 'object' } } },
            { additionalProperties: false, properties: { Part: closed({ Source: str }) } },
          ],
        },
      },
    };
    expect(extractClosedObjectMembers(schema)).toEqual({
      ArmsOnly: ['Part', 'Simple'],
      'ArmsOnly.Part': ['Source'],
      Kept: ['Z'],
    });
  });

  it('a definition two sibling paths share is listed at both', () => {
    const schema = {
      definitions: { T: closed({ M: str }) },
      // Below one parent, so both siblings share one walk's ancestry.
      properties: {
        Outer: closed({ A: { $ref: '#/definitions/T' }, B: { $ref: '#/definitions/T' } }),
      },
    };
    expect(extractClosedObjectMembers(schema)).toEqual({
      Outer: ['A', 'B'],
      'Outer.A': ['M'],
      'Outer.B': ['M'],
    });
  });

  it('an unfollowed reference or a key-free arm opens the path and everything below', () => {
    const schema = {
      definitions: {
        Node: closed({ Inner: { anyOf: [{ $ref: '#/definitions/Node' }, closed({ Z: str })] } }),
      },
      properties: {
        OtherPointer: { anyOf: [{ $ref: '#/properties/Kept' }, closed({ A: str })] },
        Missing: { anyOf: [{ $ref: '#/definitions/Nope' }, closed({ A: str })] },
        // The recursion stops at `Root.Inner`, whose other arm alone is not
        // the whole member list.
        Root: { $ref: '#/definitions/Node' },
        RequiredOnly: { type: 'object', oneOf: [closed({ A: str }), { required: ['B'] }] },
        // The node closes its own list, so a `required` arm adds no member.
        OwnClosed: { ...closed({ A: str, B: str }), oneOf: [{ required: ['A'] }, { required: ['B'] }] },
        Kept: closed({ K: str }),
      },
    };
    expect(extractClosedObjectMembers(schema)).toEqual({
      Kept: ['K'],
      OwnClosed: ['A', 'B'],
      Root: ['Inner'],
    });
  });

  it('a type list naming object is free-form; tuple items are walked', () => {
    const schema = {
      properties: {
        ObjectOrString: { type: ['object', 'string'], oneOf: [{ type: ['object', 'string'] }, closed({ A: str })] },
        Tuple: { type: 'array', items: [closed({ First: str }), str] },
      },
    };
    expect(extractClosedObjectMembers(schema)).toEqual({ Tuple: ['First'] });
    // The same type list reached through a reference, beside a closed arm.
    const viaRef = {
      definitions: { D: { type: ['object', 'string'] } },
      properties: { P: { anyOf: [{ $ref: '#/definitions/D' }, closed({ A: str })] } },
    };
    expect(extractClosedObjectMembers(viaRef)).toEqual({});
  });

  it('a recursive definition stops at its own ancestor, and depth is capped', () => {
    const schema = {
      definitions: { Node: closed({ Value: str, Child: { $ref: '#/definitions/Node' } }) },
      properties: { Root: { $ref: '#/definitions/Node' } },
    };
    expect(extractClosedObjectMembers(schema)).toEqual({ Root: ['Child', 'Value'] });

    let deep: Record<string, unknown> = closed({ Leaf: str });
    for (let i = 0; i < MAX_CLOSED_OBJECT_DEPTH + 3; i++) deep = closed({ N: deep });
    const paths = Object.keys(extractClosedObjectMembers({ properties: { D: deep } })!);
    expect(Math.max(...paths.map((p) => p.split('.').length))).toBe(MAX_CLOSED_OBJECT_DEPTH);
  });

  it('a schema without a properties object parses to undefined', () => {
    for (const schema of [undefined, null, 'x', [], {}, { properties: [] }]) {
      expect(extractClosedObjectMembers(schema)).toBeUndefined();
    }
  });
});
