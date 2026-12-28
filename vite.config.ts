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
// Import only under vitest: it loads a native addon, and `vp build` runs in the npm release job
// with publish credentials.
const testPool = process.env.VITEST
  ? (await import('vitest-pool-fastforks')).fastForks({
      fallback: process.env.GITHUB_ACTIONS ? 'error' : 'forks',
    })
  : undefined;
const testSequencer = process.env.VITEST
  ? (await import('./tests/balanced-sequencer.ts')).BalancedSequencer
  : undefined;
const sourceOnlyIgnorePatterns = ['**/*', '!src', '!src/**'];

// The docs/ `vize fmt` tasks take these as flags, except trailingComma and arrowParens: vize has
// no flag for those, so docs/ follows its defaults.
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
    // External ESM re-export: Vitest's CJS interop Proxy makes every `ts.*` access slow in the AST
    // walkers.
    alias: [{ find: /^typescript-v6$/, replacement: resolve(__dirname, 'tests/typescript-v6-binding.mjs') }],
    server: { deps: { external: [/tests\/typescript-v6-binding\.mjs$/] } },
    globals: true,
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    // mockReset drains unconsumed `*Once` primers (clearAllMocks does not); it also wipes defaults
    // set outside beforeEach or a test, except `vi.fn(impl)`.
    mockReset: true,
    // full-suite-lock must run first: it reads the shared temp root before run-tmpdir-setup moves
    // TMPDIR.
    globalSetup: [
      './tests/full-suite-lock-setup.ts',
      './tests/assemble-changelog-setup.ts',
      './tests/run-tmpdir-setup.ts',
    ],
    // Local runs use half the cores (min 4): full width froze the host. The pool's fallback keys
    // on GITHUB_ACTIONS because remote-exec VMs also set CI.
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
      // Off because `void` marks deliberately ignored bindings; removing it leaves a bare
      // expression.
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
    target: 'node22',
    format: 'esm',
    fixedExtension: false,
    dts: true,
    sourcemap: true,
    minify: false,
    outputOptions: {
      sourcemapExcludeSources: true,
      comments: { legal: true, annotation: true, jsdoc: false },
    },
    // 'strict' stops shared modules moving into cli.js; a lazy chunk importing cli.js would run
    // the CLI's main() when loaded.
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
    // Off here as well as per task: this switch makes a newly added task safe by default, before
    // any per-task flag or test covers it.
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
      check: {
        command: 'vp check',
        cache: false,
      },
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
      'audit:module-scope-mock-defaults:check': {
        command: 'node --experimental-strip-types scripts/check-module-scope-mock-defaults.ts --check',
        cache: false,
      },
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
        cache: false,
      },
      'typecheck:test': {
        command: 'tsc --project tsconfig.test.json --noEmit',
        cache: false,
      },
      verify: {
        command: 'vp run check && vp run typecheck:test && vp test run && vp run build',
        cache: false,
      },
      'test:hooks': {
        command: 'bash .claude/hooks/run-tests.sh',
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
      'gen:handler-timeouts': {
        command: 'node --experimental-strip-types scripts/gen-handler-timeouts.ts',
        cache: false,
      },
      'gen:handler-timeouts:check': {
        command: 'node --experimental-strip-types scripts/gen-handler-timeouts.ts --check',
        cache: false,
      },
      'gen:stack-tag-targets': {
        command: 'node --experimental-strip-types scripts/gen-stack-tag-targets.ts',
        cache: false,
      },
      'gen:stack-tag-targets:check': {
        command: 'node --experimental-strip-types scripts/gen-stack-tag-targets.ts --check',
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
      'gen:property-scalar-types': {
        command: 'node --experimental-strip-types scripts/gen-property-scalar-types.ts',
        cache: false,
      },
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
      'gen:sdk-create-defaults': {
        command: 'node --experimental-strip-types scripts/gen-sdk-create-defaults.ts',
        cache: false,
      },
      'audit:sdk-create-defaults:check': {
        command: 'node --experimental-strip-types scripts/gen-sdk-create-defaults.ts --check',
        cache: false,
      },
      'gen:getatt-attributes': {
        command: 'node --experimental-strip-types scripts/gen-getatt-attributes.ts',
        cache: false,
      },
      'audit:getatt-attributes:check': {
        command: 'node --experimental-strip-types scripts/gen-getatt-attributes.ts --check',
        cache: false,
      },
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
      'gen:update-path-coverage': {
        command: 'node --experimental-strip-types scripts/gen-update-path-coverage.ts',
        cache: false,
      },
      'audit:update-path-coverage:check': {
        command: 'node --experimental-strip-types scripts/gen-update-path-coverage.ts --check',
        cache: false,
      },
      'gen:drift-readback-coverage': {
        command: 'node --experimental-strip-types scripts/gen-drift-readback-coverage.ts',
        cache: false,
      },
      'audit:drift-readback-coverage:check': {
        command: 'node --experimental-strip-types scripts/gen-drift-readback-coverage.ts --check',
        cache: false,
      },
      'gen:in-place-attr-coverage': {
        command: 'node --experimental-strip-types scripts/gen-in-place-attr-coverage.ts',
        cache: false,
      },
      'audit:in-place-attr-coverage:check': {
        command: 'node --experimental-strip-types scripts/gen-in-place-attr-coverage.ts --check',
        cache: false,
      },
      'gen:async-operation-waits': {
        command: 'node --experimental-strip-types scripts/gen-async-operation-waits.ts',
        cache: false,
      },
      'audit:async-operation-waits:check': {
        command: 'node --experimental-strip-types scripts/gen-async-operation-waits.ts --check',
        cache: false,
      },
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
      'gen:cfn-registry-secret-paths': {
        command: 'node --experimental-strip-types scripts/refresh-registry-secret-paths.ts',
        cache: false,
      },
      'gen:cfn-registry-unordered-paths': {
        command: 'node --experimental-strip-types scripts/refresh-registry-unordered-paths.ts',
        cache: false,
      },
      'gen:cfn-registry-scalar-types': {
        command: 'node --experimental-strip-types scripts/refresh-registry-scalar-types.ts',
        cache: false,
      },
      'gen:cfn-registry-optional-names': {
        command: 'node --experimental-strip-types scripts/refresh-registry-optional-names.ts',
        cache: false,
      },
      'gen:cfn-docs-updates-not-supported': {
        command: 'node --experimental-strip-types scripts/refresh-cfn-docs-updates-not-supported.ts',
        cache: false,
      },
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
      'gen:registry-spec-gap': {
        command: 'node --experimental-strip-types scripts/registry-spec-gap.ts',
        cache: false,
      },
      'gen:registry-spec-gap:check': {
        command: 'node --experimental-strip-types scripts/registry-spec-gap.ts --check',
        cache: false,
      },
      'gen:ref-segment-coverage': {
        command: 'node --experimental-strip-types scripts/gen-ref-segment-coverage.ts',
        cache: false,
      },
      'audit:ref-segment-coverage:check': {
        command: 'node --experimental-strip-types scripts/gen-ref-segment-coverage.ts --check',
        cache: false,
      },
      'gen:provider-replace-branches': {
        command: 'node --experimental-strip-types scripts/gen-provider-replace-branches.ts',
        cache: false,
      },
      'audit:provider-replace-branches:check': {
        command: 'node --experimental-strip-types scripts/gen-provider-replace-branches.ts --check',
        cache: false,
      },
      'gen:rollback-outcomes': {
        command: 'node --experimental-strip-types scripts/gen-rollback-outcomes.ts',
        cache: false,
      },
      'audit:rollback-outcomes:check': {
        command: 'node --experimental-strip-types scripts/gen-rollback-outcomes.ts --check',
        cache: false,
      },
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
      'gen:ref-segment-identifiers': {
        command: 'node --experimental-strip-types scripts/gen-ref-segment-coverage.ts --refresh-identifiers',
        cache: false,
      },
      'gen:aws-cli-removals': {
        command: 'node --experimental-strip-types scripts/refresh-aws-cli-removals.ts',
        cache: false,
      },
      'audit:aws-cli-removals:check': {
        command: 'node --experimental-strip-types scripts/refresh-aws-cli-removals.ts --check',
        cache: false,
      },
      'gen:cfn-schemas-from-zip': {
        // --experimental-strip-types: the script imports a `.ts` file, which Node below 22.18
        // cannot load without it.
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
      'audit:provider-error-cause:check': {
        command: 'node --experimental-strip-types scripts/check-provider-error-cause.ts',
        cache: false,
      },
      'audit:replaced-delete-deferral:check': {
        command: 'node --experimental-strip-types scripts/check-replaced-delete-deferral.ts',
        cache: false,
      },
      'audit:withretry-interrupt:check': {
        command: 'node --experimental-strip-types scripts/check-withretry-interrupt.ts',
        cache: false,
      },
      'audit:template-keyed-bag-reads:check': {
        command: 'node --experimental-strip-types scripts/check-template-keyed-bag-reads.ts',
        cache: false,
      },
      'audit:provider-secret-mask:check': {
        command: 'node --experimental-strip-types scripts/check-provider-secret-mask.ts',
        cache: false,
      },
      'audit:local-reachability:check': {
        command: 'node --experimental-strip-types scripts/check-local-reachability.ts',
        cache: false,
      },
      'gen:all-matrices': {
        command: [
          'vp run integ-coverage',
          'vp run scenario-coverage',
          'vp run cli-flag-coverage',
          'vp run gen:unsupported-types',
          'vp run gen:property-coverage',
          'vp run gen:nested-required',
          'vp run gen:top-level-required',
          'vp run gen:handler-timeouts',
          'vp run gen:stack-tag-targets',
          'vp run gen:property-shape',
          'vp run gen:closed-object-members',
          'vp run gen:property-scalar-types',
          'vp run gen:unordered-paths',
          // `format` must follow the property-coverage codegen, whose raw output otherwise looks
          // like drift.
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
