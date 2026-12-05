/**
 * go-to-k/cdkd#7761: CloudFront returns a distribution's set-like lists in an
 * order of its own (`OriginCustomHeaders` in a varying one), so a positional
 * drift compare reported an unchanged distribution as drifted. Every list in
 * `DistributionConfig` is classified in `DISTRIBUTION_LIST_ORDER`; the
 * generated arms walk EVERY row: an `unordered` list is clean in each
 * permutation and drifted when an element changes, an `ordered` one drifts on
 * a reversal.
 */
import { describe, it, expect } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { PROPERTY_SHAPES } from '../../../src/provisioning/property-shape.generated.js';
import { CloudFrontDistributionProvider } from '../../../src/provisioning/providers/cloudfront-distribution-provider.js';
import { DISTRIBUTION_LIST_ORDER } from '../../../src/provisioning/providers/cloudfront-distribution/shared.js';

const TYPE = 'AWS::CloudFront::Distribution';
const provider = new CloudFrontDistributionProvider();
const unorderedPaths = provider.getDriftUnorderedPaths(TYPE);

const drift = (state: Record<string, unknown>, aws: Record<string, unknown>) =>
  calculateResourceDrift(state, aws, { unorderedPaths, resourceType: TYPE, unionWalkObjects: true });

/** `list` placed at `path` (`[]` = a one-element list around the rest). */
function at(path: string, list: unknown[]): Record<string, unknown> {
  const build = (segments: string[]): unknown => {
    if (segments.length === 0) return list;
    const [head, ...rest] = segments;
    if (head!.endsWith('[]')) return { [head!.slice(0, -2)]: [build(rest)] };
    return { [head!]: build(rest) };
  };
  return build(path.split('.')) as Record<string, unknown>;
}

const permutations = <T>(xs: T[]): T[][] =>
  xs.length <= 1
    ? [xs]
    : xs.flatMap((x, i) =>
        permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest])
      );

describe('DISTRIBUTION_LIST_ORDER covers every DistributionConfig list (#7761)', () => {
  const shape = JSON.parse(PROPERTY_SHAPES.get(TYPE)!) as Record<string, string>;
  const schemaLists = Object.keys(shape)
    .filter((p) => p.startsWith('DistributionConfig.') && shape[p] === 'array')
    .sort();

  it('the schema lists more than a handful (the population is real)', () => {
    expect(schemaLists.length).toBeGreaterThanOrEqual(30);
  });

  it('classifies every schema list, and only schema lists', () => {
    expect(Object.keys(DISTRIBUTION_LIST_ORDER).sort()).toEqual(schemaLists);
  });

  it('keeps the lists CloudFront acts on in order positional', () => {
    const ordered = Object.entries(DISTRIBUTION_LIST_ORDER)
      .filter(([, row]) => row.order === 'ordered')
      .map(([p]) => p);
    expect(ordered).toEqual([
      'DistributionConfig.CacheBehaviors',
      'DistributionConfig.OriginGroups.Items[].Members.Items',
    ]);
  });
});

describe('generated: every classified list (#7761)', () => {
  const strings = ['v-c', 'v-a', 'v-b'];
  const objects = [{ K: 'c' }, { K: 'a' }, { K: 'b' }];
  for (const [path, row] of Object.entries(DISTRIBUTION_LIST_ORDER)) {
    for (const [kind, base] of [
      ['strings', strings],
      ['objects', objects],
    ] as const) {
      const baseline = at(path, [...base]);
      if (row.order === 'unordered') {
        it(`${path} (${kind}): every permutation clean, a changed element drift`, () => {
          for (const p of permutations<unknown>([...base])) {
            expect(drift(baseline, at(path, p))).toEqual([]);
            const changed = [...p];
            changed[0] = kind === 'strings' ? 'v-z' : { K: 'z' };
            expect(drift(baseline, at(path, changed))).not.toEqual([]);
            expect(drift(baseline, at(path, p.slice(1)))).not.toEqual([]);
            expect(drift(baseline, at(path, [...p, p[0]]))).not.toEqual([]);
          }
        });
      } else {
        it(`${path} (${kind}): a reversal is drift`, () => {
          expect(drift(baseline, at(path, [...base].reverse()))).not.toEqual([]);
        });
      }
    }
  }
});

describe('the measured instance (#7761)', () => {
  const origin = (headers: Array<[string, string]>) => ({
    DistributionConfig: {
      Origins: [
        {
          Id: 'o1',
          DomainName: 'example.com',
          OriginCustomHeaders: headers.map(([HeaderName, HeaderValue]) => ({
            HeaderName,
            HeaderValue,
          })),
        },
      ],
    },
  });

  it('reads two origin headers in the other order as clean', () => {
    expect(
      drift(
        origin([
          ['X-A', 'a'],
          ['X-B', 'b'],
        ]),
        origin([
          ['X-B', 'b'],
          ['X-A', 'a'],
        ])
      )
    ).toEqual([]);
  });

  it('reports a changed header value, an added header and a removed one', () => {
    const base = origin([
      ['X-A', 'a'],
      ['X-B', 'b'],
    ]);
    expect(
      drift(
        base,
        origin([
          ['X-B', 'changed'],
          ['X-A', 'a'],
        ])
      )
    ).not.toEqual([]);
    expect(
      drift(
        base,
        origin([
          ['X-B', 'b'],
          ['X-A', 'a'],
          ['X-C', 'c'],
        ])
      )
    ).not.toEqual([]);
    expect(drift(base, origin([['X-B', 'b']]))).not.toEqual([]);
  });

  describe('two origins, each with several headers', () => {
    const origins = (rows: Array<[string, Array<[string, string]>]>) => ({
      DistributionConfig: {
        Origins: rows.map(([Id, headers]) => ({
          Id,
          DomainName: `${Id}.example.com`,
          OriginCustomHeaders: headers.map(([HeaderName, HeaderValue]) => ({
            HeaderName,
            HeaderValue,
          })),
        })),
      },
    });
    const o1: [string, Array<[string, string]>] = [
      'o1',
      [
        ['X-A', 'a1'],
        ['X-B', 'b1'],
      ],
    ];
    const o2: [string, Array<[string, string]>] = [
      'o2',
      [
        ['X-C', 'c2'],
        ['X-D', 'd2'],
      ],
    ];

    it('reads the origins and every origin\'s headers both reordered as clean', () => {
      const live = origins([
        [o2[0], [...o2[1]].reverse()],
        [o1[0], [...o1[1]].reverse()],
      ]);
      expect(drift(origins([o1, o2]), live)).toEqual([]);
    });

    it('reports header values swapped between the origins', () => {
      const swapped = origins([
        ['o1', [['X-A', 'a1'], ['X-B', 'd2']]],
        ['o2', [['X-C', 'c2'], ['X-D', 'b1']]],
      ]);
      expect(drift(origins([o1, o2]), swapped)).not.toEqual([]);
      // the same swap with the lists also reordered is still drift
      const swappedReordered = origins([
        ['o2', [['X-D', 'b1'], ['X-C', 'c2']]],
        ['o1', [['X-B', 'd2'], ['X-A', 'a1']]],
      ]);
      expect(drift(origins([o1, o2]), swappedReordered)).not.toEqual([]);
    });
  });

  it('keeps an origin group member order inside a reordered group list', () => {
    const groups = (members: string[][]) => ({
      DistributionConfig: {
        OriginGroups: {
          Quantity: members.length,
          Items: members.map((m, i) => ({
            Id: `g${i}`,
            Members: { Quantity: m.length, Items: m.map((OriginId) => ({ OriginId })) },
          })),
        },
      },
    });
    const flip = (v: ReturnType<typeof groups>) => {
      const items = [...v.DistributionConfig.OriginGroups.Items].reverse();
      return { DistributionConfig: { OriginGroups: { ...v.DistributionConfig.OriginGroups, Items: items } } };
    };
    const base = groups([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(drift(base, flip(base))).toEqual([]);
    expect(
      drift(
        base,
        groups([
          ['b', 'a'],
          ['c', 'd'],
        ])
      )
    ).not.toEqual([]);
  });
});
