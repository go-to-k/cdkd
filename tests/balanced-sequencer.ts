/**
 * Weight only the split: running a shard's files heaviest-first starts all the slow ones at once
 * and other tests time out.
 */
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vite-plus/test/node';

const TIMINGS_PATH = resolve(import.meta.dirname, 'unit-timings.json');

/** Keys are repo-root-relative `/`-separated paths; values are milliseconds. */
export type UnitTimings = Readonly<Record<string, number>>;

export function loadUnitTimings(path: string = TIMINGS_PATH): UnitTimings {
  return JSON.parse(readFileSync(path, 'utf8')) as UnitTimings;
}

export function defaultWeight(timings: UnitTimings): number {
  const values = Object.values(timings).sort((a, b) => a - b);
  if (values.length === 0) return 1;
  return values[Math.floor(values.length / 2)] as number;
}

/**
 * Must be deterministic: each shard computes the whole assignment independently and keeps only its
 * own part.
 */
export function assignShards(
  paths: readonly string[],
  timings: UnitTimings,
  count: number
): Map<string, number> {
  const fallback = defaultWeight(timings);
  const weighted = paths
    .map((path) => ({ path, weight: timings[path] ?? fallback }))
    .sort((a, b) => b.weight - a.weight || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const loads = new Array<number>(count).fill(0);
  const assignment = new Map<string, number>();
  for (const { path, weight } of weighted) {
    let lightest = 0;
    for (let i = 1; i < count; i++) if ((loads[i] as number) < (loads[lightest] as number)) lightest = i;
    loads[lightest] = (loads[lightest] as number) + weight;
    assignment.set(path, lightest);
  }
  return assignment;
}

export class BalancedSequencer extends BaseSequencer {
  private timings: UnitTimings | undefined;

  private weights(): UnitTimings {
    this.timings ??= loadUnitTimings();
    return this.timings;
  }

  private keyOf(spec: TestSpecification): string {
    return relative(this.ctx.config.root, spec.moduleId).split('\\').join('/');
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return files;
    const assignment = assignShards(files.map((f) => this.keyOf(f)), this.weights(), shard.count);
    return files.filter((f) => assignment.get(this.keyOf(f)) === shard.index - 1);
  }
}
