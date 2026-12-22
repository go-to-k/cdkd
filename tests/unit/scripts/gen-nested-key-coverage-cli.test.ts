import { afterAll, describe, it, expect } from 'vite-plus/test';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { NESTED_KEY_TARGETS, loadReport } from '../../../scripts/gen-nested-key-coverage.ts';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';

// A separate file gives these slow spawns their own worker; concurrent mode breaks the per-worker
// stream fence.

const repoRoot = process.cwd();
const SCRIPT = resolve(repoRoot, 'scripts/gen-nested-key-coverage.ts');
const PROVIDERS_DIR = resolve(repoRoot, 'src/provisioning/providers');

describe('the shipped --check command', { timeout: 30_000 }, () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cdkd-nkc-cli-'));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  const runCheck = (providersDir?: string): { status: number; stderr: string } => {
    const args = ['--check', ...(providersDir ? [`--providers-dir=${providersDir}`] : [])];
    const run = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(run.error, 'the critic must be spawnable').toBeUndefined();
    return { status: run.status ?? -1, stderr: run.stderr };
  };

  const regressedTree = (
    name: string,
    file: string,
    edit: (source: string) => string,
    { wholeFamily = false }: { wholeFamily?: boolean } = {}
  ): string => {
    const dir = join(scratch, name);
    cpSync(PROVIDERS_DIR, dir, { recursive: true });
    const paths = [join(dir, file), ...(wholeFamily ? companionFiles(join(dir, file)) : [])];
    if (wholeFamily) expect(paths.length, `${name}: no companion files found`).toBeGreaterThan(1);
    let changed = 0;
    for (const path of paths) {
      const before = readFileSync(path, 'utf8');
      const after = edit(before);
      if (after !== before) changed++;
      writeFileSync(path, after);
    }
    const drifted = `the ${name} probe changed nothing in ${file} — anchor drifted?`;
    expect(changed, drifted).toBeGreaterThan(0);
    return dir;
  };

  it('exits 0 and reports its coverage on the real providers tree', () => {
    const { status, stderr } = runCheck();
    expect(status).toBe(0);
    expect(stderr).toContain('nested-key-coverage: OK — shape pass 0 divergences across');
    expect(stderr).toMatch(/; \d+ of \d+ nested paths delivered whole\)/);
  });

  const BLOCKING_VERDICT_PROBES: ReadonlyArray<{
    readonly bucket: string;
    readonly file: string;
    readonly named: string;
    readonly edit: (source: string) => string;
  }> = [
    {
      bucket: 'array-vs-wrapper',
      file: 'cloudfront-distribution-provider.ts',
      named: 'AWS::CloudFront::Distribution: Aliases [array-vs-wrapper]',
      edit: (source) => source.replaceAll('Aliases', 'Xliases'),
    },
    {
      bucket: 'definition-member-missing',
      file: 'cloudfront-distribution-provider.ts',
      named: 'AWS::CloudFront::Distribution: CachedMethods [definition-member-missing]',
      edit: (source) => source.replaceAll('CachedMethods', 'XachedMethods'),
    },
  ];

  for (const { bucket, file, named, edit } of BLOCKING_VERDICT_PROBES) {
    it(`exits 1 naming a real ${bucket} divergence from the seam`, () => {
      const dir = regressedTree(`providers-${bucket}`, file, edit, { wholeFamily: true });
      const { status, stderr } = runCheck(dir);
      expect(status).toBe(1);
      expect(stderr).toContain(
        'nested-key-coverage: FAIL — nested CFn->SDK shape divergence(s) detected.'
      );
      expect(stderr).toContain(named);
    });
  }

  it('exits 1 on a collapsed hand-off walk, naming the walk', () => {
    const dir = regressedTree(
      'providers-handoff-collapsed',
      'apigatewayv2-provider.ts',
      (source) => source.replaceAll(/\bproperties\b/g, 'bag'),
      { wholeFamily: true }
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('whole-blob hand-off walk for apigatewayv2-provider.ts collapsed');
    expect(stderr).toContain('parser regression?');
    expect(stderr).not.toContain('shape divergence(s) detected');
  });

  it('exits 1 when the spread seed stops being bag-derived (#1475)', () => {
    // The edit relies on the spread seed being the first such line in this companion file.
    const dir = regressedTree(
      'providers-spread-seedless',
      'cloudfront-distribution/convert.ts',
      (source) =>
        source.replace(
          '  const result = { ...config };\n',
          '  const result: Record<string, unknown> = {};\n'
        )
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('whole-blob hand-off walk for cloudfront-distribution-provider.ts');
    expect(stderr).toContain('collapsed to 0 blob-carrying hand-off point(s)');
  });

  it('exits 1 naming a STALE segmentRenames entry (#1464)', () => {
    const dir = regressedTree('providers-stale-rename', 'ecs/convert-service.ts', (source) =>
      source.replace(
        '    properties: this.convertEnvironment(\n',
        '    proxyConfigurationProperties: this.convertEnvironment(\n'
      )
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('stale segmentRenames');
    expect(stderr).toContain('AWS::ECS::TaskDefinition#ProxyConfigurationProperties');
  });

  it('exits 1 naming a STALE allow-list entry', () => {
    const dir = regressedTree(
      'providers-stale',
      'cloudfront-distribution-provider.ts',
      (source) =>
        source.replace(
          'export class CloudFrontDistributionProvider',
          "const NAMES_THE_KEY = ['S3Origin'];\nvoid NAMES_THE_KEY;\nexport class CloudFrontDistributionProvider"
        )
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('stale NESTED_KEY_ALLOW_LIST');
    expect(stderr).toContain('AWS::CloudFront::Distribution#S3Origin');
  });

  it('exits 1 when a target fixture has no nestedPropertyPaths capture (#1464)', () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), 'cdkd-nkc-fx-'));
    cpSync(resolve(repoRoot, 'tests/fixtures/cfn-schemas'), fixtureDir, { recursive: true });
    const path = join(fixtureDir, 'AWS-CodeBuild-Project.json');
    const fixture = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    delete fixture['nestedPropertyPaths'];
    writeFileSync(path, JSON.stringify(fixture, null, 2));
    const target = NESTED_KEY_TARGETS.find((t) => t.resourceType === 'AWS::CodeBuild::Project')!;
    expect(() => loadReport([target], undefined, undefined, fixtureDir)).toThrow(
      /has no nestedPropertyPaths capture/
    );
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it('rejects an unrecognized flag instead of falling through to WRITER mode', () => {
    for (const flag of ['--chekc', '-c', '--providers-dir']) {
      const run = spawnSync(process.execPath, [SCRIPT, flag, '/tmp'], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      expect(run.status, flag).toBe(1);
      expect(run.stderr, flag).toContain('Usage:');
      expect(run.stdout, flag).not.toContain('wrote nested-key-coverage');
    }
  });

  it('--help prints usage and exits 0 without writing anything', () => {
    const run = spawnSync(process.execPath, [SCRIPT, '--help'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('Usage:');
    expect(run.stderr).not.toContain('wrote nested-key-coverage');
  });

  it('refuses --providers-dir= in WRITER mode instead of rewriting the matrix', () => {
    const run = spawnSync(process.execPath, [SCRIPT, `--providers-dir=${PROVIDERS_DIR}`], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('--check-only test seam');
  });
});
