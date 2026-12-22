import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import {
  analyzeReachability,
  checkBuildEntriesInSync,
  checkScopeIsNotVacuous,
  FLOORS,
  readPackEntries,
  NO_LIVE_CALLER_TAG,
  readSourceTree,
  runSelfProbe,
  TEST_ONLY_TAG,
  type AnalysisInput,
  type Finding,
  type ParseCache,
  type ReachabilityReport,
} from '../../../scripts/check-local-reachability.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SCRIPT = join(REPO_ROOT, 'scripts/check-local-reachability.ts');
const SRC_ROOT = join(REPO_ROOT, 'src');
const LOCAL_ROOT = join(SRC_ROOT, 'local');
const ENTRIES = [join(SRC_ROOT, 'index.ts'), join(SRC_ROOT, 'cli', 'index.ts')];
const SPAWN_TIMEOUT_MS = 120_000;
const SWEEP_TIMEOUT_MS = 120_000;
const ANALYZE_TIMEOUT_MS = 60_000;

const REAL_SOURCES = readSourceTree(SRC_ROOT);

const PARSE_CACHE: ParseCache = new Map();

function analyze(
  sources: ReadonlyMap<string, string> = REAL_SOURCES,
  parseCache: ParseCache = PARSE_CACHE
): ReachabilityReport {
  const input: AnalysisInput = {
    sources,
    entries: ENTRIES,
    scopeRoot: LOCAL_ROOT,
    repoRoot: REPO_ROOT,
    parseCache,
  };
  return analyzeReachability(input);
}

function withMutation(relFile: string, from: string, to: string): Map<string, string> {
  const path = join(REPO_ROOT, relFile);
  const text = REAL_SOURCES.get(path);
  expect(text, `${relFile} must be part of the scanned tree`).toBeDefined();
  expect(text!.split(from).length - 1, `probe anchor must be unique in ${relFile}`).toBe(1);
  expect(from, 'probe must actually change something').not.toBe(to);
  const copy = new Map(REAL_SOURCES);
  copy.set(path, text!.replace(from, to));
  return copy;
}

const symbolsReported = (report: ReachabilityReport, kind?: Finding['kind']): Set<string> =>
  new Set(report.findings.filter((f) => !kind || f.kind === kind).map((f) => f.symbol));

describe('local reachability critic — the real tree', () => {
  it('reports nothing: no unannotated orphan and no stale annotation', () => {
    expect(analyze().findings).toEqual([]);
  }, ANALYZE_TIMEOUT_MS);

  it('carries no fork: no module is loaded-only or unreferenced', () => {
    const forks = analyze().modules.filter(
      (m) => m.moduleClass === 'loaded-only' || m.moduleClass === 'unreferenced'
    );
    expect(forks.map((m) => m.file)).toEqual([]);
  }, ANALYZE_TIMEOUT_MS);

  it('sees the whole of src/, not a fragment', () => {
    const report = analyze();
    expect(report.parseErrors).toEqual([]);
    expect(report.filesScanned).toBeGreaterThanOrEqual(300);
    expect(report.loadedModules).toBeGreaterThanOrEqual(280);
    expect(report.reachableSymbols).toBeGreaterThanOrEqual(2000);
    expect(report.scopeFiles).toBeGreaterThanOrEqual(50);
  }, ANALYZE_TIMEOUT_MS);

  it('classifies the three states a module-level rule collapses together', () => {
    const RUNNER = 'src/local/ecs-task-runner.ts';
    const VALUE_IMPORTS = '\n  cleanupEcsRun,\n  createEcsRunState,\n  describeDetachedForwarders,\n  runEcsTask,\n  type EcsRunState,';
    const classOf = (sources?: ReadonlyMap<string, string>) =>
      analyze(sources).modules.find((m) => m.file === RUNNER);
    expect(classOf()?.moduleClass).toBe('live');
    const loadedOnly = classOf(
      withMutation('src/cli/commands/local-run-task/command.ts', VALUE_IMPORTS, '\n  type EcsRunState,')
    );
    expect(loadedOnly?.moduleClass).toBe('loaded-only');
    expect(loadedOnly?.loaded).toBe(true);
    expect(loadedOnly?.liveSymbols).toBe(0);
    const unreferenced = classOf(
      withMutation(
        'src/cli/commands/local-run-task/command.ts',
        "import {" + VALUE_IMPORTS + "\n  type RunEcsTaskOptions,\n} from '../../../local/ecs-task-runner.js';\n",
        ''
      )
    );
    expect(unreferenced?.moduleClass).toBe('unreferenced');
    expect(unreferenced?.loaded).toBe(false);
  }, ANALYZE_TIMEOUT_MS);

  it('the memoized parse reports exactly what a fresh parse does', () => {
    const baseline = analyze();
    const mutated = withMutation(
      'src/cli/commands/local-run-task/command.ts',
      '\n  cleanupEcsRun,\n  createEcsRunState,\n  describeDetachedForwarders,\n  runEcsTask,\n  type EcsRunState,',
      '\n  type EcsRunState,'
    );
    const memoized = analyze(mutated);
    expect(memoized.findings).not.toEqual(baseline.findings);
    // Keep this memo empty and separate: its size proves the fresh run parsed every file.
    const fresh: ParseCache = new Map();
    expect(memoized).toEqual(analyze(mutated, fresh));
    expect(fresh.size).toBe(mutated.size);
  }, ANALYZE_TIMEOUT_MS);

  it('splits a module whose live and dead halves sit in one file', () => {
    const puller = analyze().modules.find((m) => m.file === 'src/local/ecr-puller.ts');
    expect(puller?.moduleClass).toBe('live-partial');
    expect(puller?.liveSymbols).toBeGreaterThan(0);
    expect(puller?.deadSymbols).toEqual(['__resetStsCachesForTesting']);
  }, ANALYZE_TIMEOUT_MS);
});

describe('local reachability critic — must NOT fire on legitimate shims', () => {
  it('exempts a consumed re-export shim, and there are many of them', () => {
    const report = analyze();
    const shims = report.modules.filter((m) => m.moduleClass === 'shim-consumed');
    expect(shims.length).toBeGreaterThanOrEqual(25);
    expect(shims.map((m) => m.file)).toContain('src/local/http-server.ts');
    expect(symbolsReported(report)).not.toContain('startApiServer');
  }, ANALYZE_TIMEOUT_MS);

  it('exempts a shim by CONSTRUCTION, so an unconsumed one is exempt too', () => {
    const report = analyze();
    const orphanShims = report.modules.filter((m) => m.moduleClass === 'shim-unreferenced');
    expect(orphanShims.length).toBeGreaterThanOrEqual(5);
    expect(orphanShims.map((m) => m.file)).toEqual(
      expect.arrayContaining([
        'src/local/route-matcher.ts',
        'src/local/parameter-mapping.ts',
        'src/local/api-gateway-event.ts',
      ])
    );
    for (const shim of orphanShims) {
      const source = REAL_SOURCES.get(join(REPO_ROOT, shim.file));
      expect(source, `${shim.file} must be in the scanned tree`).toBeDefined();
      expect(source, `${shim.file} must re-export from cdk-local, not declare a body`).toContain(
        "from 'cdk-local"
      );
      expect(source).not.toMatch(/^export (async )?function /m);
    }
  }, ANALYZE_TIMEOUT_MS);

  const PULLER_IMPORT = "import { parseEcrUri, pullEcrImage } from '../../../local/ecr-puller.js';";

  it('does not resurrect a symbol through a TYPE-only import binding', () => {
    const mutated = withMutation(
      'src/cli/commands/local-start-api/container-spec.ts',
      PULLER_IMPORT,
      "import {\n  type __resetStsCachesForTesting,\n  parseEcrUri,\n  pullEcrImage,\n} from '../../../local/ecr-puller.js';\nvoid __resetStsCachesForTesting;"
    );
    expect(analyze(mutated).findings).toEqual([]);
  }, ANALYZE_TIMEOUT_MS);

  it('...but a VALUE import of the same name DOES resurrect it', () => {
    const mutated = withMutation(
      'src/cli/commands/local-start-api/container-spec.ts',
      PULLER_IMPORT,
      "import {\n  __resetStsCachesForTesting,\n  parseEcrUri,\n  pullEcrImage,\n} from '../../../local/ecr-puller.js';\nvoid __resetStsCachesForTesting;"
    );
    const stale = analyze(mutated).findings.filter((f) => f.kind === 'stale-annotation');
    expect(stale.map((f) => f.symbol)).toEqual(['__resetStsCachesForTesting']);
  }, ANALYZE_TIMEOUT_MS);

  it('does not treat a file that only declares types as a fork', () => {
    const typesOnly = analyze().modules.filter((m) => m.moduleClass === 'types-only');
    expect(typesOnly.map((m) => m.file)).toContain('src/local/local-state-provider.ts');
    const mod = typesOnly.find((m) => m.file === 'src/local/local-state-provider.ts');
    expect(mod?.loaded).toBe(false);
    const source = REAL_SOURCES.get(join(REPO_ROOT, 'src/local/local-state-provider.ts'));
    expect(source).toMatch(/^export (interface|type) /m);
    expect(source).not.toMatch(/^export (async )?(function|class|const) /m);
  }, ANALYZE_TIMEOUT_MS);

  it('measures the ONE namespace edge, which clears every export of its target', () => {
    const importer = REAL_SOURCES.get(join(REPO_ROOT, 'src/local/websocket-server.ts'));
    expect(importer).toContain("import * as websocketBody from './websocket-body.js';");
    const target = analyze().modules.find((m) => m.file === 'src/local/websocket-body.ts');
    expect(
      target?.exportedSymbols,
      'websocket-body.ts gained an export: it is now auto-live via the namespace ' +
        'import regardless of whether anything calls it. Either give the new symbol a ' +
        'real caller, or narrow the namespace edge in check-local-reachability.ts.'
    ).toBe(1);
    // Resolve specifiers: a sibling import has no `/local/` in its path, so a path regex finds
    // nothing.
    const edges: string[] = [];
    for (const [file, text] of REAL_SOURCES) {
      for (const m of text.matchAll(/^import (?:\* as \w+|\w+) from '([^']+)';$/gm)) {
        const spec = m[1]!;
        if (!spec.startsWith('.')) continue;
        const target = resolve(join(file, '..'), spec.replace(/\.js$/, '.ts'));
        if (target.startsWith(join(SRC_ROOT, 'local') + '/')) {
          edges.push(`${relative(REPO_ROOT, file)} -> ${relative(REPO_ROOT, target)}`);
        }
      }
    }
    expect(edges).toEqual(['src/local/websocket-server.ts -> src/local/websocket-body.ts']);
  }, ANALYZE_TIMEOUT_MS);
});

describe('local reachability critic — RED probes against real code', () => {
  it('fires when a live module loses its last src/ importer', () => {
    const mutated = withMutation(
      'src/cli/commands/local-run-task/command.ts',
      '\n  cleanupEcsRun,\n  createEcsRunState,\n  describeDetachedForwarders,\n  runEcsTask,\n  type EcsRunState,',
      '\n  type EcsRunState,'
    );
    const before = analyze();
    const after = analyze(mutated);
    expect(before.findings).toEqual([]);
    expect(symbolsReported(after, 'unannotated')).toContain('runEcsTask');
    const runner = after.modules.find((m) => m.file === 'src/local/ecs-task-runner.ts');
    expect(runner?.moduleClass).toBe('loaded-only');
  }, ANALYZE_TIMEOUT_MS);

  it('fires transitively, not just on the module that lost its importer', () => {
    const mutated = withMutation(
      'src/cli/commands/local-run-task/command.ts',
      '\n  cleanupEcsRun,\n  createEcsRunState,\n  describeDetachedForwarders,\n  runEcsTask,\n  type EcsRunState,',
      '\n  type EcsRunState,'
    );
    const reported = symbolsReported(analyze(mutated), 'unannotated');
    expect(symbolsReported(analyze(), 'unannotated')).not.toContain('resolveEcsSecrets');
    expect(reported).toContain('resolveEcsSecrets');
  }, ANALYZE_TIMEOUT_MS);

  it('fires when a live importer degrades to a TYPE-only import', () => {
    const mutated = withMutation(
      'src/cli/commands/local-start-api/servers.ts',
      'import { warnSsrfRiskyUri }',
      'import { type warnSsrfRiskyUri as _WarnSsrfRiskyUri }'
    );
    const reported = symbolsReported(analyze(mutated), 'unannotated');
    expect(symbolsReported(analyze(), 'unannotated')).not.toContain('warnSsrfRiskyUri');
    expect(reported).toContain('warnSsrfRiskyUri');
    expect(reported).toContain('classifyInternalHost');
  }, ANALYZE_TIMEOUT_MS);

  it('fires on a NEW unannotated export in a live file', () => {
    // Do not use `websocket-body.ts`: it is namespace-imported, which marks every export
    // reachable.
    const mutated = withMutation(
      'src/local/ecs-secrets-resolver.ts',
      'export function classifySecretArn',
      'export function neverCalledByAnything(): number {\n  return 1;\n}\n\nexport function classifySecretArn'
    );
    expect(symbolsReported(analyze(mutated), 'unannotated')).toContain('neverCalledByAnything');
  }, ANALYZE_TIMEOUT_MS);

  it('fires when an annotation goes STALE because the symbol became live', () => {
    const mutated = withMutation(
      'src/local/ecr-puller.ts',
      'export async function pullEcrImage(imageUri: string, options: EcrPullOptions): Promise<string> {',
      'export async function pullEcrImage(imageUri: string, options: EcrPullOptions): Promise<string> {\n  void __resetStsCachesForTesting;'
    );
    const stale = analyze(mutated).findings.filter((f) => f.kind === 'stale-annotation');
    expect(stale.map((f) => f.symbol)).toEqual(['__resetStsCachesForTesting']);
    expect(stale[0]?.tag).toBe(TEST_ONLY_TAG);
  }, ANALYZE_TIMEOUT_MS);

  it('counts and reports a `@no-live-caller` annotation under ITS tag', () => {
    const SEAM_TAG =
      ' * @test-only-export exists so unit tests can drop the module-level STS caches between';
    const retagged = withMutation(
      'src/local/ecr-puller.ts',
      SEAM_TAG,
      ' * @no-live-caller exists so unit tests can drop the module-level STS caches between'
    );
    const report = analyze(retagged);
    expect(report.findings).toEqual([]);
    expect(report.annotatedNoLiveCaller).toBe(1);
    expect(report.annotatedTestOnly).toBe(0);
    const PULL = 'export async function pullEcrImage(imageUri: string, options: EcrPullOptions): Promise<string> {';
    const staleCopy = new Map(retagged);
    const path = join(REPO_ROOT, 'src/local/ecr-puller.ts');
    staleCopy.set(path, retagged.get(path)!.replace(PULL, `${PULL}\n  void __resetStsCachesForTesting;`));
    const stale = analyze(staleCopy).findings.filter((f) => f.kind === 'stale-annotation');
    expect(stale.map((f) => [f.symbol, f.tag])).toEqual([
      ['__resetStsCachesForTesting', NO_LIVE_CALLER_TAG],
    ]);
  }, ANALYZE_TIMEOUT_MS);

  it('fires when an annotation is a bare token with no reason', () => {
    const mutated = withMutation(
      'src/local/ecr-puller.ts',
      ' * @test-only-export exists so unit tests can drop the module-level STS caches between\n' +
        ' * cases; no shipped code path calls it, and the rest of this module is live.',
      ' * @test-only-export dead'
    );
    const bare = analyze(mutated).findings.filter((f) => f.kind === 'bare-annotation');
    expect(bare.map((f) => f.symbol)).toEqual(['__resetStsCachesForTesting']);
  }, ANALYZE_TIMEOUT_MS);

  it('reports a symbol whose annotation is DELETED, one file at a time', () => {
    const annotated = analyze().modules.filter((m) => m.deadSymbols.length > 0);
    expect(annotated.length).toBeGreaterThanOrEqual(1);
    for (const mod of annotated) {
      const path = join(REPO_ROOT, mod.file);
      const copy = new Map(REAL_SOURCES);
      copy.set(
        path,
        REAL_SOURCES.get(path)!
          .split(NO_LIVE_CALLER_TAG)
          .join('@was-no-live-caller')
          .split(TEST_ONLY_TAG)
          .join('@was-test-only-export')
      );
      const reported = symbolsReported(analyze(copy), 'unannotated');
      for (const symbol of mod.deadSymbols) {
        expect(reported, `${mod.file}: ${symbol} must be reported once unannotated`).toContain(
          symbol
        );
      }
    }
  }, SWEEP_TIMEOUT_MS);
});

describe('local reachability critic — defences against itself', () => {
  it('self-probes its own classifier and passes', () => {
    expect(runSelfProbe(analyzeReachability)).toEqual([]);
  });

  it('self-probe REJECTS a classifier that says everything is reachable', () => {
    const failures = runSelfProbe((input) => {
      const real = analyzeReachability(input);
      return { ...real, findings: real.findings.filter((f) => f.kind === 'stale-annotation') };
    });
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.join('\n')).toContain('orphan');
  });

  it('self-probe REJECTS a classifier that says everything is dead', () => {
    const failures = runSelfProbe((input) => {
      const real = analyzeReachability(input);
      const extra: Finding = {
        file: 'scope/live.ts',
        line: 1,
        symbol: 'entryUsed',
        kind: 'unannotated',
      };
      return { ...real, findings: [...real.findings, extra] };
    });
    expect(failures.join('\n')).toContain('entryUsed');
  });

  it('self-probe REJECTS a classifier that stops recognising shims', () => {
    const failures = runSelfProbe((input) => {
      const real = analyzeReachability(input);
      return { ...real, shimFiles: 0 };
    });
    expect(failures.join('\n')).toContain('expected 2 shims');
  });

  it('refuses a vacuous scope WITHOUT consulting the floors', () => {
    expect(checkScopeIsNotVacuous({ scopeFiles: 0, scopeExportedSymbols: 0 }, 'src/nope')).toEqual([
      expect.stringContaining('matched NO files'),
    ]);
    expect(
      checkScopeIsNotVacuous({ scopeFiles: 12, scopeExportedSymbols: 0 }, 'src/nope')
    ).toEqual([expect.stringContaining('NOT ONE exported symbol')]);
    expect(checkScopeIsNotVacuous({ scopeFiles: 57, scopeExportedSymbols: 84 }, 'src/local')).toEqual(
      []
    );
  });

  it('reads pack.entry by PARSING it, not by matching the file text', () => {
    const config = readFileSync(join(REPO_ROOT, 'vite.config.ts'), 'utf8');
    expect(readPackEntries(config)).toEqual({
      entries: ['src/index.ts', 'src/cli/index.ts'],
      unreadable: 0,
    });
    const commentOnly =
      "export default { pack: { entry: { cli: 'src/cli/main.ts' } } };\n// was 'src/index.ts'";
    expect(checkBuildEntriesInSync(commentOnly).length).toBeGreaterThan(0);
    expect(checkBuildEntriesInSync('export default {}').length).toBe(1);
    expect(checkBuildEntriesInSync('export default {}')[0]).toContain('pack.entry');
  });

  it('refuses a pack.entry MEMBER it cannot resolve, instead of skipping it', () => {
    const wrap = (members: string): string =>
      `export default { pack: { entry: { index: 'src/index.ts', cli: 'src/cli/index.ts', ${members} } } };`;
    const shapes: Record<string, string> = {
      spread: '...extraEntries',
      identifier: 'daemon: DAEMON_ENTRY',
      conditional: "daemon: isProd ? 'src/daemon/index.ts' : 'src/dev.ts'",
      template: 'daemon: `src/${name}/index.ts`',
      shorthand: 'daemon',
      call: 'daemon: resolveEntry()',
    };
    for (const [name, member] of Object.entries(shapes)) {
      const source = wrap(member);
      expect(readPackEntries(source)?.unreadable, `${name} must count as unreadable`).toBe(1);
      const failures = checkBuildEntriesInSync(source);
      expect(failures.length, `${name} must be refused`).toBe(1);
      expect(failures[0]).toContain('cannot resolve statically');
    }
    expect(readPackEntries(wrap('...extra'))?.entries).toEqual([
      'src/index.ts',
      'src/cli/index.ts',
    ]);
  });

  it('notices when a build entry point is REMOVED', () => {
    expect(checkBuildEntriesInSync(readFileSync(join(REPO_ROOT, 'vite.config.ts'), 'utf8'))).toEqual(
      []
    );
    const failures = checkBuildEntriesInSync(
      "export default { pack: { entry: { cli: 'src/cli/main.ts' } } };"
    );
    expect(failures.length).toBe(3);
    expect(failures.join('\n')).toContain('ENTRY_RELATIVE');
  });

  it('notices when a build entry point is ADDED, which is the SILENT direction', () => {
    const failures = checkBuildEntriesInSync(
      "export default { pack: { entry: { index: 'src/index.ts', cli: 'src/cli/index.ts', " +
        "daemon: 'src/daemon/index.ts' } } };"
    );
    expect(failures.length).toBe(1);
    expect(failures[0]).toContain('src/daemon/index.ts');
    expect(failures[0]).toContain('Add it to ENTRY_RELATIVE');
  });

  it('fails loudly rather than silently when the tree stops parsing', () => {
    const path = join(LOCAL_ROOT, 'websocket-body.ts');
    const copy = new Map(REAL_SOURCES);
    copy.set(path, 'export function broken( {');
    expect(analyze(copy).parseErrors.length).toBeGreaterThan(0);
  }, ANALYZE_TIMEOUT_MS);
});

describe('local reachability critic — the probes wrote nothing to src/', () => {
  it('leaves the real tree byte-identical', () => {
    const digest = (sources: ReadonlyMap<string, string>): string => {
      const hash = createHash('sha256');
      for (const path of [...sources.keys()].sort()) hash.update(path).update(sources.get(path)!);
      return hash.digest('hex');
    };
    expect(digest(readSourceTree(SRC_ROOT))).toBe(digest(REAL_SOURCES));
  }, ANALYZE_TIMEOUT_MS);
});

describe('local reachability critic — CLI and wiring', () => {
  const run = (args: readonly string[] = []) =>
    spawnSync('node', ['--experimental-strip-types', SCRIPT, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: SPAWN_TIMEOUT_MS,
    });
  let jsonRun: ReturnType<typeof run> | undefined;
  const runJson = () => (jsonRun ??= run(['--json']));

  it('exits 0 on the current tree and says what it looked at', () => {
    const proc = run();
    expect(proc.status).toBe(0);
    expect(proc.stdout).toContain('local reachability check OK');
    const summary = /OK — (\d+) files in (\S+) \((\d+) re-export shims\)/.exec(proc.stdout);
    expect(summary, `summary line did not match: ${proc.stdout}`).not.toBeNull();
    expect(Number(summary![1])).toBeGreaterThanOrEqual(45);
    expect(summary![2]).toBe('src/local');
    expect(Number(summary![3])).toBeGreaterThanOrEqual(32);
  }, SPAWN_TIMEOUT_MS);

  it('emits json and NOTHING else on stdout, so it survives a pipe', () => {
    const proc = runJson();
    expect(proc.status).toBe(0);
    // Parse stdout whole: trimming it before parsing would accept unpipeable output.
    const parsed = JSON.parse(proc.stdout);
    expect(parsed.findings).toEqual([]);
    expect(proc.stderr).toContain('local reachability check OK');
  }, SPAWN_TIMEOUT_MS);

  it('reports the REAL magnitudes, so a critic that examined nothing fails', () => {
    // Counts are bands (above FLOORS, below the current tree) and relations are exact; do not pin
    // exact counts.
    const proc = runJson();
    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout);
    expect(parsed.scopeFiles).toBeGreaterThanOrEqual(45);
    expect(parsed.shimFiles).toBeGreaterThanOrEqual(32);
    expect(parsed.liveScopeSymbols).toBeGreaterThanOrEqual(45);
    expect(parsed.scopeExportedSymbols).toBeGreaterThanOrEqual(45);
    expect(parsed.filesScanned).toBeGreaterThanOrEqual(320);
    expect(parsed.loadedModules).toBeGreaterThanOrEqual(300);
    expect(parsed.reachableSymbols).toBeGreaterThanOrEqual(2300);
    expect(parsed.modules.length).toBe(parsed.scopeFiles);
    expect(parsed.deadScopeSymbols).toBe(
      parsed.annotatedNoLiveCaller + parsed.annotatedTestOnly
    );
    expect(parsed.liveScopeSymbols + parsed.deadScopeSymbols).toBe(parsed.scopeExportedSymbols);
  }, SPAWN_TIMEOUT_MS);

  it('pins the FLOOR constants, which can be neutralised with no verdict change', () => {
    // Literals on purpose: values derived from FLOORS cannot detect a floor being lowered.
    expect(FLOORS.srcFiles).toBe(250);
    expect(FLOORS.loadedModules).toBe(240);
    expect(FLOORS.reachableSymbols).toBe(900);
    expect(FLOORS.scopeFiles).toBe(40);
    expect(FLOORS.liveScopeSymbols).toBe(40);
    expect(FLOORS.shimFiles).toBe(30);
    expect(Object.keys(FLOORS).length).toBe(6);
  });

  it('refuses a scope that matched nothing, WITHOUT relying on a floor', () => {
    const proc = run(['--scope=src/locale']);
    expect(proc.status).toBe(1);
    expect(proc.stderr).toContain('matched NO files');
    expect(proc.stderr).toContain('cannot report success');
  }, SPAWN_TIMEOUT_MS);

  it('refuses --scope= with an empty value instead of checking the default', () => {
    const proc = run(['--scope=']);
    expect(proc.status).toBe(2);
    expect(proc.stderr).toContain('empty value');
  }, SPAWN_TIMEOUT_MS);

  it('exits 1 when the self-probe fails, proving main consults it', () => {
    const proc = spawnSync('node', ['--experimental-strip-types', SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: SPAWN_TIMEOUT_MS,
      env: { ...process.env, CDKD_SELF_PROBE_FORCE_FAIL: '1' },
    });
    expect(proc.status).toBe(1);
    expect(proc.stderr).toContain('forced failure');
  }, SPAWN_TIMEOUT_MS);

  it('rejects an unrecognized argument instead of silently doing nothing', () => {
    const proc = run(['--scoped=src']);
    expect(proc.status).toBe(2);
    expect(proc.stderr).toContain('Unrecognized argument');
  }, SPAWN_TIMEOUT_MS);

  it('still runs when invoked through a SYMLINK', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-reach-link-'));
    try {
      const link = join(dir, 'link.ts');
      symlinkSync(SCRIPT, link);
      const proc = spawnSync('node', ['--experimental-strip-types', link], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: SPAWN_TIMEOUT_MS,
      });
      expect(proc.status).toBe(0);
      expect(proc.stdout).toContain('local reachability check OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, SPAWN_TIMEOUT_MS);

  it('is registered as a Vite+ task with the cache disabled', () => {
    const config = readFileSync(join(REPO_ROOT, 'vite.config.ts'), 'utf8');
    const entry = config.slice(config.indexOf("'audit:local-reachability:check'"));
    expect(entry).toContain('scripts/check-local-reachability.ts');
    expect(entry.slice(0, entry.indexOf('},'))).toContain('cache: false');
  });

  it('is invoked by CI, not merely registered', () => {
    const ci = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).toContain('vp run audit:local-reachability:check');
  });
});
