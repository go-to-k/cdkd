/**
 * The capture (`extractNestedRequired` and its two siblings) and codegen
 * (`collectNestedRequired`) behind the nested `required` pre-flight (issues
 * #1802, #7953).
 *
 * Where a list is filed is the part that matters: `nestedRequired` holds only
 * what `properties` / `$ref` / `items` reach, a list reached through a
 * combinator goes to `combinatorNestedRequired` and one under an unreferenced
 * definition to `orphanNestedRequired`, which the pre-flight reads only for
 * measured paths. An arm's own list is never recorded: at the shared path it
 * would refuse a payload matching another arm.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  extractCombinatorNestedRequired,
  extractNestedRequired,
  extractOrphanNestedRequired,
} from '../../../scripts/refresh-cfn-schemas.mjs';
import {
  addMeasuredCombinators,
  collectNestedRequired,
  collectRefusedNestedRequired,
} from '../../../scripts/gen-nested-required.ts';

describe('addMeasuredCombinators', () => {
  const measured = {
    T: {
      combinators: {
        P: { required: ['X', 'Y'], refused: true },
        Q: { required: ['Z'], refused: false },
      },
    },
  };
  const registry = { T: { combinator: { P: ['Y', 'X'], Q: ['Z'] } } };

  it('fills a missing fixture only with measured refusals and preserves existing lists', () => {
    const fixtures: Parameters<typeof addMeasuredCombinators>[0] = [];
    addMeasuredCombinators(fixtures, measured, registry);
    expect(fixtures).toEqual([{ resourceType: 'T', combinatorNestedRequired: { P: ['Y', 'X'] } }]);
    const existing = [{ resourceType: 'T', combinatorNestedRequired: { P: ['X', 'Y'], R: ['A'] } }];
    addMeasuredCombinators(existing, measured, registry);
    expect(existing).toEqual([
      { resourceType: 'T', combinatorNestedRequired: { P: ['X', 'Y'], R: ['A'] } },
    ]);
  });

  it('rejects disappeared or changed required lists', () => {
    expect(() => addMeasuredCombinators([], measured, {})).toThrow('T P');
    expect(() => addMeasuredCombinators([], measured, { T: { combinator: { P: ['X'] } } })).toThrow(
      'T P'
    );
  });
});

describe('extractNestedRequired', () => {
  it('keys each nested required list by full dotted path, arrays transparent, $refs resolved', () => {
    const schema = JSON.stringify({
      required: ['Top'],
      properties: {
        Config: { $ref: '#/definitions/Config' },
        Items: { type: 'array', items: { $ref: '#/definitions/Item' } },
        Inline: {
          type: 'object',
          required: ['Name'],
          properties: { Name: { type: 'string' }, Deep: { $ref: '#/definitions/Item' } },
        },
        Scalar: { type: 'string' },
      },
      definitions: {
        Config: {
          type: 'object',
          required: ['Rollback', 'Enable'],
          properties: { Enable: {}, Rollback: {}, Sub: { $ref: '#/definitions/Item' } },
        },
        Item: { type: 'object', required: ['Key'], properties: { Key: {}, Value: {} } },
      },
    });
    expect(extractNestedRequired(schema)).toEqual({
      Config: ['Enable', 'Rollback'],
      'Config.Sub': ['Key'],
      Inline: ['Name'],
      'Inline.Deep': ['Key'],
      Items: ['Key'],
    });
  });

  it('records nothing from a combinator arm or a map value, and not the top-level list', () => {
    const schema = JSON.stringify({
      required: ['Top'],
      properties: {
        OneOf: { oneOf: [{ $ref: '#/definitions/A' }, { $ref: '#/definitions/B' }] },
        AnyOf: { anyOf: [{ $ref: '#/definitions/A' }] },
        AllOf: { allOf: [{ $ref: '#/definitions/A' }] },
        Map: { type: 'object', additionalProperties: { $ref: '#/definitions/A' } },
        Pattern: { type: 'object', patternProperties: { '.*': { $ref: '#/definitions/A' } } },
      },
      definitions: {
        A: { type: 'object', required: ['X'], properties: { X: {} } },
        B: { type: 'object', required: ['Y'], properties: { Y: {} } },
      },
    });
    expect(extractNestedRequired(schema)).toEqual({});
  });

  it('keeps the INTERSECTION when one path carries two lists, and drops an empty result', () => {
    const schema = JSON.stringify({
      properties: {
        Both: { $ref: '#/definitions/D', required: ['A', 'C'] },
        Disjoint: { $ref: '#/definitions/D', required: ['Z'] },
      },
      definitions: { D: { type: 'object', required: ['A', 'B'], properties: { A: {}, B: {} } } },
    });
    expect(extractNestedRequired(schema)).toEqual({ Both: ['A'] });
  });

  it('terminates on a self-referential definition', () => {
    const schema = JSON.stringify({
      properties: { Node: { $ref: '#/definitions/Node' } },
      definitions: {
        Node: { type: 'object', required: ['Id'], properties: { Id: {}, Child: { $ref: '#/definitions/Node' } } },
      },
    });
    expect(extractNestedRequired(schema)).toEqual({ Node: ['Id'] });
  });
});

describe('extractCombinatorNestedRequired (#7953)', () => {
  const armSchema = {
    properties: {
      Endpoint: { $ref: '#/definitions/Endpoint' },
      List: { type: 'array', items: { $ref: '#/definitions/Endpoint' } },
      RefArms: { oneOf: [{ $ref: '#/definitions/A' }, { $ref: '#/definitions/B' }] },
      Both: { allOf: [{ $ref: '#/definitions/A' }, { required: ['Z'], properties: { Z: {} } }] },
      Plain: { $ref: '#/definitions/A' },
      Map: { type: 'object', additionalProperties: { oneOf: [{ $ref: '#/definitions/A' }] } },
    },
    definitions: {
      // The Runtime PrivateEndpoint shape: each arm declares its own struct.
      Endpoint: {
        type: 'object',
        oneOf: [
          {
            type: 'object',
            properties: { Vpc: { $ref: '#/definitions/Vpc' } },
            required: ['Vpc'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: { Lattice: { type: 'object', required: ['Id'], properties: { Id: {} } } },
            required: ['Lattice'],
          },
        ],
      },
      Vpc: { type: 'object', required: ['SubnetIds', 'VpcId'], properties: { SubnetIds: {}, VpcId: {} } },
      A: {
        type: 'object',
        required: ['X'],
        properties: { X: {}, Inner: { $ref: '#/definitions/Vpc' } },
      },
      B: { type: 'object', required: ['Y'], properties: { Y: {} } },
    },
  };

  it("captures each arm-declared struct with its path, and never an arm's own list", () => {
    const schema = JSON.stringify(armSchema);
    expect(extractCombinatorNestedRequired(schema)).toEqual({
      'Endpoint.Lattice': ['Id'],
      'Endpoint.Vpc': ['SubnetIds', 'VpcId'],
      'List.Lattice': ['Id'],
      'List.Vpc': ['SubnetIds', 'VpcId'],
      // An arm that `$ref`s a definition: the definition's own list (X, Y) is
      // the alternative and stays out; its nested struct is captured.
      'RefArms.Inner': ['SubnetIds', 'VpcId'],
      // allOf members' own lists (X, Z) meet at one path and are INTERSECTED,
      // as any path reached twice: empty, so nothing (under-refuses, safe).
      'Both.Inner': ['SubnetIds', 'VpcId'],
    });
  });

  it('leaves nestedRequired exactly as the walk without combinators gives it', () => {
    const schema = JSON.stringify(armSchema);
    expect(extractNestedRequired(schema)).toEqual({
      Plain: ['X'],
      'Plain.Inner': ['SubnetIds', 'VpcId'],
    });
  });

  it('omits a path nestedRequired already holds', () => {
    const schema = JSON.stringify({
      properties: {
        P: {
          $ref: '#/definitions/Vpc',
          oneOf: [{ properties: { SubnetIds: {} } }],
          properties: { Sub: { $ref: '#/definitions/Vpc' } },
          anyOf: [{ properties: { Sub: { $ref: '#/definitions/Vpc' } } }],
        },
      },
      definitions: {
        Vpc: { type: 'object', required: ['SubnetIds'], properties: { SubnetIds: {} } },
      },
    });
    expect(extractNestedRequired(schema)).toEqual({ P: ['SubnetIds'], 'P.Sub': ['SubnetIds'] });
    expect(extractCombinatorNestedRequired(schema)).toEqual({});
  });

  it.each([
    ['not', { not: { required: ['A'] } }],
    ['if', { if: { required: ['A'] }, then: { required: ['B'] } }],
    ['dependentRequired', { dependentRequired: { A: ['B'] } }],
    ['dependentSchemas', { dependentSchemas: { A: { required: ['B'] } } }],
  ])('throws on a conditional it cannot model (%s), never skips it', (keyword, node) => {
    const schema = JSON.stringify({
      properties: { P: { oneOf: [{ properties: { S: { type: 'object', ...node } } }] } },
    });
    expect(() => extractCombinatorNestedRequired(schema)).toThrow(keyword);
    expect(() => extractNestedRequired(schema)).toThrow(keyword);
  });

  it('throws on a schema-form dependency and accepts the member-list form', () => {
    const schemaDep = JSON.stringify({
      properties: { P: { type: 'object', dependencies: { A: { required: ['B'] } } } },
    });
    expect(() => extractNestedRequired(schemaDep)).toThrow("schema dependency on 'A'");
    const memberDep = JSON.stringify({
      properties: {
        P: { type: 'object', required: ['C'], dependencies: { A: ['B'] }, properties: { C: {} } },
      },
    });
    expect(extractNestedRequired(memberDep)).toEqual({ P: ['C'] });
  });
  it.each([
    ['a single arm', { oneOf: [{ required: ['Blob'], properties: { Blob: {} } }] }],
    [
      'two arms sharing a member',
      {
        anyOf: [
          { required: ['A', 'B'], properties: { A: {}, B: {} } },
          { required: ['A', 'C'], properties: { A: {}, C: {} } },
        ],
      },
    ],
    ['a single $ref arm', { oneOf: [{ $ref: '#/definitions/Only' }] }],
    [
      "an arm's items",
      { oneOf: [{ type: 'array', items: { required: ['I'], properties: { I: {} } } }] },
    ],
    ['an allOf inside an arm', { oneOf: [{ allOf: [{ required: ['Q'], properties: { Q: {} } }] }] }],
  ])("never records an arm's own list at the shared path (%s)", (_label, node) => {
    const schema = JSON.stringify({
      properties: { P: { type: 'object', ...node } },
      definitions: { Only: { type: 'object', required: ['O'], properties: { O: {} } } },
    });
    expect(extractCombinatorNestedRequired(schema)).toEqual({});
    expect(extractNestedRequired(schema)).toEqual({});
  });

  it('keeps a member named like an Object.prototype key as an ordinary path', () => {
    const struct = { type: 'object', required: ['K'], properties: { K: {} } };
    const schema = JSON.stringify({
      properties: {
        constructor: struct,
        P: {
          properties: { constructor: struct },
          oneOf: [{ properties: { ['__proto__']: struct, constructor: struct } }],
        },
      },
    });
    const combinator = extractCombinatorNestedRequired(schema);
    expect(Object.keys(combinator)).toEqual(['P.__proto__']);
    expect(Object.hasOwn(combinator, 'P.__proto__')).toBe(true);
    expect(extractNestedRequired(schema)).toEqual({ constructor: ['K'], 'P.constructor': ['K'] });
  });
});

describe('extractOrphanNestedRequired (#7953)', () => {
  it('walks each unreferenced root definition as a property named after it', () => {
    const schema = JSON.stringify({
      properties: {
        Used: { $ref: '#/definitions/Used' },
        Map: { type: 'object', additionalProperties: { $ref: '#/definitions/MapValue' } },
        Arm: { oneOf: [{ $ref: '#/definitions/ArmValue' }] },
      },
      definitions: {
        Used: { type: 'object', required: ['U'], properties: { U: {} } },
        MapValue: { type: 'object', required: ['M'], properties: { M: {} } },
        ArmValue: { type: 'object', required: ['A'], properties: { A: {} } },
        // The Route53 GeoProximityLocation shape: an orphan whose own list is
        // only arm alternatives, holding a struct with a plain list.
        Geo: {
          type: 'object',
          oneOf: [{ required: ['Region'] }, { required: ['Coordinates'] }],
          properties: { Region: {}, Coordinates: { $ref: '#/definitions/Coordinates' } },
        },
        Coordinates: { type: 'object', required: ['Lat', 'Long'], properties: { Lat: {}, Long: {} } },
        // Reached only from another orphan: under that orphan, not a root.
        Deprecated: {
          type: 'object',
          required: ['Key'],
          properties: { Key: { $ref: '#/definitions/DeprecatedKey' } },
        },
        DeprecatedKey: { type: 'object', required: ['Name'], properties: { Name: {} } },
      },
    });
    expect(extractOrphanNestedRequired(schema)).toEqual({
      'Geo.Coordinates': ['Lat', 'Long'],
      Deprecated: ['Key'],
      'Deprecated.Key': ['Name'],
    });
  });

  it('roots orphans that reference only each other, and drops rows the direct table holds', () => {
    const schema = JSON.stringify({
      properties: { Rules: { type: 'array', items: { $ref: '#/definitions/Rule' } } },
      definitions: {
        Rule: { type: 'object', required: ['Name'], properties: { Name: {} } },
        // A dead definition named like the property: its rows repeat Rules'.
        Rules: { type: 'object', required: ['Name'], properties: { Name: {}, X: { $ref: '#/definitions/X' } } },
        X: { type: 'object', required: ['Id'], properties: { Id: {} } },
        A: { type: 'object', required: ['a'], properties: { a: {}, B: { $ref: '#/definitions/B' } } },
        B: { type: 'object', required: ['b'], properties: { b: {}, A: { $ref: '#/definitions/A' } } },
      },
    });
    expect(extractOrphanNestedRequired(schema)).toEqual({
      A: ['a'],
      'A.B': ['b'],
      'Rules.X': ['Id'],
    });
  });

  it('captures nothing when every definition is reached', () => {
    const schema = JSON.stringify({
      properties: { P: { $ref: '#/definitions/D' } },
      definitions: { D: { type: 'object', required: ['A'], properties: { A: {} } } },
    });
    expect(extractOrphanNestedRequired(schema)).toEqual({});
  });
});

describe('collectNestedRequired', () => {
  it('reads the named section only', () => {
    const fixtures = [
      {
        resourceType: 'AWS::A::T',
        nestedRequired: { P: ['a'] },
        combinatorNestedRequired: { Q: ['b'] },
        orphanNestedRequired: { R: ['c'] },
      },
    ];
    expect(collectNestedRequired(fixtures)).toEqual([['AWS::A::T', [['P', ['a']]]]]);
    expect(collectNestedRequired(fixtures, 'combinatorNestedRequired')).toEqual([
      ['AWS::A::T', [['Q', ['b']]]],
    ]);
    expect(collectNestedRequired(fixtures, 'orphanNestedRequired')).toEqual([
      ['AWS::A::T', [['R', ['c']]]],
    ]);
  });

  it('sorts types, paths and members, and skips fixtures without the section', () => {
    expect(
      collectNestedRequired([
        { resourceType: 'AWS::Z::T', nestedRequired: { 'B.C': ['y', 'x'], A: ['k'] } },
        { resourceType: 'AWS::A::T' },
        { resourceType: 'AWS::M::T', nestedRequired: { P: [] } },
        { nestedRequired: { P: ['q'] } },
        { resourceType: 'AWS::B::T', nestedRequired: { P: ['q'] } },
      ])
    ).toEqual([
      ['AWS::B::T', [['P', ['q']]]],
      [
        'AWS::Z::T',
        [
          ['A', ['k']],
          ['B.C', ['x', 'y']],
        ],
      ],
    ]);
  });
});

describe('collectRefusedNestedRequired (#8099)', () => {
  it('keeps refused members of the current list, only where the measured list is still current', () => {
    const snapshot = {
      types: {
        'AWS::Z::T': { A: ['K', 'V'], B: ['N'], C: ['M'] },
        'AWS::U::T': null,
        'AWS::Y::T': { A: ['K'] },
      },
    };
    const measured = {
      types: {
        'AWS::Z::T': {
          paths: {
            A: { required: ['V', 'K'], refused: ['V', 'K', 'NotListed'] },
            // The snapshot's list changed since: never gated.
            B: { required: ['N', 'Old'], refused: ['N'] },
            C: { required: ['M'], refused: [] },
            Gone: { required: ['G'], refused: ['G'] },
          },
        },
        'AWS::U::T': { unmodelled: true },
        'AWS::Y::T': { unrecognized: true },
      },
    };
    expect(collectRefusedNestedRequired(measured, snapshot)).toEqual([['AWS::Z::T', [['A', ['K', 'V']]]]]);
  });
});
