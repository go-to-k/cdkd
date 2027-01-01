import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vite-plus/test';
import { inferCrossStackDepsByStack } from '../../../src/analyzer/cross-stack-deps.js';
import { declaredDependencies } from '../../../src/cli/stack-matcher.js';
import {
  dependenciesInPool,
  dependencyWalker,
  followedByRun,
} from '../../../src/cli/commands/deploy/dependency-closure.js';
import {
  expandDestroyTargetsDownstream,
  orderDestroyTargets,
  type DestroyTarget,
} from '../../../src/cli/commands/destroy/select-targets.js';
import { orderScrubTargets } from '../../../src/cli/commands/scrub/cross-stack-refusals.js';
import { AssemblyReader, type AssemblyStack } from '../../../src/synthesis/assembly-reader.js';
import {
  buildExportOwnerIndex,
  producerPublishesSecretExpression,
  producerTemplatesOf,
} from '../../../src/cli/commands/scrub/producer-expression.js';
import { CrossStackPreview } from '../../../src/analyzer/cross-stack-preview.js';
import type { ConsoleLogger } from '../../../src/utils/logger.js';

/**
 * Issue #9975: stacks can share a physical `stackName` in two Regions, so a declared dependency is
 * the stack the cloud assembly names by artifact id, whatever the names and Regions are. Every
 * layout is read from a manifest on disk, then each command's own selection or order is asked.
 */

const root = mkdtempSync(join(tmpdir(), 'cdkd-9975-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Declared {
  id: string;
  name: string;
  region: string | undefined;
  deps: string[];
}

let assemblies = 0;
function read(stacks: Declared[], staged: boolean): AssemblyStack[] {
  const outdir = join(root, String(assemblies++));
  const write = (dir: string): void => {
    mkdirSync(dir, { recursive: true });
    const artifacts: Record<string, unknown> = {};
    for (const { id, name, region, deps } of stacks) {
      writeFileSync(join(dir, `${id}.template.json`), JSON.stringify({ Resources: {} }));
      artifacts[id] = {
        type: 'aws:cloudformation:stack',
        environment: `aws://111122223333/${region ?? 'unknown-region'}`,
        properties: { templateFile: `${id}.template.json`, stackName: name },
        dependencies: deps,
      };
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: '48.0.0', artifacts }));
  };
  const reader = new AssemblyReader();
  if (!staged) {
    write(outdir);
  } else {
    // Two Stages holding the same artifact ids: an id alone does not name a stack.
    for (const stage of ['assembly-A', 'assembly-B']) write(join(outdir, stage));
    writeFileSync(
      join(outdir, 'manifest.json'),
      JSON.stringify({
        version: '48.0.0',
        artifacts: Object.fromEntries(
          ['A', 'B'].map((s) => [
            `assembly-${s}`,
            { type: 'cdk:cloud-assembly', properties: { directoryName: `assembly-${s}`, displayName: s } },
          ])
        ),
      })
    );
  }
  return reader.readAssembly(outdir, reader.readManifest(outdir)).stacks;
}

const IDS = ['One', 'Two', 'Three'] as const;
const REGIONS = ['us-east-1', 'us-west-2', undefined];
/** Acyclic edge sets over the three stacks, as consumer -> producers. */
const EDGES: Record<string, string[]>[] = [
  { Two: ['One'] },
  { One: ['Two'] },
  { Three: ['One'] },
  { Three: ['Two'] },
  { Two: ['One'], Three: ['Two'] },
  { Three: ['One'], One: ['Two'] },
  { Three: ['One', 'Two'] },
];

const LAYOUTS = EDGES.flatMap((edges) =>
  ['distinct', 'twoShared', 'allShared'].flatMap((names) =>
    REGIONS.flatMap((r1) =>
      REGIONS.flatMap((r2) =>
        REGIONS.flatMap((r3) =>
          [false, true].map((staged) => ({
            staged,
            edges,
            stacks: IDS.map((id, i) => ({
              id,
              name: names === 'allShared' || (names === 'twoShared' && i < 2) ? 'App' : id,
              region: [r1, r2, r3][i],
              deps: edges[id] ?? [],
            })),
          }))
        )
      )
    )
  )
);

/** The producers of `id` in the manifest, direct and through others. */
function upstream(edges: Record<string, string[]>, id: string): string[] {
  const direct = edges[id] ?? [];
  return [...new Set([...direct, ...direct.flatMap((d) => upstream(edges, d))])].sort();
}
const downstream = (edges: Record<string, string[]>, id: string): string[] =>
  IDS.filter((other) => upstream(edges, other).includes(id)).sort();

const key = (s: { stagePath?: string | undefined; artifactId: string }): string =>
  `${s.stagePath ?? ''}/${s.artifactId}`;
const inStageOf = (s: AssemblyStack, ids: string[]): string[] =>
  ids.map((id) => key({ stagePath: s.stagePath, artifactId: id })).sort();

const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as unknown as ConsoleLogger;

/** Every consumer comes before (destroy) or after (deploy, scrub) each of its producers. */
function expectOrder(
  order: string[],
  stacks: AssemblyStack[],
  edges: Record<string, string[]>,
  consumersFirst: boolean
): void {
  expect([...order].sort()).toEqual(stacks.map(key).sort());
  for (const stack of stacks) {
    for (const producer of inStageOf(stack, upstream(edges, stack.artifactId))) {
      const before = order.indexOf(key(stack)) < order.indexOf(producer);
      expect(before, `${key(stack)} vs ${producer} in ${order.join(', ')}`).toBe(consumersFirst);
    }
  }
}

describe('a declared dependency is the stack of that artifact id (#9975)', () => {
  it('covers shared and distinct names, every Region pair, and Stages', () => {
    expect(LAYOUTS).toHaveLength(EDGES.length * 3 * 27 * 2);
  });

  const all = LAYOUTS.map((layout) => ({ ...layout, read: read(layout.stacks, layout.staged) }));

  it('the reader and the lookup', () => {
    for (const { read: stacks, edges } of all) {
      for (const stack of stacks) {
        expect(declaredDependencies(stack, stacks).map(key).sort()).toEqual(
          inStageOf(stack, edges[stack.artifactId] ?? [])
        );
      }
    }
  });

  it('deploy adds the producers of a selected stack, and runs after them', () => {
    for (const { read: stacks, edges } of all) {
      const walk = dependencyWalker(stacks);
      const inferred = inferCrossStackDepsByStack(stacks);
      for (const stack of stacks) {
        const wanted = inStageOf(stack, upstream(edges, stack.artifactId));
        const run = walk([stack]);
        expect(run.slice(1).map(key).sort()).toEqual(wanted);
        const direct = inStageOf(stack, edges[stack.artifactId] ?? []);
        const after = dependenciesInPool(stack, inferred, run, stacks, new Set());
        expect([...after].map(key).sort()).toEqual(direct);
        // A producer left out of the run hands on what it depends on itself.
        const leftOut = new Set(stacks.filter((s) => direct.includes(key(s))));
        const pool = run.filter((s) => !leftOut.has(s));
        const past = dependenciesInPool(stack, inferred, pool, stacks, leftOut);
        expect([...past].map(key).sort()).toEqual(wanted.filter((k) => !direct.includes(k)));
      }
    }
  });

  it('destroy adds the stacks that depend on a selected one, and no other', () => {
    for (const { read: stacks, edges } of all) {
      for (const stack of stacks) {
        const { targets } = expandDestroyTargetsDownstream([stack], stacks, () => true);
        expect(targets.map((t) => key(t.synth as AssemblyStack)).sort()).toEqual(
          inStageOf(stack, downstream(edges, stack.artifactId))
        );
      }
    }
  });

  it('destroy runs every consumer first, and holds a producer whose consumer was kept', async () => {
    // Two stacks of one name and Region are refused before the order matters.
    const legal = all.filter(({ read: stacks }) => {
      const places = stacks.map((s) => `${s.stackName}@${s.region ?? 'eu-west-1'}`);
      return new Set(places).size === places.length;
    });
    expect(legal.length).toBeGreaterThan(80);
    for (const { read: stacks, edges } of legal) {
      for (const input of [stacks, [...stacks].reverse()]) {
        const targets: DestroyTarget[] = input.map((s) => ({ stackName: s.stackName, synth: s }));
        const ordered = await orderDestroyTargets(targets, stacks, async () => 'eu-west-1', logger);
        const synthOf = (t: DestroyTarget): AssemblyStack => t.synth as AssemblyStack;
        expectOrder(ordered.targets.map((t) => key(synthOf(t))), stacks, edges, true);
        for (const t of ordered.targets) {
          expect((ordered.dependentsOf.get(t) ?? []).map((d) => key(synthOf(d))).sort()).toEqual(
            inStageOf(synthOf(t), downstream(edges, synthOf(t).artifactId))
          );
        }
      }
    }
  });

  it('scrub runs every producer first', () => {
    for (const { read: stacks, edges } of all) {
      for (const input of [stacks, [...stacks].reverse()]) {
        expectOrder(orderScrubTargets(input).map(key), stacks, edges, false);
      }
    }
  });
});

describe('a stack is its name and its Region wherever a template or a declaration names one (#9975)', () => {
  const stack = (
    artifactId: string,
    stackName: string,
    region: string | undefined,
    extra: Partial<AssemblyStack> = {}
  ): AssemblyStack => ({
    artifactId,
    stackName,
    displayName: artifactId,
    template: { Resources: {} },
    dependencyNames: [],
    dependencyIds: [],
    ...(region !== undefined && { region }),
    ...extra,
  });
  const reading = (args: Record<string, unknown>): Pick<AssemblyStack, 'template'> => ({
    template: {
      Resources: {
        P: { Type: 'AWS::SSM::Parameter', Properties: { Value: { 'Fn::GetStackOutput': args } } },
      },
    },
  });

  it('tells nested Stages apart whose manifests record no display name', () => {
    const inner = (outer: string, id: string, deps: string[] = []): AssemblyStack =>
      stack(id, `${id}${outer}`, 'us-east-1', {
        stagePath: 'assembly-Inner',
        outerStagePaths: [outer],
        dependencyIds: deps,
      });
    const [pA, cA, pB, cB] = [
      inner('OuterA', 'P'),
      inner('OuterA', 'C', ['P']),
      inner('OuterB', 'P'),
      inner('OuterB', 'C', ['P']),
    ];
    const app = [pA, cA, pB, cB];
    expect(declaredDependencies(cB, app)).toEqual([pB]);
    const { targets } = expandDestroyTargetsDownstream([pA], app, () => true);
    expect(targets.map((t) => t.synth)).toEqual([cA]);
  });

  it('a read that names a Region takes the stack in it before a region-agnostic namesake', () => {
    const west = stack('West', 'Twin', 'us-west-2');
    const agnostic = stack('Any', 'Twin', undefined, { stagePath: 'S' });
    const args = { StackName: 'Twin', OutputName: 'O', Region: 'us-west-2' };
    const reader = stack('Reader', 'Reader', 'us-east-1', { stagePath: 'S', ...reading(args) });
    for (const app of [
      [west, agnostic, reader],
      [agnostic, west, reader],
    ]) {
      expect([...inferCrossStackDepsByStack(app).get(reader)!]).toEqual([west]);
    }
    expect([...inferCrossStackDepsByStack([agnostic, reader]).get(reader)!]).toEqual([agnostic]);
  });

  it.each([
    ['a region-agnostic reader', undefined, {}],
    ['a read of a computed Region', 'us-east-1', { Region: { Ref: 'TargetRegion' } }],
  ])('%s runs after every namesake, except one that depends on it', (_, region, extra) => {
    const args = { StackName: 'Twin', OutputName: 'O', ...extra };
    const reader = stack('Reader', 'Reader', region, { stagePath: 'S', ...reading(args) });
    const twins = [
      stack('West', 'Twin', 'us-west-2', { stagePath: 'S' }),
      stack('East', 'Twin', 'us-east-1'),
      stack('Any', 'Twin', undefined),
    ];
    for (const app of [[reader, ...twins], [...twins, reader]]) {
      expect(new Set(inferCrossStackDepsByStack(app).get(reader))).toEqual(new Set(twins));
      for (const dependent of twins) {
        const declared = (s: AssemblyStack) => (s === dependent ? [reader] : []);
        expect(new Set(inferCrossStackDepsByStack(app, { declared }).get(reader))).toEqual(
          new Set(twins.filter((t) => t !== dependent))
        );
      }
    }
  });

  const importing = (name: string) => ({
    Resources: { R: { Type: 'AWS::SNS::Topic', Properties: { TopicName: { 'Fn::ImportValue': name } } } },
  });
  const edgesOf = (
    apps: AssemblyStack[],
    running = apps,
    leftOut: AssemblyStack[] = []
  ): Record<string, string[]> => {
    const inferred = inferCrossStackDepsByStack(apps, {
      declared: (s) => declaredDependencies(s, apps),
      follows: followedByRun(running, new Set(leftOut)),
    });
    return Object.fromEntries(
      [...inferred].map(([s, producers]) => [s.artifactId, [...producers].map((p) => p.artifactId).sort()])
    );
  };
  const permutations = <T>(items: readonly T[]): T[][] =>
    items.length < 2
      ? [[...items]]
      : items.flatMap((x, i) => permutations(items.filter((_, j) => j !== i)).map((rest) => [x, ...rest]));

  it('a pinned reader that names no Region never waits for a namesake pinned elsewhere', async () => {
    const a = stack('A', 'A', 'us-east-1', reading({ StackName: 'B', OutputName: 'O' }));
    const bAny = stack('BAny', 'B', undefined);
    const bWest = stack(
      'BWest',
      'B',
      'us-west-2',
      reading({ StackName: 'A', OutputName: 'O', Region: 'us-east-1' })
    );
    for (const app of permutations([a, bAny, bWest])) {
      expect(edgesOf(app)).toEqual({ A: ['BAny'], BAny: [], BWest: ['A'] });
      const targets: DestroyTarget[] = app.map((t) => ({ stackName: t.stackName, synth: t }));
      const { targets: ordered } = await orderDestroyTargets(targets, app, async () => 'us-east-1', logger);
      expect(ordered.map((t) => t.synth!.artifactId)).toEqual(['BWest', 'A', 'BAny']);
    }
  });

  it('a possible namesake never displaces the region-agnostic one', () => {
    const aAny = stack('AAny', 'A', undefined, reading({ StackName: 'B', OutputName: 'O' }));
    const aWest = stack('AWest', 'A', 'us-west-2');
    const bAny = stack('BAny', 'B', undefined);
    const bWest = stack('BWest', 'B', 'us-west-2', { dependencyIds: ['D'] });
    const d = stack('D', 'D', undefined, reading({ StackName: 'A', OutputName: 'O' }));
    for (const app of permutations([aAny, aWest, bAny, bWest, d])) {
      const edges = edgesOf(app);
      expect(edges['AAny']).toEqual(['BAny']);
      expect(edges['D']).toContain('AAny');
    }
  });

  it.each([{ Ref: 'AWS::Region' }, { Ref: 'TargetRegion' }])(
    'a stack outside the run closes no cycle (Region %j)',
    (Region) => {
      const a = stack('A', 'A', 'us-east-1', reading({ StackName: 'B', OutputName: 'O', Region }));
      const bEast = stack('BEast', 'B', 'us-east-1', reading({ StackName: 'C', OutputName: 'O' }));
      const bWest = stack('BWest', 'B', 'us-west-2');
      const c = stack('C', 'C', 'us-east-1', { dependencyIds: ['A'] });
      for (const app of permutations([a, bEast, bWest, c])) {
        expect(edgesOf(app, [a, bEast])['A']).toContain('BEast');
      }
    }
  );

  it('a cycle the run follows through left-out stacks counts', () => {
    const a = stack(
      'A',
      'A',
      'us-east-1',
      reading({ StackName: 'B', OutputName: 'O', Region: { Ref: 'TargetRegion' } })
    );
    const bEast = stack('BEast', 'B', 'us-east-1');
    const bWest = stack('BWest', 'B', 'us-west-2', { dependencyIds: ['X'] });
    const x = stack('X', 'X', 'us-west-2', { dependencyIds: ['Y'] });
    const y = stack('Y', 'Y', 'us-west-2', { dependencyIds: ['A'] });
    for (const app of permutations([a, bEast, bWest, x, y])) {
      expect(edgesOf(app, [a, bEast, bWest], [x])['A']).toEqual(['BEast']);
    }
  });

  it('a region-agnostic namesake that reads the reader is not its producer', () => {
    for (const extra of [{}, { Region: 'us-east-1' }]) {
      const reader = stack('R', 'R', 'us-east-1', reading({ StackName: 'B', OutputName: 'O', ...extra }));
      const bWest = stack('BWest', 'B', 'us-west-2');
      const bAny = stack(
        'BAny',
        'B',
        undefined,
        reading({ StackName: 'R', OutputName: 'O', Region: 'us-east-1' })
      );
      for (const app of permutations([reader, bWest, bAny])) {
        expect(edgesOf(app)).toEqual({ R: [], BWest: [], BAny: ['R'] });
      }
    }
  });

  it('an import leaves out an exporter that depends on its reader', () => {
    const exporting = {
      template: { Resources: {}, Outputs: { O: { Value: 'v', Export: { Name: 'X' } } } },
    };
    const east = stack('East', 'Pair', 'us-east-1', { template: importing('X') });
    const west = stack('West', 'Pair', 'us-west-2', { ...exporting, dependencyIds: ['East'] });
    const local = stack('Local', 'Local', undefined, exporting);
    for (const app of permutations([east, west, local])) {
      expect(edgesOf(app)).toEqual({ East: ['Local'], West: [], Local: [] });
    }
  });

  it('a namesake in another Stage does not displace a read of the reader', () => {
    const primary = { stagePath: 'Primary' };
    const aEast = stack('AEast', 'A', 'us-east-1', {
      ...primary,
      ...reading({ StackName: 'B', OutputName: 'O' }),
    });
    const aWest = stack('AWest', 'A', 'us-west-2', primary);
    const bWest = stack('BWest', 'B', 'us-west-2', primary);
    const bAny = stack('BAny', 'B', undefined, {
      stagePath: 'Secondary',
      ...reading({ StackName: 'A', OutputName: 'O', Region: { Ref: 'TargetRegion' } }),
    });
    for (const app of permutations([aEast, aWest, bWest, bAny])) {
      const edges = edgesOf(app);
      expect(edges['AEast']).toEqual([]);
      expect(edges['BAny']).toContain('AEast');
    }
  });

  it('a declared dependency wins over a read the other way', () => {
    const east = stack('East', 'Pair', 'us-east-1', reading({ StackName: 'Pair', OutputName: 'O', Region: 'us-west-2' }));
    const west = stack('West', 'Pair', 'us-west-2', { dependencyIds: ['East'] });
    for (const app of permutations([east, west])) {
      expect(edgesOf(app)).toEqual({ East: [], West: [] });
    }
  });

  it('a Region written with Fn::Sub is the Region of a pinned stack', () => {
    const bWest = stack('BWest', 'B', 'us-west-2', {
      template: {
        Resources: reading({ StackName: 'A', OutputName: 'O', Region: { 'Fn::Sub': '${AWS::Region}' } }).template.Resources,
        Outputs: { O: { Value: 'v', Export: { Name: 'X' } } },
      },
    });
    const aEast = stack('AEast', 'A', 'us-east-1', { template: importing('X') });
    const aWest = stack('AWest', 'A', 'us-west-2');
    for (const app of permutations([bWest, aEast, aWest])) {
      expect(edgesOf(app)).toEqual({ BWest: ['AWest'], AEast: ['BWest'], AWest: [] });
    }
  });

  const pinned = (region: string) => ({
    Parameters: { TargetRegion: { Type: 'String', Default: region } },
  });
  it('a Region parameter stands for its Default first', () => {
    const b = reading({ StackName: 'A', OutputName: 'O', Region: { Ref: 'TargetRegion' } }).template;
    const bAny = stack('BAny', 'B', undefined, { template: { ...b, ...pinned('us-west-2') } });
    const aWest = stack('AWest', 'A', 'us-west-2');
    const other = { stagePath: 'Other' };
    const aEast = stack('AEast', 'A', 'us-east-1', {
      ...other,
      ...reading({ StackName: 'B', OutputName: 'O', Region: 'us-east-1' }),
    });
    const bWest = stack('BWest', 'B', 'us-west-2', other);
    for (const app of permutations([bAny, aWest, aEast, bWest])) {
      const edges = edgesOf(app);
      expect(edges['BAny']).toEqual(['AWest']);
      expect(edges['AEast']).toContain('BAny');
    }
  });

  it('an exporter in another Region comes before a namesake that is only possible', () => {
    const exporting = (extra: object) => ({
      Outputs: { O: { Value: 'v', Export: { Name: 'X' }, ...extra } },
    });
    const b = reading({ StackName: 'A', OutputName: 'O', Region: { Ref: 'TargetRegion' } }).template;
    const bWest = stack('BWest', 'B', 'us-west-2', {
      template: { ...b, ...pinned('us-west-2'), ...exporting({}) },
    });
    const aEast = stack('AEast', 'A', 'us-east-1', { template: importing('X') });
    const aWest = stack('AWest', 'A', 'us-west-2');
    const any = stack('Any', 'Any', undefined, {
      template: { Resources: {}, ...exporting({ Condition: 'Off' }) },
    });
    for (const app of permutations([bWest, aEast, aWest, any])) {
      expect(edgesOf(app)).toEqual({ BWest: ['AWest'], AEast: ['Any', 'BWest'], AWest: [], Any: [] });
    }
  });

  it.each(['US-EAST-1', { 'Fn::Sub': 'US-EAST-1' }])('reads Region %j as the deploy does', (Region) => {
    const a = stack('A', 'A', 'us-east-1', reading({ StackName: 'B', OutputName: 'O', Region }));
    expect(edgesOf([a, stack('B', 'B', 'us-east-1')])['A']).toEqual(['B']);
  });

  it.each(['an output', 'an update policy'])('a read of %s wins over one in a branch the deploy may not take', (place) => {
    const read = (StackName: string) => ({
      'Fn::GetStackOutput': { StackName, OutputName: 'O', Region: 'us-east-1' },
    });
    const a = stack('A', 'A', 'us-east-1', {
      template: {
        Resources: {
          R: { Type: 'AWS::SNS::Topic', Properties: { TopicName: { 'Fn::If': ['Off', read('B'), 'x'] } } },
        },
      },
    });
    const b = stack('B', 'B', 'us-east-1', {
      template:
        place === 'an output'
          ? { Resources: {}, Outputs: { O: { Value: read('A') } } }
          : {
              Resources: {
                R: {
                  Type: 'AWS::Lambda::Alias',
                  UpdatePolicy: { CodeDeployLambdaAliasUpdate: { ApplicationName: read('A') } },
                },
              },
            },
    });
    for (const app of permutations([a, b])) expect(edgesOf(app)).toEqual({ A: [], B: ['A'] });
  });

  it('an import keeps every exporter when none is in its Region', () => {
    const exporting = (extra: object) => ({
      template: { Resources: {}, Outputs: { O: { Value: 'v', Export: { Name: 'X' }, ...extra } } },
    });
    const reader = stack('R', 'R', 'us-east-1', { template: importing('X') });
    const west = stack('West', 'West', 'us-west-2', exporting({}));
    const any = stack('Any', 'Any', undefined, exporting({ Condition: 'Off' }));
    expect(edgesOf([reader, west, any])['R']).toEqual(['Any', 'West']);
  });

  it('scrub orders a certain read before a guessed one', () => {
    const a = stack(
      'A',
      'A',
      'us-east-1',
      reading({ StackName: 'B', OutputName: 'O', Region: { Ref: 'TargetRegion' } })
    );
    const bEast = stack('BEast', 'B', 'us-east-1');
    const c = stack('C', 'C', 'us-west-2', {
      dependencyIds: ['A'],
      template: { Resources: {}, Outputs: { O: { Value: 'v', Export: { Name: 'Subnet' } } } },
    });
    const bWest = stack('BWest', 'B', 'us-west-2', { template: importing('Subnet') });
    for (const app of permutations([a, bEast, c, bWest])) {
      expect(orderScrubTargets(app).map((t) => t.artifactId)).toEqual(['BEast', 'A', 'C', 'BWest']);
    }
  });

  it('destroy orders a certain read before a guessed one', async () => {
    const exporting = { template: { Resources: {}, Outputs: { O: { Value: 'v', Export: { Name: 'Subnet' } } } } };
    const guess = { StackName: 'B', OutputName: 'O', Region: { Ref: 'TargetRegion' } };
    const a = stack('A', 'A', 'us-east-1', reading(guess));
    const bEast = stack('BEast', 'B', 'us-east-1');
    const c = stack('C', 'C', 'us-west-2', { ...exporting, dependencyIds: ['A'] });
    const bWest = stack('BWest', 'B', 'us-west-2', {
      template: {
        Resources: { R: { Type: 'AWS::SNS::Topic', Properties: { TopicName: { 'Fn::ImportValue': 'Subnet' } } } },
      },
    });
    for (const app of [
      [a, bEast, bWest, c],
      [c, bWest, bEast, a],
    ]) {
      const targets: DestroyTarget[] = app.map((t) => ({ stackName: t.stackName, synth: t }));
      const { targets: ordered } = await orderDestroyTargets(targets, app, async () => 'us-east-1', logger);
      const order = ordered.map((t) => t.synth!.artifactId);
      expect(order.indexOf('BWest')).toBeLessThan(order.indexOf('C'));
      expect(order.indexOf('C')).toBeLessThan(order.indexOf('A'));
      expect(order.indexOf('A')).toBeLessThan(order.indexOf('BEast'));
    }
  });

  it('destroy keeps every declared order whatever the stacks read from each other', async () => {
    const ids = ['A', 'B', 'C', 'D'];
    const pairs = ids.flatMap((a) => ids.filter((b) => b !== a).map((b) => [a, b] as const));
    // Every choice of four acyclic declared dependencies; the reads are drawn from every ordered
    // pair.
    const declared = [['B', 'A'], ['C', 'A'], ['C', 'B'], ['D', 'B']] as const;
    for (let d = 1; d < 16; d++) {
      const deps = declared.filter((_, i) => d & (1 << i));
      for (let r = 0; r < 4096; r += 7) {
        const reads = pairs.filter((_, i) => r & (1 << i));
        const app = ids.map((id) =>
          stack(id, id, 'us-east-1', {
            dependencyIds: deps.filter(([from]) => from === id).map(([, to]) => to),
            template: {
              Resources: Object.fromEntries(
                reads
                  .filter(([from]) => from === id)
                  .map(([, to]) => [
                    `R${to}`,
                    {
                      Type: 'AWS::SSM::Parameter',
                      Properties: { Value: { 'Fn::GetStackOutput': { StackName: to, OutputName: 'O' } } },
                    },
                  ])
              ),
            },
          })
        );
        const targets: DestroyTarget[] = app.map((s) => ({ stackName: s.stackName, synth: s }));
        const { targets: ordered } = await orderDestroyTargets(targets, app, async () => 'us-east-1', logger);
        const order = ordered.map((t) => t.stackName);
        for (const [consumer, producer] of deps) {
          if (order.indexOf(consumer) > order.indexOf(producer)) {
            expect.fail(`${consumer} after ${producer}: ${order.join()} (declared ${d}, reads ${r})`);
          }
        }
      }
    }
  });

  it('destroy keeps the declared order when the producer also reads its consumer', async () => {
    const args = { StackName: 'Twin', OutputName: 'O', Region: 'us-west-2' };
    const producer = stack('P', 'Twin', 'us-east-1', reading(args));
    const consumer = stack('C', 'Twin', 'us-west-2', { dependencyIds: ['P'] });
    const app = [producer, consumer];
    const targets: DestroyTarget[] = app.map((s) => ({ stackName: s.stackName, synth: s }));
    const ordered = await orderDestroyTargets(targets, app, async () => 'us-east-1', logger);
    expect(ordered.targets.map((t) => t.synth)).toEqual([consumer, producer]);
  });

  it('diff sees a removed export only after the producer in that Region', () => {
    const preview = new CrossStackPreview();
    const removed = { kind: 'removed', producerStack: 'Twin' } as const;
    preview.record('us-east-1', 'Twin', { exports: new Map([['X', removed]]), outputs: new Map() });
    const after = (region: string) =>
      preview.seenAfter([{ region, stackName: 'Twin' }]).exportValue('us-east-1', 'X');
    expect(after('us-west-2')).toBeUndefined();
    expect(after('us-east-1')).toEqual(removed);
  });

  it('an unwalked nested stack of one Region keeps the removals of its namesake', () => {
    const preview = new CrossStackPreview();
    const removed = { kind: 'removed', producerStack: 'Twin' } as const;
    for (const region of ['us-east-1', 'us-west-2']) {
      preview.record(region, 'Twin', { exports: new Map([['X', removed]]), outputs: new Map() });
    }
    preview.dropRemovedExports('us-west-2', 'Twin', () => true);
    expect(preview.exportValue('us-east-1', 'X')).toEqual(removed);
    expect(preview.exportValue('us-west-2', 'X')).toBeUndefined();
  });

  it('scrub classifies a producer by the template of its Region', () => {
    const publishing = (value: unknown) => ({ template: { Resources: {}, Outputs: { O: { Value: value } } } });
    const secret = '{{resolve:secretsmanager:db:SecretString:password}}';
    const east = stack('East', 'Twin', 'us-east-1', publishing(secret));
    const west = stack('West', 'Twin', 'us-west-2', publishing('plain'));
    const hop = (stackName: string, region: string, read: Record<string, string>) =>
      stack(`${stackName}${region}`, stackName, region, publishing({ 'Fn::GetStackOutput': read }));
    const read = { StackName: 'Twin', OutputName: 'O' };
    const chain = [
      hop('OwnRegion', 'us-west-2', read),
      hop('East', 'us-west-2', { ...read, Region: 'us-east-1' }),
      hop('West', 'us-east-1', { ...read, Region: 'us-west-2' }),
    ];
    for (const app of [
      [east, west, ...chain],
      [west, east, ...chain],
    ]) {
      const templates = producerTemplatesOf(app);
      const verdict = (name: string, region: string) =>
        producerPublishesSecretExpression(templates, buildExportOwnerIndex(templates), name, 'O', region).kind;
      expect(verdict('Twin', 'us-east-1')).toBe('declared');
      expect(verdict('Twin', 'us-west-2')).toBe('no');
      expect(verdict('OwnRegion', 'us-west-2')).toBe('no');
      expect(verdict('East', 'us-west-2')).toBe('chained');
      expect(verdict('West', 'us-east-1')).toBe('no');
    }
  });

  it('scrub follows a re-export into the namesake, and a region-agnostic producer before a pinned one', () => {
    const publishing = (value: unknown, name?: string) => ({
      template: {
        Resources: {},
        Outputs: { O: { Value: value, ...(name !== undefined && { Export: { Name: name } }) } },
      },
    });
    const secret = '{{resolve:secretsmanager:db:SecretString:password}}';
    const verdictIn = (app: AssemblyStack[], name: string, region: string) => {
      const templates = producerTemplatesOf(app);
      return producerPublishesSecretExpression(templates, buildExportOwnerIndex(templates), name, 'O', region).kind;
    };
    const both = (app: AssemblyStack[], name: string, region: string) => {
      const kind = verdictIn(app, name, region);
      expect(verdictIn([...app].reverse(), name, region)).toBe(kind);
      return kind;
    };
    const toEast = { StackName: 'Twin', OutputName: 'O', Region: 'us-east-1' };
    const east = stack('East', 'Twin', 'us-east-1', publishing(secret));
    const west = stack('West', 'Twin', 'us-west-2', publishing({ 'Fn::GetStackOutput': toEast }));
    expect(both([east, west], 'Twin', 'us-west-2')).toBe('chained');

    const pinned = stack('Pinned', 'App', 'us-west-2', publishing(secret));
    const agnostic = stack('Agnostic', 'App', undefined, publishing('plain'));
    expect(both([pinned, agnostic], 'App', 'us-east-1')).toBe('no');
    expect(both([pinned, agnostic], 'App', 'us-west-2')).toBe('declared');

    // An import reads the Region of the stack that holds it.
    const qEast = stack('QEast', 'Q', 'us-east-1', publishing('plain', 'E'));
    const qWest = stack('QWest', 'Q', 'us-west-2', publishing(secret, 'E'));
    const importer = (region: string) =>
      stack(`P${region}`, `P${region}`, region, publishing({ 'Fn::ImportValue': 'E' }));
    const app = [qEast, qWest, importer('us-east-1'), importer('us-west-2')];
    expect(both(app, 'Pus-east-1', 'us-east-1')).toBe('no');
    expect(both(app, 'Pus-west-2', 'us-west-2')).toBe('chained');

    // With no exporter in its own Region, cdkd imports from another one.
    const silent = stack('QWest', 'Q', 'us-west-2');
    const exporter = stack('QEast', 'Q', 'us-east-1', publishing(secret, 'E'));
    expect(both([silent, exporter, importer('us-west-2')], 'Pus-west-2', 'us-west-2')).toBe('chained');

    // That exporter is read in its own Region, not its namesake's output of the same name.
    const sameOutput = stack('QWest', 'Q', 'us-west-2', {
      template: { Resources: {}, Outputs: { E: { Value: 'plain' } } },
    });
    expect(both([sameOutput, exporter, importer('us-west-2')], 'Pus-west-2', 'us-west-2')).toBe('chained');

    // A region-agnostic exporter beside a pinned namesake that exports nothing.
    const anywhere = stack('QAny', 'Q', undefined, publishing(secret, 'E'));
    expect(both([silent, anywhere, importer('us-west-2')], 'Pus-west-2', 'us-west-2')).toBe('chained');

    // Two stacks of different names export E, each in its own Region.
    const open = stack('Open', 'Open', 'us-east-1', publishing('plain', 'E'));
    const hidden = stack('Hidden', 'Hidden', 'us-west-2', publishing(secret, 'E'));
    const two = [open, hidden, importer('us-east-1'), importer('us-west-2')];
    expect(both(two, 'Pus-east-1', 'us-east-1')).toBe('no');
    expect(both(two, 'Pus-west-2', 'us-west-2')).toBe('chained');
  });
});
