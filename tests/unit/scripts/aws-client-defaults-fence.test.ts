import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { afterAll, describe, expect, it } from 'vite-plus/test';

import ts from 'typescript-v6';

import {
  buildReport,
  findClientSites,
  readAllowList,
  sdkClientIdentifiers,
} from '../../../scripts/check-aws-client-defaults.ts';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';

function parse(source: string): ts.SourceFile {
  return ts.createSourceFile('fake.ts', source, ts.ScriptTarget.Latest, true);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const allowListPath = join(repoRoot, 'tests/aws-client-defaults-allowlist.json');
const allowList = readAllowList(allowListPath);

const scratchDirs: string[] = [];
function scratchCopyOfSrc(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-client-fence-'));
  scratchDirs.push(dir);
  cpSync(join(repoRoot, 'src'), join(dir, 'src'), { recursive: true });
  return join(dir, 'src');
}
afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

function sites(source: string) {
  return findClientSites(join(repoRoot, 'src/fake.ts'), source);
}

describe('SDK client construction critic', () => {
  describe('identifier resolution', () => {
    it('binds to identifiers imported from @aws-sdk/client-*', () => {
      const source = `
        import { S3Client } from '@aws-sdk/client-s3';
        import { S3StateBackend } from './state.js';
      `;
      expect([...sdkClientIdentifiers(parse(source))]).toEqual(['S3Client']);
    });

    it('follows an import alias, which a name regex cannot', () => {
      const source = `import { S3Client as Bucket } from '@aws-sdk/client-s3';`;
      expect([...sdkClientIdentifiers(parse(source))]).toEqual(['Bucket']);
    });

    it('ignores commands, which share the package but take an input bag', () => {
      const source = `import { S3Client, HeadBucketCommand } from '@aws-sdk/client-s3';`;
      expect([...sdkClientIdentifiers(parse(source))]).toEqual(['S3Client']);
    });

    it('ignores a same-named class that is not the SDK\'s', () => {
      const source = `
        import { FakeClient } from './local.js';
        const c = new FakeClient({ region: 'us-east-1' });
      `;
      expect(sites(source)).toEqual([]);
    });
  });

  describe('verdicts', () => {
    // Deliberately a non-S3 client: S3Client has extra rules.
    const IMPORT = `import { SQSClient } from '@aws-sdk/client-sqs';\n`;

    it('accepts a literal that opens with the defaults', () => {
      const found = sites(`${IMPORT}new SQSClient({ ...awsClientDefaults(), region: 'x' });`);
      expect(found.map((s) => s.verdict)).toEqual(['defaults-first']);
    });

    it('rejects a bare construction', () => {
      const found = sites(`${IMPORT}new SQSClient({ region: 'x' });`);
      expect(found.map((s) => s.verdict)).toEqual(['missing']);
    });

    it('rejects a construction with no config at all', () => {
      expect(sites(`${IMPORT}new SQSClient();`).map((s) => s.verdict)).toEqual(['missing']);
    });

    it('rejects the defaults spread LAST, which would clobber explicit credentials', () => {
      const found = sites(`${IMPORT}new SQSClient({ credentials: c, ...awsClientDefaults() });`);
      expect(found.map((s) => s.verdict)).toEqual(['defaults-not-first']);
    });

    it('sees through a shared config bag', () => {
      const found = sites(
        `${IMPORT}const opts = { ...awsClientDefaults(), region: 'x' };\nnew SQSClient(opts);`
      );
      expect(found.map((s) => s.verdict)).toEqual(['defaults-first']);
    });

    it('sees through a `this.x` getter — how all 22 aws-clients.ts sites are written', () => {
      const found = sites(
        `${IMPORT}class A {
           private get clientOptions() { return { ...awsClientDefaults(), region: 'x' }; }
           make() { return new SQSClient({ ...this.clientOptions, logger: undefined }); }
         }`
      );
      expect(found.map((s) => s.verdict)).toEqual(['defaults-first']);
    });

    it('rejects a getter that does NOT open with the defaults', () => {
      const found = sites(
        `${IMPORT}class A {
           private get clientOptions() { return { region: 'x' }; }
           make() { return new SQSClient({ ...this.clientOptions }); }
         }`
      );
      expect(found.map((s) => s.verdict)).toEqual(['missing']);
    });

    it('rejects ONE bag handed to two clients — they would share a routing agent', () => {
      const found = sites(
        `${IMPORT}import { ECRClient } from '@aws-sdk/client-ecr';
         const opts = { ...awsClientDefaults(), region: 'x' };
         const a = new SQSClient(opts);
         const b = new ECRClient(opts);`
      );
      expect(found.map((s) => s.verdict)).toEqual(['shared-defaults', 'shared-defaults']);
    });

    it('rejects a shared bag reached by SPREAD, not only as a bare argument', () => {
      const found = sites(
        `${IMPORT}const auth = { ...awsClientDefaults(), profile: 'p' };
         const a = new SQSClient({ ...auth, region: 'x' });
         const b = new SQSClient({ ...auth, region: 'y' });`
      );
      expect(found.map((s) => s.verdict)).toEqual(['shared-defaults', 'shared-defaults']);
    });

    it('flags a BARE `this.opts` argument, not only the spread form', () => {
      const found = sites(
        `${IMPORT}import { ECRClient } from '@aws-sdk/client-ecr';
         class A {
           private readonly opts = { ...awsClientDefaults(), region: 'x' };
           one() { return new SQSClient(this.opts); }
           two() { return new ECRClient(this.opts); }
         }`
      );
      expect(found.map((s) => s.verdict)).toEqual(['shared-defaults', 'shared-defaults']);
    });

    it('follows a getter to the once-evaluated field BEHIND it', () => {
      const found = sites(
        `${IMPORT}import { ECRClient } from '@aws-sdk/client-ecr';
         class A {
           private readonly cached = { ...awsClientDefaults(), region: 'x' };
           private get opts() { return { ...this.cached }; }
           one() { return new SQSClient({ ...this.opts }); }
           two() { return new ECRClient({ ...this.opts }); }
         }`
      );
      expect(found.map((s) => s.verdict)).toEqual(['shared-defaults', 'shared-defaults']);
    });

    it('accepts a helper-calling getter whose other spreads carry no defaults', () => {
      // The `...this.plain` spread is deliberate: the walk must follow it and find no defaults.
      const found = sites(
        `${IMPORT}import { ECRClient } from '@aws-sdk/client-ecr';
         class A {
           private readonly plain = { region: 'x' };
           private get opts() { return { ...awsClientDefaults(), ...this.plain }; }
           one() { return new SQSClient({ ...this.opts }); }
           two() { return new ECRClient({ ...this.opts }); }
         }`
      );
      expect(found.map((s) => s.verdict)).toEqual(['defaults-first', 'defaults-first']);
    });

    it('flags a helper-calling getter that also spreads a defaults-bearing bag', () => {
      const found = sites(
        `${IMPORT}import { ECRClient } from '@aws-sdk/client-ecr';
         class A {
           private readonly cached = { ...awsClientDefaults(), region: 'x' };
           private get opts() { return { ...awsClientDefaults(), ...this.cached }; }
           one() { return new SQSClient({ ...this.opts }); }
           two() { return new ECRClient({ ...this.opts }); }
         }`
      );
      expect(found.map((s) => s.verdict)).toEqual(['shared-defaults', 'shared-defaults']);
    });

    it('does NOT flag a getter spread — it is re-evaluated per client', () => {
      const found = sites(
        `${IMPORT}class A {
           private get clientOptions() { return { ...awsClientDefaults(), region: 'x' }; }
           one() { return new SQSClient({ ...this.clientOptions }); }
           two() { return new SQSClient({ ...this.clientOptions }); }
         }`
      );
      expect(found.map((s) => s.verdict)).toEqual(['defaults-first', 'defaults-first']);
    });

    it('flags a class FIELD spread, which unlike a getter is computed once', () => {
      const found = sites(
        `${IMPORT}class A {
           private readonly opts = { ...awsClientDefaults(), region: 'x' };
           one() { return new SQSClient({ ...this.opts }); }
           two() { return new SQSClient({ ...this.opts }); }
         }`
      );
      expect(found.map((s) => s.verdict)).toEqual(['shared-defaults', 'shared-defaults']);
    });

    it('accepts the same bag SPREAD, because the helper is then called per client', () => {
      const found = sites(
        `${IMPORT}import { ECRClient } from '@aws-sdk/client-ecr';
         const opts = { region: 'x' };
         const a = new SQSClient({ ...awsClientDefaults(), ...opts });
         const b = new ECRClient({ ...awsClientDefaults(), ...opts });`
      );
      expect(found.map((s) => s.verdict)).toEqual(['defaults-first', 'defaults-first']);
    });

    it('flags a defaults-bearing bag spread AFTER a direct call at the site', () => {
      const found = sites(
        `${IMPORT}import { ECRClient } from '@aws-sdk/client-ecr';
         const shared = { ...awsClientDefaults(), region: 'x' };
         const a = new SQSClient({ ...awsClientDefaults(), ...shared });
         const b = new ECRClient({ ...awsClientDefaults(), ...shared });`
      );
      expect(found.map((s) => s.verdict)).toEqual(['shared-defaults', 'shared-defaults']);
    });

    it('accepts the prescribed form — a defaults-FREE bag spread after the call', () => {
      const found = sites(
        `${IMPORT}import { ECRClient } from '@aws-sdk/client-ecr';
         const plain = { region: 'x' };
         const a = new SQSClient({ ...awsClientDefaults(), ...plain });
         const b = new ECRClient({ ...awsClientDefaults(), ...plain });`
      );
      expect(found.map((s) => s.verdict)).toEqual(['defaults-first', 'defaults-first']);
    });

    it('does not relabel a shared bag that lacks the defaults', () => {
      const found = sites(
        `${IMPORT}import { ECRClient } from '@aws-sdk/client-ecr';
         const opts = { region: 'x' };
         const a = new SQSClient(opts);
         const b = new ECRClient(opts);`
      );
      expect(found.map((s) => s.verdict)).toEqual(['missing', 'missing']);
    });

    it('leaves a bag used by ONE client alone', () => {
      const found = sites(
        `${IMPORT}const opts = { ...awsClientDefaults(), region: 'x' };\nnew SQSClient(opts);`
      );
      expect(found.map((s) => s.verdict)).toEqual(['defaults-first']);
    });

    it('sees a DESTRUCTURED dynamic import — the hole that made the sweep incomplete', () => {
      const found = sites(
        `const { STSClient } = await import('@aws-sdk/client-sts');
         const c = new STSClient({ region: 'x' });`
      );
      expect(found.map((s) => s.verdict)).toEqual(['missing']);
    });

    it('accepts a migrated destructured dynamic import', () => {
      const found = sites(
        `const { STSClient } = await import('@aws-sdk/client-sts');
         const c = new STSClient({ ...awsClientDefaults(), region: 'x' });`
      );
      expect(found.map((s) => s.verdict)).toEqual(['defaults-first']);
    });

    it('follows an ALIAS through a destructured dynamic import', () => {
      const found = sites(
        `const { S3Client: Bucket } = await import('@aws-sdk/client-s3');
         const c = new Bucket({ region: 'x' });`
      );
      expect(found.map((s) => s.verdict)).toEqual(['missing']);
    });

    it('sees the `new mod.XClient()` form of a dynamic namespace import', () => {
      const found = sites(
        `const mod = await import('@aws-sdk/client-sns');
         const c = new mod.SNSClient({ region: 'x' });`
      );
      expect(found.map((s) => s.verdict)).toEqual(['missing']);
    });

    it('does not treat a NON-SDK module binding as a client namespace', () => {
      const found = sites(
        `const helpers = await import('./helpers.js');
         const c = new helpers.FooClient({ region: 'x' });`
      );
      expect(found).toEqual([]);
    });

    it('counts two same-named single-use local bags as shared — fail-closed, by design', () => {
      const found = sites(
        `${IMPORT}import { ECRClient } from '@aws-sdk/client-ecr';
         function one() { const opts = { ...awsClientDefaults() }; return new SQSClient(opts); }
         function two() { const opts = { ...awsClientDefaults() }; return new ECRClient(opts); }`
      );
      expect(found.map((s) => s.verdict)).toEqual(['shared-defaults', 'shared-defaults']);
    });

    it('reports a config it cannot read as opaque rather than assuming it clean', () => {
      const found = sites(`${IMPORT}new SQSClient(buildConfig());`);
      expect(found.map((s) => s.verdict)).toEqual(['opaque']);
    });

    it('finds a construction split across lines', () => {
      const found = sites(`${IMPORT}new SQSClient(\n  {\n    region: 'x',\n  }\n);`);
      expect(found).toHaveLength(1);
      expect(found[0]!.verdict).toBe('missing');
    });
  });

  describe('the real tree', () => {
    const report = buildReport(join(repoRoot, 'src'), allowList);

    it('is green', () => {
      expect(report.gaps).toEqual([]);
      expect(report.staleAllowList).toEqual([]);
      expect(report.deadAllowList).toEqual([]);
    });

    it('still sees the population — a collapsed parse must fail loudly', () => {
      // Floors are deliberately round and below the real counts: they only catch a collapsed walk.
      expect(report.totalSites).toBeGreaterThanOrEqual(100);
      expect(report.filesWithSites).toBeGreaterThanOrEqual(50);
      expect(report.cleanSites).toBeGreaterThanOrEqual(25);
    });

    it('counts the aws-clients.ts bag, whose sites all go through one getter', () => {
      const found = findClientSites(
        join(repoRoot, 'src/utils/aws-clients.ts'),
        readFileSync(join(repoRoot, 'src/utils/aws-clients.ts'), 'utf8')
      );
      expect(found.length).toBeGreaterThanOrEqual(20);
      expect(found.every((site) => site.verdict === 'defaults-first')).toBe(true);
    });
  });

  describe('the detected population IS the real one', () => {
    /**
     * The text scan must stay independent of the AST walk, to catch binding shapes the walk cannot
     * see.
     */
    const CONSTRUCTION = /new\s+(?:[A-Za-z0-9_]+\.)?[A-Za-z0-9]+Client\s*\(/;

    function textScan(): { file: string; line: number; text: string }[] {
      const out: { file: string; line: number; text: string }[] = [];
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
            readFileSync(full, 'utf8').split('\n').forEach((text, i) => {
              if (CONSTRUCTION.test(text)) out.push({ file: full, line: i + 1, text });
            });
          }
        }
      };
      walk(join(repoRoot, 'src'));
      return out;
    }

    /**
     * Keep this cache scoped to this describe: the probe block mutates scratch copies and could
     * get pre-mutation verdicts.
     */
    let scanned: ReturnType<typeof textScan> | undefined;
    function scanOnce(): ReturnType<typeof textScan> {
      scanned ??= textScan();
      // Assert on every call, or the second case accepts a cached empty scan unchecked.
      expect(
        scanned.length,
        'the text scan found almost nothing -- it is the independent half of this ' +
          'reconciliation, so a collapsed scan makes both cases below vacuous. Check ' +
          '`CONSTRUCTION` and the directory `walk()` starts from.'
      ).toBeGreaterThanOrEqual(100);
      expect(new Set(scanned.map((h) => h.file)).size).toBeGreaterThanOrEqual(50);
      return scanned;
    }
    const siteCache = new Map<string, ReturnType<typeof findClientSites>>();
    function sitesOnce(file: string): ReturnType<typeof findClientSites> {
      let found = siteCache.get(file);
      if (found === undefined) {
        found = findClientSites(file, readFileSync(file, 'utf8'));
        siteCache.set(file, found);
      }
      return found;
    }

    it('finds no construction the AST walk did not, except in prose', () => {
      const detected = new Set<string>();
      for (const hit of scanOnce()) {
        for (const site of sitesOnce(hit.file)) detected.add(`${hit.file}:${site.line}`);
      }

      const unexplained = scanOnce().filter(
        (hit) =>
          !detected.has(`${hit.file}:${hit.line}`) &&
          !/^\s*(\*|\/\/)/.test(hit.text)
      );

      expect(
        unexplained.map((u) => `${u.file.replace(repoRoot + '/', '')}:${u.line}`),
        'a text scan found a client construction the AST walk has no verdict for. Either it ' +
          'is a binding shape `sdkClientIdentifiers` does not know (teach it, and add an ' +
          'accept/reject pair), or the line is prose (then it needs no action but this list ' +
          'needs re-reading). Do NOT widen the comment filter to make this pass.'
      ).toEqual([]);
    });

    it('the two methods agree on the SIZE, not just on the absence of surprises', () => {
      const scannedLines = new Set(scanOnce().map((h) => `${h.file}:${h.line}`));
      const detectedNotScanned: string[] = [];
      for (const hit of scanOnce()) {
        for (const site of sitesOnce(hit.file)) {
          if (!scannedLines.has(`${hit.file}:${site.line}`)) {
            detectedNotScanned.push(`${hit.file}:${site.line}`);
          }
        }
      }
      expect([...new Set(detectedNotScanned)]).toEqual([]);
    });
  });

  describe('the allow-list', () => {
    it('names only files that exist', () => {
      const missing = allowList.files.filter((file) => !existsSync(join(repoRoot, file)));
      expect(missing).toEqual([]);
    });

    it('is sorted and deduplicated, so regeneration produces a stable diff', () => {
      expect(allowList.files).toEqual([...new Set(allowList.files)].sort());
    });

    it('does not name a file PR 1 migrated', () => {
      const migrated = [
        'src/utils/aws-clients.ts',
        'src/utils/aws-client-defaults.ts',
        'src/cli/commands/bootstrap.ts',
        'src/utils/expected-bucket-owner.ts',
        'src/utils/aws-region-resolver.ts',
        'src/utils/bucket-region-client.ts',
        'src/assets/asset-storage.ts',
        'src/assets/asset-storage/verify.ts',
        'src/cli/config-loader.ts',
      ];
      expect(allowList.files.filter((file) => migrated.includes(file))).toEqual([]);
    });
  });

  describe('regression probes against the REAL tree', () => {
    it('reports a migrated file that loses its defaults', () => {
      const srcDir = scratchCopyOfSrc();
      const target = join(srcDir, 'utils/expected-bucket-owner.ts');
      writeFileSync(
        target,
        readFileSync(target, 'utf8').replace('...awsClientDefaults(),\n', '')
      );
      const report = buildReport(srcDir, allowList);
      expect(report.gaps.map((gap) => gap.file)).toContain('src/utils/expected-bucket-owner.ts');
    });

    it('reports the defaults moved out of first position', () => {
      const srcDir = scratchCopyOfSrc();
      const target = join(srcDir, 'utils/bucket-region-client.ts');
      writeFileSync(
        target,
        readFileSync(target, 'utf8').replace(
          '...awsClientDefaults({ profile: opts.profile }),\n    ...s3ClientDefaults(),\n    region: bucketRegion,',
          '...s3ClientDefaults(),\n    region: bucketRegion,\n    ...awsClientDefaults({ profile: opts.profile }),'
        )
      );
      const report = buildReport(srcDir, allowList);
      const verdicts = report.gaps
        .filter((gap) => gap.file === 'src/utils/bucket-region-client.ts')
        .map((gap) => gap.verdict);
      expect(verdicts).toEqual(['defaults-not-first']);
    });

    it('reports an allow-listed file that has become clean', () => {
      // The victim entry is synthesised because the real allow-list is empty.
      const srcDir = scratchCopyOfSrc();
      const victim = 'src/utils/expected-bucket-owner.ts';
      expect(
        allowList.files,
        'the victim must NOT be genuinely allow-listed, or this proves nothing'
      ).not.toContain(victim);
      const report = buildReport(srcDir, { files: [victim] });
      expect(report.staleAllowList).toContain(victim);
    });

    it('is EMPTY, which is the endpoint the ratchet was pointed at', () => {
      expect(
        allowList.files,
        'a file was re-added to the allow-list — say why in the $comment and in the PR'
      ).toEqual([]);
    });

    it('reports the shared-bag shape restored in the REAL asset-storage/verify.ts', () => {
      const srcDir = scratchCopyOfSrc();
      const target = join(srcDir, 'assets/asset-storage/verify.ts');
      const source = readFileSync(target, 'utf8');
      const start = source.indexOf(
        '  const clientOpts = { region, ...(opts.profile && { profile: opts.profile }) };'
      );
      const end = source.indexOf('  try {\n    try {\n      await s3Client.send(');
      expect(start, 'the anchored shape moved — re-point this probe').toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      writeFileSync(
        target,
        source.slice(0, start) +
          '  const clientOpts = {\n' +
          '    ...awsClientDefaults({ profile: opts.profile }),\n' +
          '    region,\n' +
          '    ...(opts.profile && { profile: opts.profile }),\n' +
          '  };\n' +
          '  const s3Client = new S3Client(clientOpts);\n' +
          '  const ecrClient = new ECRClient(clientOpts);\n' +
          source.slice(end)
      );
      const report = buildReport(srcDir, allowList);
      const verdicts = report.gaps
        .filter((gap) => gap.file === 'src/assets/asset-storage/verify.ts')
        .map((gap) => gap.verdict);
      expect(verdicts).toEqual(['shared-defaults', 'shared-defaults']);
    });

    it('reports the spread-shared bag restored in the REAL aws-region-resolver.ts', () => {
      const srcDir = scratchCopyOfSrc();
      const target = join(srcDir, 'utils/aws-region-resolver.ts');
      const source = readFileSync(target, 'utf8');
      const start = source.indexOf('    const auth = {\n      ...(opts.profile &&');
      const end = source.indexOf('    let probeRegion = explicitRegion ??');
      expect(start, 'the anchored shape moved — re-point this probe').toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      writeFileSync(
        target,
        (
          source.slice(0, start) +
          '    const auth = {\n' +
          '      ...awsClientDefaults({ profile: opts.profile }),\n' +
          '      ...(opts.profile && { profile: opts.profile }),\n' +
          '    };\n' +
          '    const explicitRegion = opts.region ?? opts.fallbackRegion;\n' +
          '    let client = new S3Client({ ...auth, region: explicitRegion });\n' +
          source.slice(end)
        ).replace(
          '      client = new S3Client({\n' +
            '        ...awsClientDefaults({ profile: opts.profile }),\n' +
            '        ...auth,\n' +
            '        region: probeRegion,\n' +
            '      });',
          '      client = new S3Client({ ...auth, region: probeRegion });'
        )
      );
      const report = buildReport(srcDir, allowList);
      const verdicts = report.gaps
        .filter((gap) => gap.file === 'src/utils/aws-region-resolver.ts')
        .map((gap) => gap.verdict);
      expect(verdicts).toEqual(['shared-defaults', 'shared-defaults']);
    });

    it('the SHIPPED --check consults all of that, not just the exported helpers', () => {
      const srcDir = scratchCopyOfSrc();
      const target = join(srcDir, 'utils/expected-bucket-owner.ts');
      writeFileSync(
        target,
        readFileSync(target, 'utf8').replace('...awsClientDefaults(),\n', '')
      );
      const result = spawnSync(
        process.execPath,
        [
          join(repoRoot, 'scripts/check-aws-client-defaults.ts'),
          '--check',
          `--src-dir=${srcDir}`,
          `--allow-list=${allowListPath}`,
        ],
        // Vitest's timeout cannot fire while spawnSync blocks; a hang surfaces as a null status.
        { encoding: 'utf8', timeout: CONTENDED_CASE_TIMEOUT_MS }
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('expected-bucket-owner.ts');
    });

    it('refuses --src-dir= outside --check, so it can never rewrite anything', () => {
      const result = spawnSync(
        process.execPath,
        [join(repoRoot, 'scripts/check-aws-client-defaults.ts'), '--src-dir=/tmp'],
        { encoding: 'utf8', timeout: CONTENDED_CASE_TIMEOUT_MS }
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('only valid with --check');
    });
  });

  describe('the S3Client half: s3ClientDefaults() (issue #5745)', () => {
    const verdicts = (source: string): string[] => sites(source).map((s) => s.verdict);

    it('refuses an S3Client that carries awsClientDefaults() but not s3ClientDefaults()', () => {
      expect(
        verdicts(
          `import { S3Client } from '@aws-sdk/client-s3';\nnew S3Client({ ...awsClientDefaults(), region: 'x' });`
        )
      ).toEqual(['s3-defaults-missing']);
    });

    it('accepts it anywhere after the first spread, and through a bag', () => {
      const IMPORT = `import { S3Client } from '@aws-sdk/client-s3';\n`;
      expect(
        verdicts(`${IMPORT}new S3Client({ ...awsClientDefaults(), ...s3ClientDefaults(), region: 'x' });`)
      ).toEqual(['defaults-first']);
      expect(
        verdicts(
          `${IMPORT}new S3Client({ ...ambientClientDefaults(), region: 'x', ...s3ClientDefaults({ explicitEndpoint: true }) });`
        )
      ).toEqual(['defaults-first']);
      expect(
        verdicts(
          `${IMPORT}class A { get o() { return { ...awsClientDefaults(), x: 1 }; } m() { return new S3Client({ ...this.o, ...s3ClientDefaults() }); } }`
        )
      ).toEqual(['defaults-first']);
    });

    it('reports the louder generic verdict first', () => {
      expect(
        verdicts(`import { S3Client } from '@aws-sdk/client-s3';\nnew S3Client({ region: 'x' });`)
      ).toEqual(['missing']);
    });

    it('binds through an alias, a destructured dynamic import and a namespace import', () => {
      expect(
        verdicts(
          `import { S3Client as B } from '@aws-sdk/client-s3';\nnew B({ ...awsClientDefaults() });`
        )
      ).toEqual(['s3-defaults-missing']);
      expect(
        verdicts(
          `async function f() { const { S3Client } = await import('@aws-sdk/client-s3'); return new S3Client({ ...awsClientDefaults() }); }`
        )
      ).toEqual(['s3-defaults-missing']);
      expect(
        verdicts(
          `async function f() { const m = await import('@aws-sdk/client-s3'); return new m.S3Client({ ...awsClientDefaults() }); }`
        )
      ).toEqual(['s3-defaults-missing']);
    });

    it('leaves the other S3-family packages and other clients alone (no forcePathStyle there)', () => {
      expect(
        verdicts(
          `import { S3ControlClient } from '@aws-sdk/client-s3-control';\nimport { SQSClient } from '@aws-sdk/client-sqs';\nnew S3ControlClient({ ...awsClientDefaults() });\nnew SQSClient({ ...awsClientDefaults() });`
        )
      ).toEqual(['defaults-first', 'defaults-first']);
    });

    it('sees the real S3Client population (floor), every site carrying the helper', () => {
      const files: string[] = [];
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith('.ts')) files.push(full);
        }
      };
      walk(join(repoRoot, 'src'));
      const s3Sites = files.flatMap((file) =>
        findClientSites(file, readFileSync(file, 'utf8')).filter((site) => site.client === 'S3Client')
      );
      const textCount = files.reduce(
        (n, file) =>
          n +
          readFileSync(file, 'utf8')
            .split('\n')
            .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
            .filter((line) => /new\s+(?:[A-Za-z_$][\w$]*\.)?S3Client\(/.test(line)).length,
        0
      );
      expect(s3Sites.length).toBe(textCount);
      expect(s3Sites.length).toBeGreaterThanOrEqual(29);
      expect(s3Sites.filter((site) => !site.s3)).toEqual([]);
      expect(s3Sites.filter((site) => site.verdict !== 'defaults-first')).toEqual([]);
    });

    it('reports the REAL bucket-region rebuild losing the helper, through the shipped --check', () => {
      const srcDir = scratchCopyOfSrc();
      const target = join(srcDir, 'utils/bucket-region-client.ts');
      const before = readFileSync(target, 'utf8');
      const after = before.replace('    ...s3ClientDefaults(),\n', '');
      expect(after, 'the anchored spread moved — re-point this probe').not.toBe(before);
      writeFileSync(target, after);
      const report = buildReport(srcDir, allowList);
      expect(
        report.gaps
          .filter((gap) => gap.file === 'src/utils/bucket-region-client.ts')
          .map((gap) => gap.verdict)
      ).toEqual(['s3-defaults-missing']);
      const result = spawnSync(
        process.execPath,
        [
          join(repoRoot, 'scripts/check-aws-client-defaults.ts'),
          '--check',
          `--src-dir=${srcDir}`,
          `--allow-list=${allowListPath}`,
        ],
        { encoding: 'utf8', timeout: CONTENDED_CASE_TIMEOUT_MS }
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('bucket-region-client.ts');
      expect(result.stderr).toContain('s3-defaults-missing');
    });
  });
  // File-wide timeout: real-tree cases copy and parse all of src/ and slow severalfold on a loaded
  // machine.
}, CONTENDED_CASE_TIMEOUT_MS);
