/**
 * A vitest sequencer that splits `--shard=i/n` by recorded DURATION instead of
 * by file count.
 *
 * vitest's own `shard()` sorts the files by a hash of their path and hands each
 * shard the same NUMBER of files. A handful of this suite's files run for
 * minutes while the median runs for ~20 ms, so whichever shard the hash puts
 * them in sets the wall time: measured on CI (4 shards, 3,240 files), the
 * shards summed 1,368 / 407 / 898 / 648 s, and the PR waited on the first.
 * Here each file is weighted by its time in `tests/unit-timings.json` (a file
 * with no record weighs the median) and assigned heaviest first to the shard
 * with the least weight so far, which splits that same run 830 s each.
 *
 * Every shard process computes the whole assignment from the same file list and
 * the same weights and keeps its own part, so the parts are disjoint and cover
 * every file without the shards talking to each other.
 *
 * Only the SPLIT changes; vitest's own `sort()` still orders each shard's
 * files (by cached duration, else by file size). Ordering them by the
 * RECORDED durations, heaviest first, was tried and reverted: on an
 * 8-worker remote-exec VM it started every multi-minute file at once, and
 * five ordinary tests then hit their 5 s timeout on every run (#7817).
 *
 * Refresh the weights with `vp run gen:unit-timings`; stale weights only make
 * the split less even, never wrong.
 */
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vite-plus/test/node';

const TIMINGS_PATH = resolve(import.meta.dirname, 'unit-timings.json');

/** Path (relative to the repository root, `/`-separated) -> milliseconds. */
export type UnitTimings = Readonly<Record<string, number>>;

export function loadUnitTimings(path: string = TIMINGS_PATH): UnitTimings {
  return JSON.parse(readFileSync(path, 'utf8')) as UnitTimings;
}

/** The weight of a path with no record: the median of the recorded ones. */
export function defaultWeight(timings: UnitTimings): number {
  const values = Object.values(timings).sort((a, b) => a - b);
  if (values.length === 0) return 1;
  return values[Math.floor(values.length / 2)] as number;
}

/**
 * Assign each path to one of `count` shards (0-based), heaviest first to the
 * lightest shard so far; ties break by path, then by lowest shard index, so
 * every caller with the same inputs gets the same answer.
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
