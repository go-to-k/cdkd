/**
 * refresh-unit-timings — rewrite `tests/unit-timings.json`, the per-file weights
 * `tests/balanced-sequencer.ts` splits `--shard` by.
 *
 * Input is the vitest JSON reports the CI `unit-tests` shards upload as
 * `unit-timings-<shard>` artifacts:
 *
 *   node scripts/refresh-unit-timings.ts            # latest successful CI run on main
 *   node scripts/refresh-unit-timings.ts <run-id>   # that run
 *   node scripts/refresh-unit-timings.ts <dir>      # reports already on disk
 *
 * The decision half ({@link timingsFromReports}) is pure and exported; the
 * `gh` half only downloads.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

interface VitestJsonReport {
  testResults: Array<{ name: string; startTime: number; endTime: number }>;
}

const REPO_ROOT = resolve(import.meta.dirname, '..');
const OUTPUT = join(REPO_ROOT, 'tests', 'unit-timings.json');

/**
 * Per-file milliseconds keyed by the path relative to the checkout. The reports
 * carry absolute paths from whichever machine ran them, and every file may sit
 * under one directory (`tests/unit/`), so the shared prefix overshoots the
 * root: the root is that prefix minus its longest tail that `dirExists`
 * (relative to the local checkout) confirms.
 */
export function timingsFromReports(
  reports: readonly VitestJsonReport[],
  dirExists: (relativeDir: string) => boolean
): Record<string, number> {
  const results = reports.flatMap((r) => r.testResults);
  if (results.length === 0) throw new Error('no test results in the reports');
  const names = results.map((r) => r.name.split('\\').join('/'));
  let shared = names[0]!.slice(0, names[0]!.lastIndexOf('/') + 1);
  for (const name of names) while (!name.startsWith(shared)) shared = shared.slice(0, shared.lastIndexOf('/', shared.length - 2) + 1);
  const segments = shared.split('/').filter(Boolean);
  const tail = segments.findIndex((_, k) => dirExists(segments.slice(k).join('/')));
  if (tail === -1) throw new Error(`no tail of ${shared} is a directory of this checkout`);
  const root = `${shared.startsWith('/') ? '/' : ''}${segments.slice(0, tail).join('/')}/`;
  const timings: Record<string, number> = {};
  results.forEach((r, i) => {
    timings[names[i]!.slice(root.length)] = Math.max(1, Math.round(r.endTime - r.startTime));
  });
  return Object.fromEntries(Object.entries(timings).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function readReports(dir: string): VitestJsonReport[] {
  const out: VitestJsonReport[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...readReports(path));
    else if (entry.endsWith('.json')) out.push(JSON.parse(readFileSync(path, 'utf8')) as VitestJsonReport);
  }
  return out;
}

function download(runId: string | undefined): string {
  const id =
    runId ??
    execFileSync(
      'gh',
      ['run', 'list', '--branch', 'main', '--workflow', 'CI', '--status', 'success', '--limit', '1', '--json', 'databaseId', '--jq', '.[0].databaseId'],
      { encoding: 'utf8' }
    ).trim();
  if (!/^\d+$/.test(id)) throw new Error(`no CI run id to download from (got "${id}")`);
  const dir = mkdtempSync(join(tmpdir(), 'unit-timings-'));
  execFileSync('gh', ['run', 'download', id, '--dir', dir, '--pattern', 'unit-timings-*'], { stdio: 'inherit' });
  return dir;
}

function main(arg: string | undefined): void {
  const fromDisk = arg !== undefined && existsSync(arg);
  const dir = fromDisk ? arg : download(arg);
  try {
    const timings = timingsFromReports(readReports(dir), (rel) => existsSync(join(REPO_ROOT, rel)));
    writeFileSync(OUTPUT, `${JSON.stringify(timings, null, 2)}\n`);
    console.log(`wrote ${Object.keys(timings).length} files to ${OUTPUT}`);
  } finally {
    if (!fromDisk) rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.filename === process.argv[1]) main(process.argv[2]);
