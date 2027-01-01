import { expect, it } from 'vite-plus/test';
import { inferCrossStackDepsByStack } from '../../../src/analyzer/cross-stack-deps.js';
import { declaredDependencies } from '../../../src/cli/stack-matcher.js';
import {
  dependenciesInPool,
  followedByRun,
} from '../../../src/cli/commands/deploy/dependency-closure.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

/**
 * Whatever the stacks read from each other, the order a deploy waits on has no cycle
 * and holds every declared dependency. Random apps, with a fixed seed.
 */

interface Stack {
  artifactId: string;
  stackName: string;
  region: string | undefined;
  stagePath: string | undefined;
  outerStagePaths: string[];
  dependencyIds: string[];
  template: CloudFormationTemplate;
}

let seed = 9975;
const rnd = (n: number): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
const pick = <T>(items: readonly T[]): T => items[rnd(items.length)]!;

function randomApp(): Stack[] {
  const app: Stack[] = [];
  for (let i = 3 + rnd(3); i > 0; i--) {
    const stackName = pick(['A', 'B', 'C']);
    const region = pick(['us-east-1', 'us-west-2', undefined]);
    if (app.some((s) => s.stackName === stackName && s.region === region)) continue;
    const reads: unknown[] = [];
    for (let k = rnd(3); k > 0; k--) {
      const Region = pick([undefined, 'us-east-1', 'us-west-2', { Ref: 'P' }, { Ref: 'AWS::Region' }]);
      reads.push({
        'Fn::GetStackOutput': { StackName: pick(['A', 'B', 'C']), OutputName: 'O', ...(Region && { Region }) },
      });
    }
    if (rnd(4) === 0) reads.push({ 'Fn::ImportValue': pick(['X', 'Y']) });
    const stagePath = pick([undefined, 'S']);
    app.push({
      artifactId: `s${i}`,
      stackName,
      region,
      stagePath,
      outerStagePaths: [],
      dependencyIds: app.filter((a) => a.stagePath === stagePath && rnd(4) === 0).map((a) => a.artifactId),
      template: {
        Resources: {
          R: {
            Type: 'AWS::SSM::Parameter',
            Properties: {
              Value: reads.map((read) => (rnd(5) === 0 ? { 'Fn::If': ['C', read, 'x'] } : read)),
            },
          },
        },
        Outputs: rnd(4) === 0 ? { O: { Value: 'v', Export: { Name: pick(['X', 'Y']) } } } : {},
      },
    });
  }
  return app.map((s) => ({ s, at: rnd(1000) })).sort((a, b) => a.at - b.at).map(({ s }) => s);
}

/** A stack that waits for itself through others, if any. */
function waitsForItself(waits: Map<Stack, Set<Stack>>): Stack | undefined {
  return [...waits.keys()].find((start) => {
    const seen = new Set(waits.get(start));
    for (const at of seen) for (const next of waits.get(at) ?? []) seen.add(next);
    return seen.has(start);
  });
}

it('a deploy never waits in a circle, and holds every declared dependency', () => {
  let reads = 0;
  for (let round = 0; round < 20_000; round++) {
    const app = randomApp();
    const role = new Map(app.map((s) => [s, rnd(6)] as const));
    const pool = app.filter((s) => role.get(s)! > 1);
    const leftOut = new Set(app.filter((s) => role.get(s) === 1));
    const inferred = inferCrossStackDepsByStack(app, {
      declared: (s) => declaredDependencies(s, app),
      follows: followedByRun(pool, leftOut),
    });
    const waits = new Map(
      pool.map((s) => [s, dependenciesInPool(s, inferred, pool, app, leftOut)] as const)
    );
    reads += [...inferred.values()].reduce((n, producers) => n + producers.size, 0);
    if (waitsForItself(waits)) expect.fail(JSON.stringify(app));
    for (const s of pool) {
      for (const d of declaredDependencies(s, pool)) expect(waits.get(s)!.has(d)).toBe(true);
    }
  }
  expect(reads).toBeGreaterThan(10_000);
});
