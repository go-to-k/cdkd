import { describe, it, expect } from 'vite-plus/test';
import {
  canonicalizeIdArraysDeep,
  canonicalizeTagListsDeep,
  canonicalizeUnorderedArraysAtPaths,
  matchesPathPrefix,
  orderSignificantIdArrayPaths,
} from '../../../src/analyzer/drift-normalize.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

describe('canonicalizeTagListsDeep', () => {
  it('sorts a tag list by Key so a reorder canonicalizes equal', () => {
    const a = [
      { Key: 'env', Value: 'prod' },
      { Key: 'team', Value: 'core' },
    ];
    const b = [
      { Key: 'team', Value: 'core' },
      { Key: 'env', Value: 'prod' },
    ];
    expect(canonicalizeTagListsDeep(a)).toEqual(canonicalizeTagListsDeep(b));
  });

  it('breaks Key ties deterministically by stringified entry', () => {
    const a = [
      { Key: 'k', Value: 'b' },
      { Key: 'k', Value: 'a' },
    ];
    const b = [
      { Key: 'k', Value: 'a' },
      { Key: 'k', Value: 'b' },
    ];
    expect(canonicalizeTagListsDeep(a)).toEqual(canonicalizeTagListsDeep(b));
  });

  it('recurses into nested objects carrying tag lists', () => {
    const a = { Spec: { Tags: [{ Key: 'b', Value: '2' }, { Key: 'a', Value: '1' }] } };
    const b = { Spec: { Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }] } };
    expect(canonicalizeTagListsDeep(a)).toEqual(canonicalizeTagListsDeep(b));
  });

  it('leaves a non-tag object array order untouched', () => {
    const arr = [{ Name: 'b' }, { Name: 'a' }];
    expect(canonicalizeTagListsDeep(arr)).toEqual([{ Name: 'b' }, { Name: 'a' }]);
  });

  it('leaves a plain scalar array untouched', () => {
    const arr = ['z', 'a', 'm'];
    expect(canonicalizeTagListsDeep(arr)).toEqual(['z', 'a', 'm']);
  });

  it('passes scalars through unchanged', () => {
    expect(canonicalizeTagListsDeep('x')).toBe('x');
    expect(canonicalizeTagListsDeep(42)).toBe(42);
    expect(canonicalizeTagListsDeep(null)).toBe(null);
    expect(canonicalizeTagListsDeep(undefined)).toBe(undefined);
  });
});

describe('canonicalizeIdArraysDeep', () => {
  it('sorts an id-like array (subnet-*) so a reorder canonicalizes equal', () => {
    const a = ['subnet-0abc123def', 'subnet-0fed321cba'];
    const b = ['subnet-0fed321cba', 'subnet-0abc123def'];
    expect(canonicalizeIdArraysDeep(a)).toEqual([
      'subnet-0abc123def',
      'subnet-0fed321cba',
    ]);
    expect(canonicalizeIdArraysDeep(a)).toEqual(canonicalizeIdArraysDeep(b));
  });

  it('does NOT sort when an element has a non-hex suffix (not id-like)', () => {
    // ID_RE requires a hex-only suffix after the dash; 'subnet-9xyz...'
    // contains non-hex chars so the array is left in original order.
    const arr = ['subnet-0abc123def', 'subnet-9xyz987abc'];
    expect(canonicalizeIdArraysDeep(arr)).toEqual([
      'subnet-0abc123def',
      'subnet-9xyz987abc',
    ]);
  });

  it('sorts an ARN array', () => {
    const a = ['arn:aws:iam::111:role/b', 'arn:aws:iam::111:role/a'];
    const b = ['arn:aws:iam::111:role/a', 'arn:aws:iam::111:role/b'];
    expect(canonicalizeIdArraysDeep(a)).toEqual([
      'arn:aws:iam::111:role/a',
      'arn:aws:iam::111:role/b',
    ]);
    expect(canonicalizeIdArraysDeep(a)).toEqual(canonicalizeIdArraysDeep(b));
  });

  it('recurses into nested objects carrying id arrays', () => {
    const a = { VpcConfig: { SubnetIds: ['subnet-bbb222', 'subnet-aaa111'] } };
    const b = { VpcConfig: { SubnetIds: ['subnet-aaa111', 'subnet-bbb222'] } };
    expect(canonicalizeIdArraysDeep(a)).toEqual(canonicalizeIdArraysDeep(b));
  });

  it('leaves a plain non-id scalar array order untouched', () => {
    const arr = ['us-east-1a', 'us-east-1b', 'us-east-1c'];
    expect(canonicalizeIdArraysDeep(arr)).toEqual(['us-east-1a', 'us-east-1b', 'us-east-1c']);
  });

  it('does not sort a single-element id array', () => {
    expect(canonicalizeIdArraysDeep(['subnet-aaa111'])).toEqual(['subnet-aaa111']);
  });

  it('does not sort a mixed id/non-id array', () => {
    const arr = ['subnet-aaa111', 'not-an-id'];
    expect(canonicalizeIdArraysDeep(arr)).toEqual(['subnet-aaa111', 'not-an-id']);
  });

  it('passes scalars through unchanged', () => {
    expect(canonicalizeIdArraysDeep('subnet-aaa111')).toBe('subnet-aaa111');
    expect(canonicalizeIdArraysDeep(7)).toBe(7);
    expect(canonicalizeIdArraysDeep(null)).toBe(null);
  });
});

describe('order-significant id/ARN lists (go-to-k/cdkd#6761)', () => {
  const layerA = 'arn:aws:lambda:us-east-1:123456789012:layer:zeta:3';
  const layerB = 'arn:aws:lambda:us-east-1:123456789012:layer:alpha:1';
  const subnets = ['subnet-bbb222', 'subnet-aaa111'];
  const fn = (layers: string[], subnetIds: string[] = subnets) => ({
    Layers: layers,
    VpcConfig: { SubnetIds: subnetIds },
  });

  it('declares Lambda Layers (and its image argv, #6852) and nothing for an unknown or absent type', () => {
    expect(orderSignificantIdArrayPaths('AWS::Lambda::Function')).toEqual([
      'Layers',
      'ImageConfig.Command',
      'ImageConfig.EntryPoint',
    ]);
    // The argv paths (#6852), spelled as the CloudFormation schema spells
    // them: a misspelled entry would match nothing and sort the list again.
    expect(orderSignificantIdArrayPaths('AWS::ECS::TaskDefinition')).toEqual([
      'ContainerDefinitions.Command',
      'ContainerDefinitions.EntryPoint',
      'ContainerDefinitions.HealthCheck.Command',
      'ContainerDefinitions.DnsServers[]',
      'ContainerDefinitions.DnsSearchDomains[]',
    ]);
    expect(orderSignificantIdArrayPaths('AWS::Batch::JobDefinition')).toEqual([
      'ContainerProperties.Command',
      'EcsProperties.TaskProperties.Containers.Command',
      'EksProperties.PodProperties.Containers.Command',
      'EksProperties.PodProperties.Containers.Args',
      'EksProperties.PodProperties.InitContainers.Command',
      'EksProperties.PodProperties.InitContainers.Args',
      'NodeProperties.NodeRangeProperties.Container.Command',
      'NodeProperties.NodeRangeProperties.EcsProperties.TaskProperties.Containers.Command',
      'NodeProperties.NodeRangeProperties.EksProperties.PodProperties.Containers.Command',
      'NodeProperties.NodeRangeProperties.EksProperties.PodProperties.Containers.Args',
      'NodeProperties.NodeRangeProperties.EksProperties.PodProperties.InitContainers.Command',
      'NodeProperties.NodeRangeProperties.EksProperties.PodProperties.InitContainers.Args',
      'RetryStrategy.EvaluateOnExit[]',
    ]);
    expect(orderSignificantIdArrayPaths('AWS::EMR::Step')).toEqual(['HadoopJarStep.Args']);
    expect(orderSignificantIdArrayPaths('AWS::EMR::Cluster')).toEqual([
      'Steps.HadoopJarStep.Args',
      'BootstrapActions.ScriptBootstrapAction.Args',
      'Applications.Args',
    ]);
    expect(orderSignificantIdArrayPaths('AWS::EC2::Instance')).toEqual([]);
    expect(orderSignificantIdArrayPaths('__proto__')).toEqual([]);
    expect(orderSignificantIdArrayPaths(undefined)).toEqual([]);
  });

  it('keeps a declared list in order and still sorts an undeclared one', () => {
    const out = canonicalizeIdArraysDeep(fn([layerA, layerB]), ['Layers']) as ReturnType<typeof fn>;
    expect(out.Layers).toEqual([layerA, layerB]);
    expect(out.VpcConfig.SubnetIds).toEqual(['subnet-aaa111', 'subnet-bbb222']);
  });

  it('reports reordered Lambda layers as drift', () => {
    const drift = calculateResourceDrift(fn([layerA, layerB]), fn([layerB, layerA]), {
      resourceType: 'AWS::Lambda::Function',
    });
    expect(drift.map((d) => d.path)).toEqual(['Layers']);
    // The recorded values are the live orders, so `--accept` writes AWS's order.
    expect(drift[0]!.stateValue).toEqual([layerA, layerB]);
    expect(drift[0]!.awsValue).toEqual([layerB, layerA]);
  });

  it('reads Lambda layers in the same order as clean', () => {
    expect(
      calculateResourceDrift(fn([layerA, layerB]), fn([layerA, layerB]), {
        resourceType: 'AWS::Lambda::Function',
      })
    ).toEqual([]);
  });

  it('keeps another ARN list on the same function order-insensitive', () => {
    expect(
      calculateResourceDrift(fn([layerA, layerB]), fn([layerA, layerB], [...subnets].reverse()), {
        resourceType: 'AWS::Lambda::Function',
      })
    ).toEqual([]);
  });

  it('keeps a Layers-named ARN list on another type order-insensitive', () => {
    expect(
      calculateResourceDrift(fn([layerA, layerB]), fn([layerB, layerA]), {
        resourceType: 'AWS::Some::Other',
      })
    ).toEqual([]);
  });
});

describe('canonicalizeUnorderedArraysAtPaths', () => {
  it('sorts a plain-string array at a declared leaf path', () => {
    const v = { WindowsConfiguration: { Aliases: ['b.example.com', 'a.example.com'] } };
    expect(canonicalizeUnorderedArraysAtPaths(v, ['WindowsConfiguration.Aliases'])).toEqual({
      WindowsConfiguration: { Aliases: ['a.example.com', 'b.example.com'] },
    });
  });

  it('leaves a plain-string array at an undeclared path untouched', () => {
    const v = { Layers: ['z', 'a'] };
    expect(canonicalizeUnorderedArraysAtPaths(v, ['WindowsConfiguration.Aliases'])).toEqual({
      Layers: ['z', 'a'],
    });
  });

  it('treats a declared entry as a subtree prefix', () => {
    const v = {
      WindowsConfiguration: {
        SelfManagedActiveDirectoryConfiguration: { DnsIps: ['10.0.0.2', '10.0.0.1'] },
      },
    };
    expect(canonicalizeUnorderedArraysAtPaths(v, ['WindowsConfiguration'])).toEqual({
      WindowsConfiguration: {
        SelfManagedActiveDirectoryConfiguration: { DnsIps: ['10.0.0.1', '10.0.0.2'] },
      },
    });
  });

  it('sorts an object array at a declared path (issue #1620)', () => {
    const v = { P: [{ B: 2 }, { A: 1 }] };
    expect(canonicalizeUnorderedArraysAtPaths(v, ['P'])).toEqual({ P: [{ A: 1 }, { B: 2 }] });
  });

  it('sorts an object array independently of each element KEY order', () => {
    // The two sides carry the same two targets with their own keys emitted in
    // opposite orders. A raw JSON.stringify sort key would order them
    // differently and reintroduce the phantom drift this pass removes.
    const state = {
      Targets: [
        { Id: '10.0.0.2', Port: 80 },
        { Port: 80, Id: '10.0.0.1' },
      ],
    };
    const aws = {
      Targets: [
        { Port: 80, Id: '10.0.0.1' },
        { Id: '10.0.0.2', Port: 80 },
      ],
    };
    const a = canonicalizeUnorderedArraysAtPaths(state, ['Targets']) as {
      Targets: Array<Record<string, unknown>>;
    };
    const b = canonicalizeUnorderedArraysAtPaths(aws, ['Targets']) as {
      Targets: Array<Record<string, unknown>>;
    };
    expect(a.Targets.map((t) => t['Id'])).toEqual(['10.0.0.1', '10.0.0.2']);
    expect(b.Targets.map((t) => t['Id'])).toEqual(['10.0.0.1', '10.0.0.2']);
  });

  it('sorts an object array at a declared path only, not at an undeclared one', () => {
    const v = { P: [{ B: 2 }, { A: 1 }] };
    expect(canonicalizeUnorderedArraysAtPaths(v, ['Other'])).toEqual({ P: [{ B: 2 }, { A: 1 }] });
  });

  it('canonicalizes NESTED key order too, not just the top level', () => {
    // Discriminating fixture: the elements differ ONLY inside `Meta`, so the
    // ordering is decided by how the nested object serializes. A raw
    // (non-recursive) `JSON.stringify` sort key emits `{"Z":1,"A":1}` and puts
    // `{"B":1}` first; only a recursive canonicalization sorts the inner keys
    // to `{"A":1,"Z":1}` and puts that element first.
    //
    // The earlier version of this test used elements that also differed in a
    // leading `Id`, which decided the order before `Meta` was ever reached —
    // so it passed with a raw key and proved nothing (PR #1635 review).
    const v = { P: [{ Meta: { Z: 1, A: 1 } }, { Meta: { B: 1 } }] };
    const sorted = canonicalizeUnorderedArraysAtPaths(v, ['P']) as {
      P: Array<{ Meta: Record<string, unknown> }>;
    };
    expect(sorted.P.map((e) => Object.keys(e.Meta).sort().join(''))).toEqual(['AZ', 'B']);
  });

  it('sorts an object array containing a NESTED array element', () => {
    // Exercises canonicalJson's array branch, which is only reachable through
    // an array sitting INSIDE an element (the outer nested-array guard stops
    // the walk before an array-of-arrays ever reaches the sort).
    const v = { P: [{ Ids: ['b'] }, { Ids: ['a'] }] };
    const sorted = canonicalizeUnorderedArraysAtPaths(v, ['P']) as {
      P: Array<{ Ids: string[] }>;
    };
    expect(sorted.P.map((e) => e.Ids[0])).toEqual(['a', 'b']);
  });

  it('keys an undefined-valued member the same as an absent one', () => {
    // One comparison side arrives from a raw SDK response (absent member =
    // `undefined`), the other from JSON round-tripped state (member simply
    // gone). Without the undefined-skip they would key differently and the
    // same element would sort to two different positions.
    const fromSdk = { P: [{ Id: 'b', Port: undefined }, { Id: 'a' }] };
    const fromState = { P: [{ Id: 'b' }, { Id: 'a' }] };
    const a = canonicalizeUnorderedArraysAtPaths(fromSdk, ['P']) as {
      P: Array<{ Id: string }>;
    };
    const b = canonicalizeUnorderedArraysAtPaths(fromState, ['P']) as {
      P: Array<{ Id: string }>;
    };
    expect(a.P.map((e) => e.Id)).toEqual(['a', 'b']);
    expect(b.P.map((e) => e.Id)).toEqual(['a', 'b']);
  });

  it('does not sort a mixed-type array at a declared path', () => {
    const v = { P: ['b', 1] };
    expect(canonicalizeUnorderedArraysAtPaths(v, ['P'])).toEqual({ P: ['b', 1] });
  });

  it('does not sort an array mixing strings and objects at a declared path', () => {
    // Homogeneity is required for BOTH element shapes: a heterogeneous list has
    // no meaningful canonical order and the pass must leave it alone.
    const v = { P: ['b', { A: 1 }] };
    expect(canonicalizeUnorderedArraysAtPaths(v, ['P'])).toEqual({ P: ['b', { A: 1 }] });
  });

  it('does not sort an array containing a null element at a declared path', () => {
    // `typeof null === 'object'`, so an unguarded object test would sort here
    // and throw or mis-order on the null.
    const v = { P: [{ B: 2 }, null] };
    expect(canonicalizeUnorderedArraysAtPaths(v, ['P'])).toEqual({ P: [{ B: 2 }, null] });
  });

  it('leaves an empty array at a declared path unchanged', () => {
    expect(canonicalizeUnorderedArraysAtPaths({ P: [] }, ['P'])).toEqual({ P: [] });
  });

  it('does not sort an array sitting at a PREFIX of a declared path', () => {
    // 'A.B' is a prefix of the declared 'A.B.C' but is not itself declared:
    // neither exact-equal nor `<entry>.`-prefixed, so it must be left alone.
    const v = { A: { B: ['z', 'a'] } };
    expect(canonicalizeUnorderedArraysAtPaths(v, ['A.B.C'])).toEqual({ A: { B: ['z', 'a'] } });
  });

  it('does not sort the inner lists of an array-of-arrays at a declared path', () => {
    // Array elements inherit the parent path, so without the nested-array
    // guard the INNER lists would be sorted even though the outer array's
    // elements are not plain strings.
    const v = { P: [['b', 'a'], ['d', 'c']] };
    expect(canonicalizeUnorderedArraysAtPaths(v, ['P'])).toEqual({
      P: [['b', 'a'], ['d', 'c']],
    });
  });

  it('is a no-op when no paths are declared', () => {
    const v = { WindowsConfiguration: { Aliases: ['b', 'a'] } };
    expect(canonicalizeUnorderedArraysAtPaths(v, [])).toBe(v);
  });

  it('sorts a declared array nested under an array element (elements inherit the parent path)', () => {
    const v = { Items: [{ Aliases: ['b', 'a'] }] };
    expect(canonicalizeUnorderedArraysAtPaths(v, ['Items.Aliases'])).toEqual({
      Items: [{ Aliases: ['a', 'b'] }],
    });
  });

  it('passes scalars through unchanged', () => {
    expect(canonicalizeUnorderedArraysAtPaths('x', ['P'])).toBe('x');
    expect(canonicalizeUnorderedArraysAtPaths(null, ['P'])).toBe(null);
  });
});

describe('matchesPathPrefix (shared by both provider-declared path lists)', () => {
  // This matcher is the single implementation behind getDriftUnknownPaths
  // (via isIgnoredPath) and getDriftUnorderedPaths. Both are documented as
  // reading the same way, so the rule is pinned here once.
  it('matches an exactly-equal path', () => {
    expect(matchesPathPrefix('Code', ['Code'])).toBe(true);
  });

  it('matches anything beneath a declared entry (every entry is a subtree)', () => {
    expect(matchesPathPrefix('Code.S3Bucket', ['Code'])).toBe(true);
    expect(matchesPathPrefix('A.B.C.D', ['A.B'])).toBe(true);
  });

  it('does not match a sibling that merely shares a string prefix', () => {
    expect(matchesPathPrefix('CodeSigningConfigArn', ['Code'])).toBe(false);
  });

  it('does not match a path that is only a PREFIX of a declared entry', () => {
    expect(matchesPathPrefix('A.B', ['A.B.C'])).toBe(false);
  });

  it('does not match against an empty entry list', () => {
    expect(matchesPathPrefix('Code', [])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Issue #1783: the LEAF-ONLY declaration form. Every entry used to be a
// SUBTREE claim, so an unordered OBJECT list whose elements contain an
// order-SIGNIFICANT array of their own could not be declared at all — the one
// available spelling sorted the inner array too and would HIDE a real change.
// ---------------------------------------------------------------------------
describe('matchesPathPrefix — leaf-only entries (issue #1783)', () => {
  it('matches the declared path itself', () => {
    expect(matchesPathPrefix('GlobalSecondaryIndexes', ['GlobalSecondaryIndexes[]'])).toBe(true);
  });

  it('does NOT match anything beneath it (the whole point)', () => {
    expect(matchesPathPrefix('GlobalSecondaryIndexes.KeySchema', ['GlobalSecondaryIndexes[]'])).toBe(
      false
    );
    expect(
      matchesPathPrefix('GlobalSecondaryIndexes.Projection.NonKeyAttributes', [
        'GlobalSecondaryIndexes[]',
      ])
    ).toBe(false);
  });

  it('leaves the plain subtree form untouched in the same list', () => {
    const entries = ['GlobalSecondaryIndexes[]', 'AttributeDefinitions'];
    expect(matchesPathPrefix('GlobalSecondaryIndexes', entries)).toBe(true);
    expect(matchesPathPrefix('GlobalSecondaryIndexes.KeySchema', entries)).toBe(false);
    // The sibling plain entry keeps subtree semantics.
    expect(matchesPathPrefix('AttributeDefinitions.Anything', entries)).toBe(true);
  });

  it('does not match a sibling sharing a string prefix', () => {
    expect(matchesPathPrefix('GlobalSecondaryIndexesArn', ['GlobalSecondaryIndexes[]'])).toBe(false);
  });

  it('ignores a bare `[]` entry rather than matching the root bag', () => {
    expect(matchesPathPrefix('', ['[]'])).toBe(false);
    expect(matchesPathPrefix('Anything', ['[]'])).toBe(false);
  });
});

describe('canonicalizeUnorderedArraysAtPaths — leaf-only entries (issue #1783)', () => {
  // The DynamoDB Table shape the form exists for: the index LIST is an
  // unordered set keyed by IndexName, while each index's KeySchema is
  // order-SIGNIFICANT (HASH before RANGE).
  const table = {
    GlobalSecondaryIndexes: [
      {
        IndexName: 'byStatus',
        KeySchema: [
          { AttributeName: 'status', KeyType: 'HASH' },
          { AttributeName: 'createdAt', KeyType: 'RANGE' },
        ],
      },
      {
        IndexName: 'byAuthor',
        KeySchema: [
          { AttributeName: 'author', KeyType: 'HASH' },
          { AttributeName: 'createdAt', KeyType: 'RANGE' },
        ],
      },
    ],
  };

  it('sorts the declared array without reordering arrays inside its elements', () => {
    const out = canonicalizeUnorderedArraysAtPaths(table, ['GlobalSecondaryIndexes[]']) as typeof table;

    // The index list IS sorted (byAuthor sorts before byStatus).
    expect(out.GlobalSecondaryIndexes.map((i) => i.IndexName)).toEqual(['byAuthor', 'byStatus']);
    // ... and every per-index KeySchema keeps HASH before RANGE.
    for (const index of out.GlobalSecondaryIndexes) {
      expect(index.KeySchema.map((k) => k.KeyType)).toEqual(['HASH', 'RANGE']);
    }
  });

  it('the SUBTREE form sorts the inner KeySchema too — the behavior #1783 could not accept', () => {
    // Negative control. `[{author,HASH},{createdAt,RANGE}]` canonical-sorts to
    // `[{createdAt,RANGE},{author,HASH}]`, i.e. RANGE first: a real key change
    // would compare equal to the correct schema.
    const out = canonicalizeUnorderedArraysAtPaths(table, ['GlobalSecondaryIndexes']) as typeof table;

    const keyTypes = out.GlobalSecondaryIndexes.map((i) => i.KeySchema.map((k) => k.KeyType));
    expect(keyTypes).not.toEqual([
      ['HASH', 'RANGE'],
      ['HASH', 'RANGE'],
    ]);
  });

  it('is a no-op at a path the leaf-only entry does not name', () => {
    const other = { Other: ['b', 'a'] };
    expect(canonicalizeUnorderedArraysAtPaths(other, ['GlobalSecondaryIndexes[]'])).toEqual(other);
  });
});

// Issue #3121: the three canonicalizers rebuilt every object node onto a `{}`
// literal, and they run on the COMPARISON copies of BOTH sides. Two
// consequences, each pinned per function (so a mutation at any one site is
// caught by its own case) and then through `calculateResourceDrift`, the one
// caller, whose chain runs all three:
//
//  1. an OWN `__proto__` key — what `JSON.parse` yields from `state.json` —
//     was ASSIGNED onto the literal, became the node's prototype and vanished
//     as a key on both sides, so a drift at that key was invisible;
//  2. a NON-PLAIN readback member (a `Date`, whose own enumerable keys are
//     `[]`) was flattened to `{}` before the comparator saw it.
//
// Assertions read JSON text or `Object.getOwnPropertyNames`, never an
// object-literal `{ __proto__: ... }` expectation: in a literal that key SETS
// the prototype, so such an expectation would encode the very bug.
describe('the canonicalizers keep an own __proto__ key and return a non-plain value by identity (#3121)', () => {
  /** The bag as `JSON.parse` yields it: `__proto__` is an OWN data property. */
  const protoBag = (): Record<string, unknown> =>
    JSON.parse('{"__proto__":{"polluted":"base"},"A":"a","Nested":{"__proto__":{"deep":1},"B":"b"}}');

  /** The fixture's own guard, so a case cannot pass on an input that never carried the key. */
  const assertOwnProto = (bag: unknown): void => {
    expect(Object.getOwnPropertyNames(bag as object)).toContain('__proto__');
    expect(Object.getPrototypeOf(bag)).toBe(Object.prototype);
  };

  const assertProtoKept = (out: unknown): void => {
    const names = Object.getOwnPropertyNames(out as object);
    expect(names).toContain('__proto__');
    expect(names).toContain('Nested');
    // The key is a KEY, not the prototype: the rebuilt node inherits nothing
    // from the polluted value, and the JSON round-trip carries it.
    expect((out as { polluted?: unknown }).polluted).toBeUndefined();
    expect(JSON.stringify(out)).toContain('"__proto__":{"polluted":"base"}');
    expect(JSON.stringify(out)).toContain('"__proto__":{"deep":1}');
    const nested = (out as Record<string, unknown>)['Nested'] as object;
    expect(Object.getOwnPropertyNames(nested)).toContain('__proto__');
  };

  it('canonicalizeTagListsDeep keeps a top-level AND a nested own __proto__ key', () => {
    const bag = protoBag();
    assertOwnProto(bag);
    assertProtoKept(canonicalizeTagListsDeep(bag));
  });

  it('canonicalizeIdArraysDeep keeps a top-level AND a nested own __proto__ key', () => {
    const bag = protoBag();
    assertOwnProto(bag);
    assertProtoKept(canonicalizeIdArraysDeep(bag));
  });

  it('canonicalizeUnorderedArraysAtPaths keeps a top-level AND a nested own __proto__ key', () => {
    const bag = protoBag();
    assertOwnProto(bag);
    // A non-empty path list, or the walk short-circuits by identity and the
    // object arm is never exercised.
    assertProtoKept(canonicalizeUnorderedArraysAtPaths(bag, ['Unrelated']));
  });

  it('each canonicalizer returns a Date member BY IDENTITY instead of flattening it to {}', () => {
    const when = new Date('2026-09-14T00:00:00.000Z');
    const bag = { Outer: { When: when }, Tags: [{ Key: 'k', Value: 'v' }] };
    for (const out of [
      canonicalizeTagListsDeep(bag),
      canonicalizeIdArraysDeep(bag),
      canonicalizeUnorderedArraysAtPaths(bag, ['Tags']),
    ]) {
      const outer = (out as Record<string, unknown>)['Outer'] as Record<string, unknown>;
      expect(outer['When']).toBe(when);
      // The plain container around it IS rebuilt (a fresh node), so the
      // identity return is scoped to the non-plain value, not the whole bag.
      expect(outer).not.toBe(bag.Outer);
    }
  });

  it('calculateResourceDrift reports a drift at a key literally named __proto__ (top-level and nested)', () => {
    // BOTH sides carry the key as an own key and DIFFER there and only there.
    const state = JSON.parse(
      '{"__proto__":{"polluted":"base"},"A":"a","Env":{"__proto__":{"deep":1},"B":"b"}}'
    ) as Record<string, unknown>;
    const aws = JSON.parse(
      '{"__proto__":{"polluted":"live"},"A":"a","Env":{"__proto__":{"deep":2},"B":"b"}}'
    ) as Record<string, unknown>;
    assertOwnProto(state);
    assertOwnProto(aws);

    // A declared unordered path, so the third canonicalizer's object arm is
    // on the chain too (with none it returns its input by identity and a
    // regression there would go unseen here).
    const drifts = calculateResourceDrift(state, aws, {
      unionWalkObjects: true,
      unorderedPaths: ['Unrelated'],
    });

    // The comparator descends into the object under the key, so the leaf
    // path carries the exotic segment in the middle.
    expect(drifts.map((d) => d.path).sort()).toEqual(['Env.__proto__.deep', '__proto__.polluted']);
    const top = drifts.find((d) => d.path === '__proto__.polluted')!;
    expect(top.stateValue).toBe('base');
    expect(top.awsValue).toBe('live');
  });

  it('calculateResourceDrift sees a Date readback as the Date, not as {} (the value --accept persists)', () => {
    const when = new Date('2026-09-14T00:00:00.000Z');
    const state = { Outer: { When: '2026-09-13T00:00:00.000Z' } };
    const aws = { Outer: { When: when } };

    const drifts = calculateResourceDrift(state, aws, { unorderedPaths: ['Unrelated'] });

    expect(drifts).toHaveLength(1);
    expect(drifts[0]!.path).toBe('Outer.When');
    // The SAME instance reaches the comparator's output — pre-fix this was a
    // fresh `{}`, which `--accept` then wrote into the baseline.
    expect(drifts[0]!.awsValue).toBe(when);
    expect(JSON.stringify(drifts[0]!.awsValue)).toBe('"2026-09-14T00:00:00.000Z"');
  });
});
