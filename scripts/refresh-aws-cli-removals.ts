import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface RemovedCommandsFixture {
  $source: string;
  $awsCliVersion: string;
  removed: Record<string, string[]>;
}

export function parseRemovalsSource(source: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const callRe =
    /on_event\s*=\s*['"]building-command-table\.([a-z0-9-]+)['"]\s*,\s*remove_commands\s*=\s*\[([\s\S]*?)\]/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(source)) !== null) {
    const service = m[1]!;
    const verbs = [...m[2]!.matchAll(/['"]([a-z0-9][a-z0-9-]*)['"]/g)].map((v) => v[1]!);
    if (verbs.length === 0) continue;
    const set = out.get(service) ?? new Set<string>();
    for (const v of verbs) set.add(v);
    out.set(service, set);
  }
  return out;
}

export function findAwsCliPackageRoot(explicitRoot?: string): string {
  if (explicitRoot) {
    if (!existsSync(join(explicitRoot, 'customizations', 'removals.py'))) {
      throw new Error(`--aws-root ${explicitRoot} has no customizations/removals.py`);
    }
    return explicitRoot;
  }

  let awsBin = '';
  try {
    awsBin = execFileSync('sh', ['-c', 'command -v aws'], { encoding: 'utf8' }).trim();
  } catch {
    awsBin = '';
  }
  if (!awsBin) throw new Error('aws CLI not found on PATH — pass --aws-root <awscli package dir>');
  let real: string;
  try {
    real = realpathSync(awsBin);
  } catch {
    real = awsBin;
  }
  let dir = dirname(real);
  for (let i = 0; i < 8; i++) {
    const candidates = [
      join(dir, 'awscli'),
      join(dir, 'lib', 'awscli'),
      ...pythonSitePackages(dir),
    ];
    for (const c of candidates) {
      if (existsSync(join(c, 'customizations', 'removals.py'))) return c;
    }
    dir = dirname(dir);
  }
  throw new Error(
    `could not locate the awscli package from ${real} — pass --aws-root <awscli package dir>`
  );
}

function pythonSitePackages(dir: string): string[] {
  const libDir = join(dir, 'lib');
  if (!existsSync(libDir)) return [];
  try {
    return readdirSync(libDir)
      .filter((e) => e.startsWith('python'))
      .map((e) => join(libDir, e, 'site-packages', 'awscli'));
  } catch {
    return [];
  }
}

export function buildFixture(pkgRoot: string): RemovedCommandsFixture {
  const source = readFileSync(join(pkgRoot, 'customizations', 'removals.py'), 'utf8');
  const parsed = parseRemovalsSource(source);
  // Count events independently: a reordered remove() call would drop its service silently. Only
  // on_event lines count, so a doc mention does not throw.
  const declaredEvents = new Set(
    source
      .split('\n')
      .filter((l) => l.includes('on_event') && !l.trimStart().startsWith('#'))
      .flatMap((l) => [...l.matchAll(/building-command-table\.([a-z0-9-]+)/g)].map((m) => m[1]!))
  );
  if (parsed.size === 0) {
    throw new Error(`parsed 0 removals from ${pkgRoot}/customizations/removals.py — parser is stale`);
  }
  const missed = [...declaredEvents].filter((s) => !parsed.has(s));
  if (missed.length > 0) {
    throw new Error(
      `parser missed ${missed.length} command-table removal event(s) (${missed.join(', ')}) in ` +
        `${pkgRoot}/customizations/removals.py — the AWS CLI changed the call shape, update parseRemovalsSource`
    );
  }
  let version = 'unknown';
  try {
    version = execFileSync('aws', ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    /** The version is provenance only, so failing to read it must not fail the refresh. */
  }
  const removed: Record<string, string[]> = {};
  for (const service of [...parsed.keys()].sort()) {
    removed[service] = [...parsed.get(service)!].sort();
  }
  return {
    $source:
      'Captured from awscli/customizations/removals.py by scripts/refresh-aws-cli-removals.ts. These verbs exist in the AWS API / SDK models but are DELETED from the AWS CLI command table, so `aws <service> <verb>` fails with "Found invalid choice". Refresh with: node scripts/refresh-aws-cli-removals.ts',
    $awsCliVersion: version,
    removed,
  };
}

const FIXTURE_PATH = join(import.meta.dirname, '../tests/fixtures/aws-cli-removed-commands.json');

function main(): void {
  const argv = process.argv.slice(2);
  const check = argv.includes('--check');
  const inlineRoot = argv.find((a) => a.startsWith('--aws-root='));
  const rootIdx = argv.indexOf('--aws-root');
  const rootValue = inlineRoot
    ? inlineRoot.slice('--aws-root='.length)
    : rootIdx >= 0
      ? argv[rootIdx + 1]
      : undefined;
  if ((rootIdx >= 0 || inlineRoot) && (!rootValue || rootValue.startsWith('-'))) {
    console.error('--aws-root requires a path argument (the awscli package directory)');
    process.exit(1);
  }
  const explicitRoot = rootValue;

  const fixture = buildFixture(findAwsCliPackageRoot(explicitRoot));
  const serialized = `${JSON.stringify(fixture, null, 2)}\n`;

  if (check) {
    const current = existsSync(FIXTURE_PATH) ? readFileSync(FIXTURE_PATH, 'utf8') : '';
    // Compare only removal data: the captured aws --version differs per machine.
    let currentRemoved: unknown;
    try {
      currentRemoved = current === '' ? undefined : (JSON.parse(current) as RemovedCommandsFixture).removed;
    } catch {
      currentRemoved = undefined;
    }
    const sameData =
      currentRemoved !== undefined &&
      JSON.stringify(currentRemoved) === JSON.stringify(fixture.removed);
    if (!sameData) {
      console.error(
        `aws-cli-removed-commands.json is stale vs ${fixture.$awsCliVersion} — re-run: node scripts/refresh-aws-cli-removals.ts`
      );
      process.exit(1);
    }
    console.log(`aws-cli-removed-commands.json matches ${fixture.$awsCliVersion}.`);
    return;
  }

  writeFileSync(FIXTURE_PATH, serialized);
  const count = Object.values(fixture.removed).reduce((n, v) => n + v.length, 0);
  console.log(
    `refresh-aws-cli-removals: wrote ${count} removed command(s) across ${
      Object.keys(fixture.removed).length
    } service(s) from ${fixture.$awsCliVersion}`
  );
}

if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) {
  main();
}
