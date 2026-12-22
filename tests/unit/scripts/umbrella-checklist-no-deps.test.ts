/**
 * ESM resolves the whole import graph before any code runs, so one static dependency import breaks
 * a no-install mode.
 */
import { describe, it, expect, afterEach } from 'vite-plus/test';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EvidenceDeps } from '../../../scripts/diagnose-schema-refresh.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Type-only (a value import loads typescript-v6). Keep all assignments; publishedSdkInterfaces
 * skips the inverse as it is declared with `unknown`.
 */
type RealEvidenceDeps = {
  typedSdkMember: typeof import('../../../scripts/offline-property-evidence.ts').typedSdkMember;
  providerWiresProperty: typeof import('../../../scripts/offline-property-evidence.ts').providerWiresProperty;
  publishedSdkInterfaces: typeof import('../../../scripts/published-sdk-typings.ts').publishedSdkInterfaces;
};
type ExpectedPublishedSdkInterfaces = (
  client: string,
  version: string
) => ReadonlyMap<string, ReadonlyMap<string, unknown>> | undefined;

const _evidenceDepsAcceptsTheHelpers: EvidenceDeps = null as unknown as RealEvidenceDeps;
const _evidenceDepsIsNotLooser: Pick<
  RealEvidenceDeps,
  'typedSdkMember' | 'providerWiresProperty'
> = null as unknown as Pick<EvidenceDeps, 'typedSdkMember' | 'providerWiresProperty'>;
const _evidenceDepsDeclaresEveryMember: keyof EvidenceDeps =
  null as unknown as keyof RealEvidenceDeps;
const _evidenceDepsDeclaresNothingOptional: Required<EvidenceDeps> =
  null as unknown as EvidenceDeps;
const _publishedSdkInterfacesIsExact: ExpectedPublishedSdkInterfaces =
  null as unknown as EvidenceDeps['publishedSdkInterfaces'];
const _publishedSdkInterfacesIsNotLooser: EvidenceDeps['publishedSdkInterfaces'] =
  null as unknown as ExpectedPublishedSdkInterfaces;

/** Must match the shape guard the workflow applies to the rendered file. */
const WORKFLOW_SHAPE = /^- \[ \] |^_No remaining SDK-unwired properties/m;

const corpora: string[] = [];

afterEach(() => {
  while (corpora.length > 0) rmSync(corpora.pop()!, { recursive: true, force: true });
});

/** No node_modules or package.json on purpose: resolving any bare specifier must fail. */
function makeCorpus(generated?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'cdkd-umbrella-nodeps-'));
  corpora.push(root);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'src/provisioning'), { recursive: true });
  cpSync(join(repoRoot, 'scripts'), join(root, 'scripts'), { recursive: true });
  const target = join(root, 'src/provisioning/property-coverage.generated.ts');
  if (generated === undefined) {
    cpSync(join(repoRoot, 'src/provisioning/property-coverage.generated.ts'), target);
  } else {
    writeFileSync(target, generated);
  }
  return root;
}

/**
 * The live campaign can have no remaining rows, so cases needing a rendered type add a synthetic
 * one.
 */
function withSyntheticPendingRow(): { source: string; type: string } {
  const generated = readFileSync(
    join(repoRoot, 'src/provisioning/property-coverage.generated.ts'),
    'utf8'
  );
  const finished = 'sdkUnwired: new Map<string, string>(),';
  const at = generated.indexOf(finished);
  if (at === -1) throw new Error('no finished type to add a pending row to: the generated shape changed');
  const type = [...generated.slice(0, at).matchAll(/\[\s*'([A-Z][\w:]+)'\s*,\s*\{/g)].at(-1)?.[1];
  if (type === undefined) throw new Error('the finished type has no name: the generated shape changed');
  const row = "sdkUnwired: new Map<string, string>([['SyntheticPendingProperty', 'not yet implemented by cdkd']]),";
  return { source: generated.slice(0, at) + row + generated.slice(at + finished.length), type };
}

/**
 * Stub both helpers: an unstubbed one's real import graph fails first, for a reason the case is
 * not testing.
 */
function stubHelpers(root: string, evidenceSource: string): void {
  writeFileSync(join(root, 'scripts/offline-property-evidence.ts'), evidenceSource);
  writeFileSync(
    join(root, 'scripts/published-sdk-typings.ts'),
    'export const publishedSdkInterfaces = () => undefined;\n'
  );
}

function runChecklist(root: string) {
  return spawnSync(process.execPath, ['scripts/diagnose-schema-refresh.mjs', '--umbrella-checklist'], {
    cwd: root,
    encoding: 'utf8',
  });
}

describe('--umbrella-checklist runs without the repo dependencies', () => {
  it('renders the checklist in a corpus with no node_modules', () => {
    const root = makeCorpus();
    expect(existsSync(join(root, 'node_modules'))).toBe(false);

    const run = runChecklist(root);
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(WORKFLOW_SHAPE);
  }, 60_000);

  it('renders the SUB-ISSUE plan in the same corpus — every render-only mode, not one', () => {
    const pending = withSyntheticPendingRow();
    const root = makeCorpus(pending.source);
    expect(existsSync(join(root, 'node_modules'))).toBe(false);

    const run = spawnSync(
      process.execPath,
      ['scripts/diagnose-schema-refresh.mjs', '--backfill-issues'],
      { cwd: root, encoding: 'utf8' }
    );
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    const plan = JSON.parse(run.stdout) as { types: Array<{ type: string; body: string }> };
    expect(Array.isArray(plan.types)).toBe(true);
    expect(plan.types.length, 'the fixture corpus rendered no types').toBeGreaterThan(0);
    expect(plan.types.map((t) => t.type)).toContain(pending.type);
    expect(plan.types[0]!.body).toContain(`<!-- backfill-type: ${plan.types[0]!.type} -->`);
  }, 60_000);

  it('CONTROL: the same corpus DOES fail when a dependency-bearing import is static', () => {
    const root = makeCorpus();
    const scriptPath = join(root, 'scripts/diagnose-schema-refresh.mjs');
    const source = readFileSync(scriptPath, 'utf8');
    const anchor = "import { fileURLToPath } from 'node:url';";
    expect(source).toContain(anchor);
    writeFileSync(
      scriptPath,
      source.replace(
        anchor,
        `import { typedSdkMember } from './offline-property-evidence.ts';\n${anchor}`
      )
    );

    const run = runChecklist(root);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("Cannot find package 'typescript-v6'");
    expect(run.stdout).not.toMatch(WORKFLOW_SHAPE);
  }, 60_000);

  it('REFUSES a mode that needs the helpers but never loaded them', async () => {
    // Must stay in its own file: the loader memoizes, and other diagnose-schema-refresh tests load
    // the helpers first.
    const { partitionPendingSdkBump } = await import(
      '../../../scripts/diagnose-schema-refresh.mjs'
    );
    expect(() => partitionPendingSdkBump({ divergences: [] })).toThrow(
      /evidence helpers are not loaded/
    );
  });

  it('a FAILED load exits non-zero instead of rendering a diagnosis', () => {
    const root = makeCorpus();
    stubHelpers(root, "throw new Error('module blew up on import');\n");

    const run = spawnSync(process.execPath, ['scripts/diagnose-schema-refresh.mjs'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('could not load the evidence helpers');
    expect(run.stderr).toContain('module blew up on import');
    expect(run.stdout).not.toContain('The automated diagnosis failed to run');
  }, 60_000);

  it('REFUSES a load that resolved but exported the wrong shape', () => {
    const root = makeCorpus();
    stubHelpers(
      root,
      'export const typedSdkMember = 42;\nexport const providerWiresProperty = () => undefined;\n'
    );

    const run = spawnSync(process.execPath, ['scripts/diagnose-schema-refresh.mjs'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('did not export typedSdkMember');
    expect(run.stdout).not.toContain('The automated diagnosis failed to run');
  }, 60_000);

  it('reports a MISTYPED flag as a flag error, not as a failed load', () => {
    const root = makeCorpus();
    const run = spawnSync(
      process.execPath,
      ['scripts/diagnose-schema-refresh.mjs', '--umbrella-checklists'],
      { cwd: root, encoding: 'utf8' }
    );
    expect(run.stdout).toContain('unrecognized flag(s): --umbrella-checklists');
    expect(run.stderr).not.toContain('could not load the evidence helpers');
    expect(run.stderr).toBe('');
    // Exit 0 is intended: in report mode a broken diagnosis must not fail the PR it describes.
    expect(run.status).toBe(0);
  }, 60_000);

  it('reports a NON-DASH typo as a flag error too', () => {
    const root = makeCorpus();
    const run = spawnSync(
      process.execPath,
      ['scripts/diagnose-schema-refresh.mjs', 'failed-checks', 'property-coverage'],
      { cwd: root, encoding: 'utf8' }
    );
    expect(run.stdout).toContain('unrecognized flag(s): failed-checks, property-coverage');
    expect(run.stderr).not.toContain('could not load the evidence helpers');
    expect(run.status).toBe(0);
  }, 60_000);

  it('REFUSES a positional swallowed by the one boolean flag', () => {
    const root = makeCorpus();
    const run = spawnSync(
      process.execPath,
      ['scripts/diagnose-schema-refresh.mjs', '--umbrella-checklist', 'extra-positional'],
      { cwd: root, encoding: 'utf8' }
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('unrecognized flag(s): extra-positional');
    expect(run.stdout).not.toMatch(WORKFLOW_SHAPE);
  }, 60_000);

  it('reports a REPEATED flag as a flag error, not as a failed load', () => {
    const root = makeCorpus();
    const run = spawnSync(
      process.execPath,
      ['scripts/diagnose-schema-refresh.mjs', '--nested-key-rc', '0', '--nested-key-rc', '3'],
      { cwd: root, encoding: 'utf8' }
    );
    expect(run.stdout).toContain('flag(s) given more than once: --nested-key-rc');
    expect(run.stderr).not.toContain('could not load the evidence helpers');
    expect(run.status).toBe(0);
  }, 60_000);

  it('REFUSES a glued value on the flag that takes none', () => {
    const root = makeCorpus();
    const run = spawnSync(
      process.execPath,
      ['scripts/diagnose-schema-refresh.mjs', '--umbrella-checklist=x'],
      { cwd: root, encoding: 'utf8' }
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('--umbrella-checklist takes no value');
    expect(run.stdout).toBe('');
  }, 60_000);

  it('partitions KNOWN_FLAGS against what the READERS actually consume', async () => {
    // Compare against what main() reads: checking classifyArgs against VALUELESS_FLAGS is
    // tautological.
    const { KNOWN_FLAGS, VALUELESS_FLAGS } = await import(
      '../../../scripts/diagnose-schema-refresh.mjs'
    );
    // Strip block and trailing comments too, or a commented `rawArg('--x')` satisfies the scan.
    // `(^|[^:])` spares `https://`.
    const source = readFileSync(join(repoRoot, 'scripts/diagnose-schema-refresh.mjs'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    const READERS = ['rawArg', 'readArg', 'readArgValue', 'readNumArg'];
    const readsAValueFor = (flag: string): boolean =>
      READERS.some((reader) => source.includes(`${reader}('${flag}')`));

    const declaredValueless = [...VALUELESS_FLAGS].sort();
    const withoutAReader = KNOWN_FLAGS.filter((f) => !readsAValueFor(f)).sort();
    expect(withoutAReader).toEqual(declaredValueless);

    expect(source).toContain("rawArg('--fixtures-dir')");
    expect(VALUELESS_FLAGS.size).toBeGreaterThan(0);
  });

  it('names EVERY hollow member, not just the first', () => {
    const root = makeCorpus();
    stubHelpers(root, 'export const typedSdkMember = 42;\nexport const providerWiresProperty = 7;\n');
    writeFileSync(
      join(root, 'scripts/published-sdk-typings.ts'),
      'export const publishedSdkInterfaces = null;\n'
    );

    const run = spawnSync(process.execPath, ['scripts/diagnose-schema-refresh.mjs'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      'did not export typedSdkMember, providerWiresProperty, publishedSdkInterfaces AS A FUNCTION'
    );
  }, 60_000);

  it('is a fence for the workflow as it is actually written', () => {
    const workflow = readFileSync(
      join(repoRoot, '.github/workflows/backfill-issues-sync.yml'),
      'utf8'
    );
    const jobs = workflow.slice(workflow.indexOf('\njobs:'));
    expect(jobs.match(/^ {2}[\w-]+:$/gm)).toEqual(['  sync:']);
    const syncJob = jobs.slice(jobs.indexOf('\n  sync:'));
    expect(syncJob).toContain('run-install: false');
    expect(syncJob).toContain('node scripts/diagnose-schema-refresh.mjs --backfill-issues');
    expect(syncJob).toContain('node scripts/sync-backfill-issues.ts');
  });

  it('the reconciler imports nothing outside node: builtins either', () => {
    const src = readFileSync(join(repoRoot, 'scripts/sync-backfill-issues.ts'), 'utf8');
    const specifiers = [...src.matchAll(/^import\s[\s\S]*?from\s+'([^']+)';$/gm)].map((m) => m[1]!);
    expect(specifiers.length, 'no imports were found — the scan is looking at nothing').toBeGreaterThan(0);
    for (const spec of specifiers) {
      expect(
        spec.startsWith('node:') || spec.startsWith('./'),
        `${spec} is a package import; the sync job installs none`
      ).toBe(true);
    }
    expect(specifiers.filter((s) => s.startsWith('./'))).toEqual(['./diagnose-schema-refresh.mjs']);
  });
});

describe('the evidence-helper seam', () => {
  it('USES the injected helpers — an AUTO verdict is unreachable without them', async () => {
    // Use a property no real SDK declares on a type whose client resolves, so only the doubles can
    // yield `written`.
    const { writeAutoTolerated } = await import('../../../scripts/diagnose-schema-refresh.mjs');
    const root = mkdtempSync(join(tmpdir(), 'cdkd-deps-seam-'));
    corpora.push(root);
    mkdirSync(join(root, 'tests/fixtures/cfn-schemas'), { recursive: true });
    writeFileSync(join(root, 'tests/fixtures/cfn-schemas/_todo-backfill.json'), '{}\n');
    // Needs a provider file importing the client plus real node_modules, else the classifier
    // returns before calling either helper.
    mkdirSync(join(root, 'src/provisioning/providers'), { recursive: true });
    writeFileSync(
      join(root, 'src/provisioning/providers/sqs-queue-provider.ts'),
      "import { SQSClient } from '@aws-sdk/client-sqs';\n"
    );
    symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'));

    const typedCalls: string[] = [];
    const wiresCalls: string[] = [];
    const result = writeAutoTolerated(
      [{ resourceType: 'AWS::SQS::Queue', properties: ['NoSuchSdkMember'] }] as never,
      new Map([['AWS::SQS::Queue', 'src/provisioning/providers/sqs-queue-provider.ts']]),
      root,
      {
        typedSdkMember: (property: string, client: string) => {
          typedCalls.push(`${property}@${client}`);
          return { client, spelling: 'exact', interfaces: ['SendMessageRequest'] };
        },
        providerWiresProperty: (property: string) => {
          wiresCalls.push(property);
          return { sites: ['src/provisioning/providers/sqs-queue-provider.ts:42'] };
        },
        publishedSdkInterfaces: () => undefined,
      } as never
    );

    expect(typedCalls).toEqual(['NoSuchSdkMember@@aws-sdk/client-sqs']);
    expect(wiresCalls).toEqual(['NoSuchSdkMember']);
    expect(result.written.map((w) => w.property)).toEqual(['NoSuchSdkMember']);
    expect(result.escalated).toEqual([]);
  });

});
