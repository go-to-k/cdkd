import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { destroyRunnerSourceFiles } from './_destroy-runner-source.js';

const RUNNER_FILES = destroyRunnerSourceFiles().map((file) => join(process.cwd(), file));
const LOCK_GUARD = join(process.cwd(), 'src/cli/commands/stack-lock-guard.ts');
const FINAL_SNAPSHOT = join(process.cwd(), 'src/provisioning/final-snapshot/shared.ts');

function codeOf(file: string): string {
  return readFileSync(file, 'utf-8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('destroy-runner keeps each caught-value read on the helper matching its form', () => {
  it('reads the whole runner family', () => {
    expect(RUNNER_FILES.length).toBeGreaterThanOrEqual(8);
  });
  const source = RUNNER_FILES.map(codeOf).join('\n');

  it('reads the operator-facing delete-failure line with safeStringify, not .detail', () => {
    const candidates = source
      .split('\n')
      .filter((l) => l.includes('✗ Failed to delete ${displaySafe(logicalId)}:'));
    // Exclude `wrapped.` explicitly: it logs cdkd's own ProvisioningError, not a caught value,
    // even if it later uses a helper.
    const caughtValueLine = candidates
      .filter((l) => !l.includes('wrapped.'))
      .find((l) => /(?:safeStringify|describeAwsFailure)\(/.test(l));

    expect(candidates.length, 'the delete-failure log lines were not found — reworded?').toBe(2);
    expect(caughtValueLine, 'no caught-value read among them — reworded?').toBeDefined();
    expect(
      caughtValueLine,
      'a bare String() site must read safeStringify: `.detail` is `err.message` and drops the name'
    ).toContain('safeStringify(');
  });

  it('leaves no bare String() read of a caught value behind', () => {
    // Take bindings from the files' own `catch (x)` clauses: a fixed name list passes vacuously
    // after a rename.
    const files = [...RUNNER_FILES, LOCK_GUARD].map((file) => ({ file, code: codeOf(file) }));
    const bindings = files.flatMap(({ code }) =>
      [...code.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g)].map((m) => m[1]!)
    );

    expect(bindings.length, 'no catch bindings found — did the parse break?').toBeGreaterThan(8);

    const offenders = files
      .flatMap(({ file, code }) =>
        code.split('\n').map((text, i) => ({ line: `${file.split('/').pop()}:${i + 1}`, text }))
      )
      .filter(({ text }) =>
        bindings.some((b) => {
          const safe = b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return [
            `\\bString\\(\\s*${safe}\\s*\\)`,
            `\\$\\{\\s*${safe}\\s*\\}`,
            `['\`"][^'\`"]*['\`"]\\s*\\+\\s*${safe}\\b`,
            `\\b${safe}\\s*\\+\\s*['\`"]`,
          ].some((re) => new RegExp(re).test(text));
        })
      );

    expect(
      offenders.map((o) => `${o.line}: ${o.text.trim()}`),
      'a caught value read with a bare String() throws out of the last handler on the destroy path'
    ).toEqual([]);
  });
});

describe('final-snapshot keeps its shared stringifier guarded', () => {
  it('reads its caught value through the guard, not a bare ternary', () => {
    const code = codeOf(FINAL_SNAPSHOT);
    const body = /function errMsg\([^)]*\)[^{]*\{([\s\S]*?)\n\}/.exec(code)?.[1];

    expect(body, 'errMsg was not found — renamed or reshaped?').toBeDefined();
    expect(body, 'a bare String() here throws before anything records the failure').not.toMatch(
      /\bString\(/
    );
    expect(body).toContain('describeAwsFailure(');
  });
});
