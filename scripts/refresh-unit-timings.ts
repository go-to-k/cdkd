import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

interface VitestJsonReport {
  testResults: Array<{ name: string; startTime: number; endTime: number }>;
}

const REPO_ROOT = resolve(import.meta.dirname, '..');
const OUTPUT = join(REPO_ROOT, 'tests', 'unit-timings.json');

export function timingsFromReports(
  reports: readonly VitestJsonReport[],
  fileExists: (relativePath: string) => boolean
): Record<string, number> {
  const results = reports.flatMap((r) => r.testResults);
  if (results.length === 0) throw new Error('no test results in the reports');
  const names = results.map((r) => r.name.split('\\').join('/'));
  let root: string | undefined;
  for (const name of names) {
    const segments = name.split('/');
    const tail = segments.findIndex((_, k) => k > 0 && fileExists(segments.slice(k).join('/')));
    if (tail !== -1) {
      root = `${segments.slice(0, tail).join('/')}/`;
      break;
    }
  }
  if (root === undefined) throw new Error(`no tail of any reported path is a file of this checkout`);
  const outside = names.find((n) => !n.startsWith(root));
  if (outside !== undefined) throw new Error(`${outside} is outside the checkout root ${root}`);
  const timings: Record<string, number> = {};
  results.forEach((r, i) => {
    const ms = r.endTime - r.startTime;
    if (Number.isFinite(ms)) timings[names[i]!.slice(root.length)] = Math.max(1, Math.round(ms));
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
