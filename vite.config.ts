import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin, type ViteBuilder } from 'vite-plus';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as {
  version: string;
};
// The test pool loads a native addon, so it is imported only when vitest runs
// this config (`VITEST` is set before the config loads). `vp build`, which the
// npm release job runs with publish credentials, never loads it.
const testPool = process.env.VITEST
  ? (await import('vitest-pool-fastforks')).fastForks({
      fallback: process.env.GITHUB_ACTIONS ? 'error' : 'forks',
    })
  : undefined;
// `--shard` split by recorded duration (tests/balanced-sequencer.ts), loaded
// under vitest only for the same reason.
const testSequencer = process.env.VITEST
  ? (await import('./tests/balanced-sequencer.ts')).BalancedSequencer
  : undefined;
const sourceOnlyIgnorePatterns = ['**/*', '!src', '!src/**'];

// The repo's format settings: `vp fmt` (src/) takes them as-is, and the docs
// site's `vize fmt` tasks take them as flags. vize has no flag for trailing
// commas or arrow parens, so in docs/ those follow vize's own defaults.
const formatOptions = {
  semi: true,
  trailingComma: 'es5',
  singleQuote: true,
  printWidth: 100,
  tabWidth: 2,
  useTabs: false,
  arrowParens: 'always',
  endOfLine: 'lf',
} as const;
const vizeFormatFlags = [
  '--no-config',
  `--single-quote=${formatOptions.singleQuote}`,
  `--print-width ${formatOptions.printWidth}`,
  `--tab-width ${formatOptions.tabWidth}`,
  `--use-tabs=${formatOptions.useTabs}`,
  ...(formatOptions.semi ? [] : ['--no-semi']),
].join(' ');
const DOCS_SOURCES = "'docs/_site/**/*.vue' 'docs/_site/**/*.ts'";

const getVpCommand = (): string => {
  const localCommand = resolve(
    __dirname,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'vp.cmd' : 'vp'
  );

  return existsSync(localCommand) ? localCommand : 'vp';
};

const isWatchBuild = (): boolean => process.argv.includes('--watch') || process.argv.includes('-w');

const runVpPack = (): void => {
  const result = spawnSync(getVpCommand(), ['pack', ...(isWatchBuild() ? ['--watch'] : [])], {
    cwd: __dirname,
    env: process.env,
    shell: process.platform === 'win32',
    stdio: 'inherit',
  });

  if (result.error) {
    throw result.error;
  }

  if (result.signal) {
    throw new Error(`vp pack was terminated by signal ${result.signal}`);
  }

  if (result.status !== 0) {
    throw new Error(`vp pack exited with code ${result.status ?? 1}`);
  }
};

const cdkdBuildPlugin: Plugin = {
  name: 'cdkd:vp-build',
  async buildApp(builder: ViteBuilder) {
    runVpPack();

    for (const environment of Object.values(builder.environments)) {
      environment.isBuilt = true;
    }
  },
};

export default defineConfig({
  plugins: [cdkdBuildPlugin],

  staged: {
    "*": "vp check --fix"
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, './src'),
    },
  },

  test: {
    // TypeScript through an external ESM re-export instead of Vitest's CJS
    // interop Proxy, whose trap on every `ts.*` access slowed the scripts' AST
    // walkers ~5x (the slowest script suites); see tests/typescript-v6-binding.mjs.
    alias: [{ find: /^typescript-v6$/, replacement: resolve(__dirname, 'tests/typescript-v6-binding.mjs') }],
    server: { deps: { external: [/tests\/typescript-v6-binding\.mjs$/] } },
    globals: true,
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    // Reset every mock before each test (issue #6928): it drains a `*Once`
    // primer a test left unconsumed, which `clearAllMocks` does not, so the
    // primer cannot shift a later test's calls. It also wipes any default set
    // outside `beforeEach` / a test, which `vi.fn(impl)` survives;
    // `scripts/check-module-scope-mock-defaults.ts` refuses such a default.
    mockReset: true,
    // Materialises the gitignored docs/changelog-cdkd.md before any suite
    // runs. Two suites read it by PATH -- a link-target check cannot be
    // satisfied in memory -- and a fresh clone does not have it, so both were
    // measured RED without this and green locally only by accident. It runs
    // whatever the entry point, which a task `dependsOn` does not: `vp test
    // run` invokes vitest directly. See the file's own header.
    // run-tmpdir-setup points TMPDIR at a per-run directory and removes it at
    // the end, so suites that never clean their mkdtemp dirs leak nothing.
    // full-suite-lock-setup runs FIRST: a large run (more than LARGE_RUN_FILES
    // files) waits for any other on the machine (parallel lanes crashed the
    // host), and it must read the
    // shared temp root before run-tmpdir-setup moves TMPDIR.
    globalSetup: [
      './tests/full-suite-lock-setup.ts',
      './tests/assemble-changelog-setup.ts',
      './tests/run-tmpdir-setup.ts',
    ],
    // The lock above serializes large runs but does not narrow one: vitest's
    // default is `cpus - 1` forks, many spawning the paste harness's bash and
    // zsh per span. A single full run at that width froze a 15-cpu, 48 GB host
    // within seconds of starting, while the same suite at 4 forks had just
    // completed on it. So a local run takes half the available parallelism,
    // never fewer than 4. Measured 2026-11-23 on a 12-core Mac, full suite of
    // 2,728 files, with another heavy session running concurrently: 4 workers
    // took 801 s and 6 workers 561 s (-30%), both green with no `[vitest-pool]`
    // worker loss, peak 1-min load 13.4 vs 13.7, minimum free memory 37% vs
    // 40%. Hosts with more cores are extrapolated from that one measurement;
    // the full-suite lock still allows one large run per machine. Any
    // non-empty CI keeps the default (sharded runners, nothing else on them);
    // an explicit `--maxWorkers` still overrides this.
    // Each test file gets a fresh Node.js environment inside a REUSED child
    // process instead of a new process, isolated as `forks` isolates it. The
    // suite is ~3,200 small files, so per-file startup dominates: on the same
    // commit, 4 CI shards took 2,370 s on Node 24 + `forks` and 1,840 s on
    // Node 26 + this pool (go-to-k/cdkd#7803; 9-20% of that from the pool
    // alone across three runs). It needs Node ^26.11 (`.node-version`); on an
    // older Node it warns and runs `forks`, so a contributor on Node 24 still
    // gets a correct, slower run. GitHub Actions refuses instead: a silent
    // fallback there would lose the speed-up with every check still green.
    // Keyed on `GITHUB_ACTIONS`, not `CI`, which the remote-exec VMs set too.
    pool: testPool,
    sequence: { sequencer: testSequencer },
    maxWorkers: process.env.CI ? undefined : Math.max(4, Math.floor(availableParallelism() / 2)),
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/**',
        'dist/**',
        '**/*.config.ts',
        '**/*.d.ts',
        'tests/**',
        'vite.config.ts',
      ],
    },
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: ['node_modules', 'dist'],
    typecheck: {
      enabled: true,
      checker: 'tsc',
      tsconfig: './tsconfig.test.json',
      include: ['tests/**/*.test-d.ts', 'src/**/*.test-d.ts'],
    },
  },

  lint: {
    env: {
      node: true,
      es2022: true,
      vitest: true,
    },
    plugins: ['typescript', 'promise', 'vitest', 'eslint'],
    ignorePatterns: sourceOnlyIgnorePatterns,
    options: {
      typeAware: true,
      typeCheck: true,
    },
    rules: {
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      // We use void to mark deliberately ignored bindings. Removing it leaves a bare expression.
      '@typescript-eslint/no-meaningless-void-operator': 'off',
      'no-console': 'off',
    },
  },

  fmt: {
    ...formatOptions,
    sortPackageJson: false,
    ignorePatterns: sourceOnlyIgnorePatterns,
  },

  pack: {
    entry: {
      index: 'src/index.ts',
      cli: 'src/cli/index.ts',
    },
    outDir: 'dist',
    platform: 'node',
    // The shipped runtime floor. Kept in lockstep with `package.json`
    // `engines.node`, the `runtime-compat` CI matrix and the docs by
    // `tests/unit/scripts/node-floor-sync.test.ts` (issue #3037).
    target: 'node22',
    format: 'esm',
    fixedExtension: false,
    dts: true,
    sourcemap: true,
    minify: false,
    // Package size, not behavior. The maps keep their mappings, so
    // `node --enable-source-maps` still reports `src/*.ts` line numbers; only
    // the embedded copy of every source file goes. JSDoc blocks are dropped
    // from the JS (legal and `@__PURE__`-style annotations stay). The emitted
    // tokens are unchanged, but a dropped block takes its lines with it, so
    // dist line numbers shift; source-mapped `src/*.ts` lines do not.
    outputOptions: {
      sourcemapExcludeSources: true,
      comments: { legal: true, annotation: true, jsdoc: false },
    },
    // No entry chunk gains exports. The default lets the bundler move a module
    // shared by `cli.js` and a lazy chunk INTO `cli.js` (it has no exports of
    // its own), so that chunk then imports `cli.js`, and anything loading it
    // outside the CLI runs the CLI's top-level main() on its own argv (#6601).
    // Fenced by tests/unit/cli/dist-entry-chunks.test.ts.
    inputOptions: {
      preserveEntrySignatures: 'strict',
    },
    define: {
      __CDKD_VERSION__: JSON.stringify(pkg.version),
    },
    deps: {
      neverBundle: [/^@aws-sdk\//, 'archiver', 'commander', 'graphlib', 'p-limit'],
    },
  },

  run: {
    // Off at the ROOT as well as per task. Every task below carries
    // `cache: false` and `tests/unit/scripts/vite-task-cache.test.ts` fences
    // that, but a task added later inherits this switch before it inherits any
    // fence, so the two are belt and braces rather than a duplication: the
    // switch makes a new task safe by default, the per-task flags keep the
    // policy visible where it is read, and the fence keeps them from being
    // quietly dropped.
    cache: {
      tasks: false,
    },
    tasks: {
      build: {
        command: 'vp build',
        cache: false,
      },
      dev: {
        command: 'vp pack --watch',
        cache: false,
      },
      // Documentation site (https://cdkd.dev, Ox Content SSG). Separate config
      // file because this root config's buildApp hook claims every environment
      // as built — see the header comment in docs/_site/vite.config.ts.
      // Assembles docs/changelog-cdkd.md from changelog.d/ (issue
      // go-to-k/cdkd#2779). The output is GITIGNORED -- committing it would
      // restore the single shared anchor the fragment layout exists to remove
      // -- so anything that reads the shipped document has to build it first.
      // The three docs tasks below depend on it for that reason; the unit
      // suite does NOT, because those tests assemble in memory instead. That
      // is deliberate: `vp test run` is the canonical test command and it
      // invokes vitest directly, so a `dependsOn` here would never fire for it.
      'gen:unit-timings': {
        command: 'node scripts/refresh-unit-timings.ts',
        cache: false,
      },
      'gen:changelog': {
        command: 'node scripts/assemble-changelog.ts',
        cache: false,
      },
      'docs:dev': {
        command: 'vp dev --config docs/_site/vite.config.ts',
        dependsOn: ['gen:changelog'],
        cache: false,
      },
      'docs:build': {
        command: 'vp build --config docs/_site/vite.config.ts',
        dependsOn: ['gen:changelog'],
        cache: false,
      },
      'docs:preview': {
        command: 'vp preview --config docs/_site/vite.config.ts',
        dependsOn: ['gen:changelog'],
        cache: false,
      },
      // The docs site's Vue toolchain is vize, configured here rather than in
      // a vize.config file: the opinionated lint preset, the format settings
      // above, and docs/_site/tsconfig.json (strict, from the root tsconfig).
      // `vp lint` / `vp fmt` / `vp check` cover src/ only.
      'vue:lint': {
        command: 'vize lint --no-config --preset opinionated docs/_site',
        cache: false,
      },
      'vue:fmt': {
        command: `vize fmt --write ${vizeFormatFlags} ${DOCS_SOURCES}`,
        cache: false,
      },
      'vue:fmt:check': {
        command: `vize fmt --check ${vizeFormatFlags} ${DOCS_SOURCES}`,
        cache: false,
      },
      'vue:check': {
        command: 'vize check --no-config --tsconfig docs/_site/tsconfig.json',
        cache: false,
      },
      // `vp run check` is CI's required step and `/check` step 1 calls it "the
      // EXACT command CI runs", so its verdict is evidence twice over. The task
      // cache did not invalidate on a `src/**` change for `typecheck` (verified,
      // see that task below), and this task runs the same type-check.
      check: {
        command: 'vp check',
        cache: false,
      },
      // NOT cached, for the same reason `typecheck` / `typecheck:test` below
      // are not: a correctness gate must never replay a
      // cached green. The cache cost two distinct false greens here rather than
      // one.
      //
      // 1. A REPLAY. A repeat invocation printed the previous run's summary
      //    verbatim -- same counts, same duration, same `Start at` -- with
      //    `cache hit, NNs saved` appended BELOW the green block, where a
      //    `tail` does not reach. The task key also ignores env vars, so a run
      //    under `CDKD_EXPECT_DIST=1` could be answered by one without it.
      // 2. A SILENT NO-OP. When the Vite+ cache encoder overflows its 4 MB
      //    preallocation while serialising this task's inputs, the lookup fails,
      //    NOTHING runs, no `Test Files` summary is printed, and the process
      //    exits 0 -- so `/check` would record its commit-gate marker over a
      //    suite that never executed. Reproduced on this repo 2026-08-30
      //    (`needed 6871312 bytes`) and recorded four separate times since
      //    2026-05-16, each time diagnosed from scratch.
      //
      // The cache bought a replay of a run whose inputs had not changed, which
      // in the dev loop is a run nobody makes. `check` / `lint` / `format:check`
      // / `verify` were the other four still caching and are uncached for the
      // same reason -- after this, NO task in this file caches, which is the
      // honest end state: every one of them either produces a verdict that is
      // read as evidence, or regenerates an artifact whose freshness is the
      // whole point.
      test: {
        command: 'vp test run',
        cache: false,
      },
      'test:watch': {
        command: 'vp test watch',
        cache: false,
      },
      'test:coverage': {
        command: 'vp test run --coverage',
        cache: false,
      },
      // Issue #6928 — no mock default where `mockReset: true` (above) wipes it
      // (module scope, a describe body, a vi.mock factory, vi.hoisted,
      // beforeAll / afterAll / afterEach). The unit suite
      // (`module-scope-mock-defaults.test.ts`) is what CI enforces; this is the
      // same verdict from the command line.
      'audit:module-scope-mock-defaults:check': {
        command: 'node --experimental-strip-types scripts/check-module-scope-mock-defaults.ts --check',
        cache: false,
      },
      // A replay measured 2026-08-30: two consecutive `vp run lint` printed a
      // byte-identical summary with `cache hit, 1.23s saved` BELOW it, where a
      // `tail` does not reach.
      lint: {
        command: 'vp lint',
        cache: false,
      },
      'lint:fix': {
        command: 'vp lint --fix',
        cache: false,
      },
      format: {
        command: 'vp fmt',
        cache: false,
      },
      'format:check': {
        command: 'vp fmt --check',
        cache: false,
      },
      typecheck: {
        command: 'tsc --project tsconfig.json --noEmit',
        // Same reason as `typecheck:test` below: Vite+'s task cache does not
        // invalidate on a `src/**` change, so a stale green replays as a
        // "cache hit" even after a real type error is introduced (verified).
        // A type-check gate must never be skipped by the cache.
        cache: false,
      },
      // `vp check` (and the `typecheck` task above) type-check only
      // tsconfig.json, whose `include` is `src/**` + `types/**` and whose
      // `exclude` drops `**/*.test.ts`. Test files were therefore never
      // type-checked by any gate — a wrong `import type` or a mock whose
      // shape no longer matches the real type slipped through both `vp check`
      // and `vp test` (whose "Type Errors" line only covers `*.test-d.ts`).
      // This task closes that hole by checking the test project explicitly;
      // CI runs it as its own step (issue #1133).
      'typecheck:test': {
        command: 'tsc --project tsconfig.test.json --noEmit',
        // Must NOT be cached: Vite+'s task cache did not invalidate on a
        // `tests/**/*.test.ts` content change (a deliberate bad-import break
        // replayed as a green "cache hit"), which would let exactly the
        // errors this gate exists to catch slip through both locally and in
        // CI. A ~1s type-check is cheap insurance against a false green.
        cache: false,
      },
      // Chains four gates, so a cache hit on the CHAIN would report all four
      // green without running any of them -- the same hazard one level up.
      verify: {
        command: 'vp run check && vp run typecheck:test && vp test run && vp run build',
        cache: false,
      },
      // The `.claude/hooks/**` smoke tests, run under every bash on the
      // machine. Before issue #1477 no task and no CI job ran them at all,
      // so a suite could rot unnoticed — a per-gate suite was
      // failing 3 of its 17 cases under macOS's system bash 3.2, and
      // #1458 shipped a bash-4-only `mapfile` into the shared matcher that
      // only an explicit `/bin/bash` run would have caught. NOT part of
      // `vp run check` / `verify`: the suites build throwaway git repos and
      // take ~6 minutes, which is the wrong cost for the inner dev loop.
      // `.github/workflows/hooks.yml` runs this on any `.claude/hooks/**`
      // change.
      'test:hooks': {
        command: 'bash .claude/hooks/run-tests.sh',
        // A correctness gate must never replay a cached green: the task's
        // inputs are shell scripts outside any source glob Vite+ tracks.
        cache: false,
      },
      'runtime:smoke': {
        command: 'node dist/cli.js --version',
        dependsOn: ['build'],
        cache: false,
      },
      'audit:coverage': {
        command: 'node scripts/audit-provider-coverage.ts',
        cache: false,
      },
      'audit:coverage:regenerate': {
        command: 'node scripts/audit-provider-coverage.ts --regenerate',
        cache: false,
      },
      'audit:coverage:check': {
        command: 'node scripts/audit-provider-coverage.ts --check',
        cache: false,
      },
      // Tier-2 stateful-candidate derivation (issue #2553) — the third lower
      // bound on `STATEFUL_TYPES`, and the only one that reads the
      // Cloud-Control-routed population. Same shape as `audit:coverage` above
      // and excluded from `gen:all-matrices` for the same reason: the
      // regeneration needs AWS credentials and issues a `DescribeType` per
      // tier-2 type. `:rederive` re-runs the signal derivation offline against
      // the gitignored `.cache/cfn-tier2-schemas/` corpus, which is what a
      // signal change actually needs; `:check` is the offline half `/verify-pr`
      // and `tests/unit/scripts/stateful-candidates.test.ts` can afford.
      'audit:stateful-candidates': {
        command: 'node scripts/audit-stateful-candidates.ts',
        cache: false,
      },
      'audit:stateful-candidates:regenerate': {
        command: 'node scripts/audit-stateful-candidates.ts --regenerate',
        cache: false,
      },
      'audit:stateful-candidates:rederive': {
        command: 'node scripts/audit-stateful-candidates.ts --rederive',
        cache: false,
      },
      'audit:stateful-candidates:check': {
        command: 'node scripts/audit-stateful-candidates.ts --check',
        cache: false,
      },
      'audit:aws-client-defaults:check': {
        command: 'node scripts/check-aws-client-defaults.ts --check',
        cache: false,
      },
      'audit:raw-log-interpolation:check': {
        command: 'node scripts/check-raw-log-interpolation.ts --check',
        cache: false,
      },
      'integ-coverage': {
        command: 'node --experimental-strip-types scripts/build-integ-coverage-matrix.ts',
        cache: false,
      },
      'cli-flag-coverage': {
        command: 'node --experimental-strip-types scripts/build-cli-flag-coverage-matrix.ts',
        cache: false,
      },
      'scenario-coverage': {
        command: 'node --experimental-strip-types scripts/build-scenario-coverage-matrix.ts',
        cache: false,
      },
      'integ-ledger-normalize': {
        command: 'node --experimental-strip-types scripts/normalize-integ-ledger.ts',
        cache: false,
      },
      // `.codex/agents/*.toml` from the canonical `.claude/agents/*.md`; drift fails
      // tests/unit/scripts/codex-parity.test.ts.
      'gen:codex-agents': {
        command: 'node --experimental-strip-types scripts/gen-codex-agents.ts',
        cache: false,
      },
      'gen:unsupported-types': {
        command: 'node --experimental-strip-types scripts/gen-unsupported-types.ts',
        cache: false,
      },
      'gen:property-coverage': {
        command: 'node --experimental-strip-types scripts/gen-property-coverage.ts',
        cache: false,
      },
      'gen:nested-required': {
        command: 'node --experimental-strip-types scripts/gen-nested-required.ts',
        cache: false,
      },
      'gen:top-level-required': {
        command: 'node --experimental-strip-types scripts/gen-top-level-required.ts',
        cache: false,
      },
      'gen:property-shape': {
        command: 'node --experimental-strip-types scripts/gen-property-shape.ts',
        cache: false,
      },
      'gen:closed-object-members': {
        command: 'node --experimental-strip-types scripts/gen-closed-object-members.ts',
        cache: false,
      },
      // go-to-k/cdkd#7896: every registry type's single-scalar property paths,
      // the table `schema-scalar-coerce.ts` converts template scalars by.
      'gen:property-scalar-types': {
        command: 'node --experimental-strip-types scripts/gen-property-scalar-types.ts',
        cache: false,
      },
      // go-to-k/cdkd#7271: every registry type's `insertionOrder: false` array
      // paths, the Cloud Control provider's unordered drift answer.
      'gen:unordered-paths': {
        command: 'node --experimental-strip-types scripts/gen-unordered-paths.ts',
        cache: false,
      },
      'gen:enrichment-coverage': {
        command: 'node --experimental-strip-types scripts/gen-enrichment-coverage.ts',
        cache: false,
      },
      'audit:enrichment-coverage:check': {
        command: 'node --experimental-strip-types scripts/gen-enrichment-coverage.ts --check',
        cache: false,
      },
      'gen:sdk-attr-coverage': {
        command: 'node --experimental-strip-types scripts/gen-sdk-attr-coverage.ts',
        cache: false,
      },
      'audit:sdk-attr-coverage:check': {
        command: 'node --experimental-strip-types scripts/gen-sdk-attr-coverage.ts --check',
        cache: false,
      },
      // go-to-k/cdkd#7366: what each SDK provider's create sends for an omitted
      // property the SDK requires and CloudFormation fills. Offline (installed
      // SDK models + schema fixtures + aws-service-spec); `:check` fails on an
      // unmapped site and on stale output.
      'gen:sdk-create-defaults': {
        command: 'node --experimental-strip-types scripts/gen-sdk-create-defaults.ts',
        cache: false,
      },
      'audit:sdk-create-defaults:check': {
        command: 'node --experimental-strip-types scripts/gen-sdk-create-defaults.ts --check',
        cache: false,
      },
      // Issue #3735: the Fn::GetAtt names that are also writable properties,
      // from the pinned `@aws-cdk/aws-service-spec` devDependency. Offline, so
      // it is chained into `gen:all-matrices` (CI's staleness guard); `:check`
      // is the same comparison without writing.
      'gen:getatt-attributes': {
        command: 'node --experimental-strip-types scripts/gen-getatt-attributes.ts',
        cache: false,
      },
      'audit:getatt-attributes:check': {
        command: 'node --experimental-strip-types scripts/gen-getatt-attributes.ts --check',
        cache: false,
      },
      // Issue #7391: the Fn::GetAtt attribute paths whose value is a
      // credential, from the reviewed classification over the same spec.
      // Chained into `gen:all-matrices`: an unclassified credential-looking
      // attribute a spec bump adds throws there, failing CI.
      'gen:credential-attributes': {
        command: 'node --experimental-strip-types scripts/gen-credential-attributes.ts',
        cache: false,
      },
      'audit:credential-attributes:check': {
        command: 'node --experimental-strip-types scripts/gen-credential-attributes.ts --check',
        cache: false,
      },
      'gen:update-wrap-coverage': {
        command: 'node --experimental-strip-types scripts/gen-update-wrap-coverage.ts',
        cache: false,
      },
      'audit:update-wrap-coverage:check': {
        command: 'node --experimental-strip-types scripts/gen-update-wrap-coverage.ts --check',
        cache: false,
      },
      // Issue #6611: every handled property of an SDK provider is read on its
      // update() path or replaces, so a change cannot be dropped silently.
      'gen:update-path-coverage': {
        command: 'node --experimental-strip-types scripts/gen-update-path-coverage.ts',
        cache: false,
      },
      'audit:update-path-coverage:check': {
        command: 'node --experimental-strip-types scripts/gen-update-path-coverage.ts --check',
        cache: false,
      },
      // Issue #6696: every handled property of an SDK provider is returned by
      // its drift readback, declared unreadable, or in the committed baseline.
      'gen:drift-readback-coverage': {
        command: 'node --experimental-strip-types scripts/gen-drift-readback-coverage.ts',
        cache: false,
      },
      'audit:drift-readback-coverage:check': {
        command: 'node --experimental-strip-types scripts/gen-drift-readback-coverage.ts --check',
        cache: false,
      },
      // Issue #7001: every read-only GetAtt attribute is classified for whether
      // an in-place update moves it (SDK types by hand, Cloud Control types by
      // rule or the committed baseline).
      'gen:in-place-attr-coverage': {
        command: 'node --experimental-strip-types scripts/gen-in-place-attr-coverage.ts',
        cache: false,
      },
      'audit:in-place-attr-coverage:check': {
        command: 'node --experimental-strip-types scripts/gen-in-place-attr-coverage.ts --check',
        cache: false,
      },
      // Issue #7132: every provider call the SDK model marks asynchronous is
      // classified for whether the provider waits for it.
      'gen:async-operation-waits': {
        command: 'node --experimental-strip-types scripts/gen-async-operation-waits.ts',
        cache: false,
      },
      'audit:async-operation-waits:check': {
        command: 'node --experimental-strip-types scripts/gen-async-operation-waits.ts --check',
        cache: false,
      },
      // Issue #7070: the spec-replacement candidates measured as replacing,
      // unioned with the schema's create-only paths. Offline; the registry
      // snapshot it reads is refreshed by the network-only task below, which
      // is outside `gen:all-matrices` like `gen:cfn-schemas-from-zip`.
      'gen:spec-replacement-properties': {
        command: 'node --experimental-strip-types scripts/gen-spec-replacement-properties.ts',
        cache: false,
      },
      'audit:spec-replacement-properties:check': {
        command:
          'node --experimental-strip-types scripts/gen-spec-replacement-properties.ts --check',
        cache: false,
      },
      'gen:cfn-registry-create-only-paths': {
        command: 'node --experimental-strip-types scripts/refresh-registry-create-only-paths.ts',
        cache: false,
      },
      // go-to-k/cdkd#7061 slice (c): every type's write-only and secret-named
      // property paths, read OFFLINE by the schema redaction invariant.
      // Network-only, refreshed daily beside the create-only snapshot.
      'gen:cfn-registry-secret-paths': {
        command: 'node --experimental-strip-types scripts/refresh-registry-secret-paths.ts',
        cache: false,
      },
      // go-to-k/cdkd#7271: every type's `insertionOrder: false` array paths,
      // rendered by `gen:unordered-paths`. Network-only, refreshed daily
      // beside the create-only snapshot.
      'gen:cfn-registry-unordered-paths': {
        command: 'node --experimental-strip-types scripts/refresh-registry-unordered-paths.ts',
        cache: false,
      },
      // go-to-k/cdkd#7896: every type's single-scalar property paths, rendered
      // by `gen:property-scalar-types`. Network-only, refreshed daily beside
      // the create-only snapshot.
      'gen:cfn-registry-scalar-types': {
        command: 'node --experimental-strip-types scripts/refresh-registry-scalar-types.ts',
        cache: false,
      },
      // go-to-k/cdkd#8095: every type's optional, writable top-level name
      // properties, the rows cc-handler-name-first-letter-8086.test.ts decides.
      // Network-only, run by the daily schema-refresh job.
      'gen:cfn-registry-optional-names': {
        command: 'node --experimental-strip-types scripts/refresh-registry-optional-names.ts',
        cache: false,
      },
      // go-to-k/cdkd#8047: every property the CloudFormation reference marks
      // "Updates are not supported", a spec-replacement candidate source the
      // spec drops. Network-only, refreshed by the schema-refresh job on
      // Mondays and on a manual dispatch.
      'gen:cfn-docs-updates-not-supported': {
        command: 'node --experimental-strip-types scripts/refresh-cfn-docs-updates-not-supported.ts',
        cache: false,
      },
      // Issue #6676: the measured table of Cloud Control update paths; every type
      // measured as refusing has a registered fix or a recorded exemption.
      'gen:cc-update-measurements': {
        command: 'node --experimental-strip-types scripts/gen-cc-update-measurements.ts',
        cache: false,
      },
      'gen:property-removals': {
        command: 'node --experimental-strip-types scripts/gen-property-removals.ts',
        cache: false,
      },
      'gen:cc-update-measurements:check': {
        command: 'node --experimental-strip-types scripts/gen-cc-update-measurements.ts --check',
        cache: false,
      },
      // Issue #8241: the registry captures against @aws-cdk/aws-service-spec. The
      // writer only drops cleared lines of scripts/registry-spec-gap-baseline.txt.
      'gen:registry-spec-gap': {
        command: 'node --experimental-strip-types scripts/registry-spec-gap.ts',
        cache: false,
      },
      'gen:registry-spec-gap:check': {
        command: 'node --experimental-strip-types scripts/registry-spec-gap.ts --check',
        cache: false,
      },
      // Issue #6612: every compound-id type has a decided CloudFormation `Ref`
      // (a segment mapping, or a recorded "compound" / "no Ref" / ... with source).
      'gen:ref-segment-coverage': {
        command: 'node --experimental-strip-types scripts/gen-ref-segment-coverage.ts',
        cache: false,
      },
      'audit:ref-segment-coverage:check': {
        command: 'node --experimental-strip-types scripts/gen-ref-segment-coverage.ts --check',
        cache: false,
      },
      // Issue #6656: every property change an SDK provider's update() meets by
      // replacing the resource is a replacement in `cdkd diff` too.
      'gen:provider-replace-branches': {
        command: 'node --experimental-strip-types scripts/gen-provider-replace-branches.ts',
        cache: false,
      },
      'audit:provider-replace-branches:check': {
        command: 'node --experimental-strip-types scripts/gen-provider-replace-branches.ts --check',
        cache: false,
      },
      // go-to-k/cdkd#7313: every rollback replay outcome has a row saying what it
      // leaves in the record and the journal (the invariant test runs each).
      'gen:rollback-outcomes': {
        command: 'node --experimental-strip-types scripts/gen-rollback-outcomes.ts',
        cache: false,
      },
      'audit:rollback-outcomes:check': {
        command: 'node --experimental-strip-types scripts/gen-rollback-outcomes.ts --check',
        cache: false,
      },
      // go-to-k/cdkd#7372: what every SDK provider's create does on a key another
      // record of the stack holds; a create landing on a held object needs a guard.
      'gen:held-key-creates': {
        command: 'node --experimental-strip-types scripts/gen-held-key-creates.ts',
        cache: false,
      },
      'gen:unreviewed-safety': {
        command: [
          'node --experimental-strip-types scripts/gen-unreviewed-safety.ts',
          'node --experimental-strip-types scripts/sibling-owned-candidates.ts',
          'vp fmt src/provisioning/unreviewed-safety.generated.ts src/provisioning/unreviewed-sibling-writers.generated.ts',
        ].join(' && '),
        cache: false,
      },
      'audit:held-key-creates:check': {
        command: 'node --experimental-strip-types scripts/gen-held-key-creates.ts --check',
        cache: false,
      },
      // Re-captures tests/fixtures/cfn-primary-identifiers.json (and, for #8105,
      // cfn-create-handler-verbs.json; for #8172, cfn-delete-handler-actions.json; for #8241,
      // cfn-create-handler-actions.json) from AWS's
      // public schema bundle (network, no AWS identity). NOT in CI or
      // gen:all-matrices: the capture is the oracle the critic reads.
      'gen:ref-segment-identifiers': {
        command: 'node --experimental-strip-types scripts/gen-ref-segment-coverage.ts --refresh-identifiers',
        cache: false,
      },
      // Re-captures the AWS CLI's removed-command table into
      // tests/fixtures/aws-cli-removed-commands.json (issue #1402). Needs a
      // locally installed AWS CLI v2, so it is deliberately NOT wired into CI:
      // the committed capture is the oracle, and a `--check` in CI would go red
      // whenever AWS ships a CLI that removes one more command — noise on a
      // schedule nobody controls. Run it by hand after an AWS CLI upgrade.
      'gen:aws-cli-removals': {
        command: 'node --experimental-strip-types scripts/refresh-aws-cli-removals.ts',
        cache: false,
      },
      'audit:aws-cli-removals:check': {
        command: 'node --experimental-strip-types scripts/refresh-aws-cli-removals.ts --check',
        cache: false,
      },
      // Re-captures every registered type's CFn schema fixture from AWS's
      // PUBLIC schema bundle — no AWS credentials — rewriting ONLY the fixtures
      // that actually drifted (`generatedAt`-only churn excluded). This is what
      // `.github/workflows/cfn-schema-refresh.yml` runs daily; issue #2718.
      //
      // NOT in `gen:all-matrices` and NOT a `--check` in CI, for the reason
      // written above `gen:aws-cli-removals`: the committed capture is the
      // oracle, and a staleness check on main would go red whenever AWS
      // publishes a property — noise on a schedule nobody controls. That
      // argument is about reddening MAIN; a scheduled job whose red is confined
      // to its own PR, on a cadence this repo chose, is the shape it leaves
      // open. Run it by hand to pull a refresh forward between cycles.
      //
      // Types the public bundle does not carry (measured: the two
      // `AWS::BedrockAgentCore::*` ones) are skipped with their fixtures left
      // untouched and still need `node scripts/refresh-cfn-schemas.mjs
      // '<AWS::Service::Type>'`, which uses the authenticated DescribeType path.
      'gen:cfn-schemas-from-zip': {
        // `--experimental-strip-types`: the script imports a `.ts` leaf from
        // src/ (issue #3718), which Node below 22.18 loads only with the flag;
        // on newer Node it is the default and the flag a no-op.
        command: 'node --experimental-strip-types scripts/refresh-cfn-schemas.mjs --from-zip',
        cache: false,
      },
      'gen:nested-key-coverage': {
        command: 'node --experimental-strip-types scripts/gen-nested-key-coverage.ts',
        cache: false,
      },
      'audit:nested-key-coverage:check': {
        command: 'node --experimental-strip-types scripts/gen-nested-key-coverage.ts --check',
        cache: false,
      },
      // Issues #2040 / #2075 — every `catch` site under src/ that wraps an AWS error must
      // thread it as `cause`, or `isTransientServerError` / `isThrottlingError`
      // / `isMarkedNonRetryable` (all of which walk `.cause`) are INERT for that
      // call and the same AWS failure is retryable in one provider and terminal
      // in another. `cache: false` for the same reason `typecheck` carries it:
      // a checker whose green can be replayed from cache is a false assurance —
      // it would report "no dropped causes" without having looked.
      'audit:provider-error-cause:check': {
        command: 'node --experimental-strip-types scripts/check-provider-error-cause.ts',
        cache: false,
      },
      // Issue #6713 — a replaced resource's old copy is deleted only in the
      // deploy's cleanup phase, or at a site on the reviewed exception list.
      // `cache: false` for the sibling critics' reason.
      'audit:replaced-delete-deferral:check': {
        command: 'node --experimental-strip-types scripts/check-replaced-delete-deferral.ts',
        cache: false,
      },
      // Issue #2053 — every `withRetry` under `src/provisioning/**` must thread
      // `isInterrupted` / `onInterrupted`. `withRetry` is the ONLY thing that
      // polls an interrupt DURING a backoff (the engine, `destroy-runner.ts`
      // and `rollback-executor.ts` all poll only BETWEEN operations), so a call
      // that omits the pair leaves Ctrl-C dead for its whole schedule — and on
      // the destroy path `withResourceTimeout` has by then abandoned the
      // promise, so the loop keeps issuing writes behind a run the user was
      // told had ended. `cache: false` for the same reason the sibling critic
      // carries it: a green that can be replayed from cache is a checker
      // reporting "all threaded" without having looked.
      'audit:withretry-interrupt:check': {
        command: 'node --experimental-strip-types scripts/check-withretry-interrupt.ts',
        cache: false,
      },
      // Issue #2802 — every read of a bag keyed by TEMPLATE text must be
      // own-key. A CloudFormation template supplies logical ids, parameter and
      // condition names, mapping keys, attribute names and dynamic-reference
      // JSON keys, so reading one off a plain object walks the prototype chain
      // and a name like `constructor` answers where no entry exists. Each
      // instance is a WRONG RESULT, not a refusal. Four review rounds on
      // PR #2777 each surfaced sites the last had missed, which is what made
      // this mechanical rather than a checklist item. `cache: false` for the
      // sibling critics' reason: a green replayed from cache is a checker
      // reporting "all guarded" without having looked.
      'audit:template-keyed-bag-reads:check': {
        command: 'node --experimental-strip-types scripts/check-template-keyed-bag-reads.ts',
        cache: false,
      },
      // Issue #2178 — a provider interpolating a `properties`-derived value into
      // a message must mask it BEFORE `JSON.stringify`, not after. Masking the
      // finished message cannot recover it: `JSON.stringify` escapes `"` / `\` /
      // newlines so the secret no longer OCCURS in the line, and a message is
      // always longer than the value inside it so only `maskSecretsInText`'s
      // >= 4-character SUBSTRING arm is reachable. The rule has been prose since
      // issue #1932 and was violated anyway in files already hardened for it
      // (issue #2176), which is what turns it into a mechanical check. The
      // classifier is DATAFLOW-aware, so a mask applied upstream of the
      // stringify passes. `cache: false` for the same reason the two critics
      // above carry it: a green that can be replayed from cache is a checker
      // reporting "all masked" without having looked.
      'audit:provider-secret-mask:check': {
        command: 'node --experimental-strip-types scripts/check-provider-secret-mask.ts',
        cache: false,
      },
      // Issue #2228 — every exported value symbol with a cdkd-authored body under
      // `src/local/**` must be transitively reachable from a shipped entry point,
      // or carry `@no-live-caller` / `@test-only-export` saying it is not. Half of
      // that directory is a re-export surface over cdk-local and the boundary has
      // moved repeatedly; what a move leaves behind still compiles and still has
      // passing tests, so a fix landing in the orphan ships as a NO-OP with every
      // gate green (issue #2203 did exactly that). The rule is symbol-level, not
      // module-level, because a module can HAVE a live importer and still run
      // nothing. `cache: false` for the same reason the critics above carry it: a
      // green replayed from cache is a checker reporting "all reachable" without
      // having looked.
      'audit:local-reachability:check': {
        command: 'node --experimental-strip-types scripts/check-local-reachability.ts',
        cache: false,
      },
      // Regenerates EVERY CI-enforced matrix in one shot, so `/verify-pr` (and
      // anyone about to push) can check freshness without knowing the list.
      //
      // The list used to live only in `.claude/skills/verify-pr/SKILL.md`, and
      // it drifted: CI grew to NINE staleness guards while the skill still
      // named four. Issue #1417 — a private method rename staled
      // a generated matrix, `/verify-pr` reported clean, and CI failed.
      // `tests/unit/scripts/matrix-regen-coverage.test.ts` pins this task
      // against the guards actually present in `.github/workflows/ci.yml`, so a
      // NEW matrix cannot be added to CI without also landing here.
      //
      // Deliberately excludes `audit:coverage:regenerate` (needs AWS creds,
      // 10-30 min) and `gen:aws-cli-removals` (needs a local AWS CLI); neither
      // is a CI staleness guard.
      'gen:all-matrices': {
        command: [
          'vp run integ-coverage',
          'vp run scenario-coverage',
          'vp run cli-flag-coverage',
          'vp run gen:unsupported-types',
          'vp run gen:property-coverage',
          'vp run gen:nested-required',
          'vp run gen:top-level-required',
          'vp run gen:property-shape',
          'vp run gen:closed-object-members',
          'vp run gen:property-scalar-types',
          'vp run gen:unordered-paths',
          // The property-coverage codegen writes a raw multi-line shape while
          // the committed module is Prettier-formatted, so CI's guard runs
          // `format` before diffing. Regenerating WITHOUT it produces a
          // formatting-only diff that looks like real drift (hit live while
          // preparing #1416).
          'vp run format',
          'vp run gen:enrichment-coverage',
          'vp run gen:sdk-attr-coverage',
          'vp run gen:sdk-create-defaults',
          'vp run gen:update-wrap-coverage',
          'vp run gen:update-path-coverage',
          'vp run gen:drift-readback-coverage',
          'vp run gen:cc-update-measurements',
          'vp run gen:property-removals',
          'vp run gen:ref-segment-coverage',
          'vp run gen:provider-replace-branches',
          'vp run gen:rollback-outcomes',
          'vp run gen:held-key-creates',
          'vp run gen:unreviewed-safety',
          'vp run gen:nested-key-coverage',
          'vp run gen:getatt-attributes',
          'vp run gen:credential-attributes',
          'vp run gen:in-place-attr-coverage',
          'vp run gen:async-operation-waits',
          'vp run gen:spec-replacement-properties',
          // Not a matrix, but the same class of CI guard: a rebase can
          // denormalize the committed integ ledger, and the failure looks
          // identical (regenerate-and-commit).
          'vp run integ-ledger-normalize',
        ].join(' && '),
        cache: false,
      },
      'compat-corpus': {
        command: 'node --experimental-strip-types scripts/compat-corpus.ts',
        cache: false,
      },
    },
  },
});
