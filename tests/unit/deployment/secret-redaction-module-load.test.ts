/**
 * Must load under native Node ESM in a child process: vitest's module runner tolerates the import
 * cycle this catches.
 */
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript-v6';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';

const DIR = join(import.meta.dirname, '../../../src/deployment/secret-redaction');
const MODULES = readdirSync(DIR, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.ts'))
  .map((f) => f.split(sep).join('/'))
  .sort();

/** Vitest cannot interrupt a synchronous spawn, so the spawn needs the case's timeout too. */
const LOAD_TIMEOUT_MS = 30_000;

/** Each may import only another one listed here, so copying it beside the split cannot hide a cycle. */
const LEAF_DEPENDENCIES = [
  'utils/display-safe.ts',
  'utils/json-text-mark.ts',
  'utils/own-keys.ts',
  'utils/parameter-types.ts',
  'utils/regexp.ts',
  'utils/tag-list-key.ts',
  'provisioning/mirrored-values.ts',
  'provisioning/readback-key-aliases.ts',
  'provisioning/cloud-control/versioned-read-members.ts',
  'provisioning/create-only-credential-attributes.ts',
];

let root = '';
let out = '';

function transpileTo(source: string, target: string): void {
  const { outputText } = ts.transpileModule(readFileSync(source, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      verbatimModuleSyntax: true,
    },
  });
  writeFileSync(target, outputText);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cdkd-secret-redaction-load-'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  // The one npm package the directory imports.
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(
    realpathSync(join(import.meta.dirname, '../../../node_modules/yaml')),
    join(root, 'node_modules', 'yaml')
  );
  out = join(root, 'deployment', 'secret-redaction');
  mkdirSync(out, { recursive: true });
  for (const file of MODULES) {
    const target = join(out, file.replace(/\.ts$/, '.js'));
    mkdirSync(dirname(target), { recursive: true });
    transpileTo(join(DIR, file), target);
  }
  for (const dep of LEAF_DEPENDENCIES) {
    const target = join(root, dep.replace(/\.ts$/, '.js'));
    mkdirSync(dirname(target), { recursive: true });
    transpileTo(join(import.meta.dirname, '../../../src', dep), target);
  }
}, 30_000);

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function exportCountOf(file: string): number {
  const url = pathToFileURL(join(out, file.replace(/\.ts$/, '.js'))).href;
  const stdout = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `const m = await import(${JSON.stringify(url)}); console.log(Object.keys(m).length);`],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: LOAD_TIMEOUT_MS }
  );
  return Number(stdout.trim());
}

describe('secret-redaction module load order', () => {
  it('finds the split modules (guards against passing by reading nothing)', () => {
    expect(MODULES.length).toBeGreaterThanOrEqual(12);
    expect(MODULES).toContain('rules.ts');
    expect(MODULES.filter((f) => f.startsWith('nested-stack/')).length).toBeGreaterThanOrEqual(6);
    expect(MODULES.filter((f) => f.startsWith('redact-path/')).length).toBeGreaterThanOrEqual(6);
    expect(MODULES).toContain('redact-path/reference-tokens.ts');
    expect(MODULES.filter((f) => f.startsWith('redact-state/')).length).toBeGreaterThanOrEqual(1);
    expect(MODULES).toContain('redact-state/scrub-record.ts');
    expect(MODULES.filter((f) => f.startsWith('positions/')).length).toBeGreaterThanOrEqual(2);
    expect(MODULES).toContain('positions/skeleton.ts');
    expect(MODULES).toContain('positions/spans.ts');
  });

  it.each(MODULES)(
    '%s loads as the first module of a fresh graph',
    (file) => {
      expect(exportCountOf(file)).toBeGreaterThan(0);
    },
    LOAD_TIMEOUT_MS
  );
});
