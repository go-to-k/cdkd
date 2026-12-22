import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';

/**
 * Source-level check: the token-scan refusal is unreachable by any input, so no behavioural test
 * can cover it.
 */

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DRIFT_DIR = `${REPO_ROOT}src/cli/commands/drift/`;
const DRIFT_SOURCES = [
  `${REPO_ROOT}src/cli/commands/drift.ts`,
  ...readdirSync(DRIFT_DIR, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .sort()
    .map((f) => `${DRIFT_DIR}${f}`),
];

const REFUSAL_CODES = [
  'DRIFT_SECRET_REGION_AMBIGUOUS',
  'DRIFT_SECRET_TOKEN_SCAN_MISMATCH',
  'DRIFT_SECRET_REGION_UNKNOWN',
];

function driftSource(): string {
  return DRIFT_SOURCES.map((f) => readFileSync(f, 'utf8')).join('\n');
}

function linesMentioning(source: string, needle: string): string[] {
  return source.split('\n').filter((line) => line.includes(needle));
}

describe('a drift secret refusal declares itself by CLASS, not by an enumerated code (issue #2108)', () => {
  it('raises every refusal through DriftSecretRefusalError', () => {
    const source = driftSource();

    expect(source).toContain('class DriftSecretRefusalError extends CdkdError');
    expect(source).toContain('function isDriftSecretRefusal(');

    for (const code of REFUSAL_CODES) {
      const lines = linesMentioning(source, `'${code}'`);
      expect(lines, `${code} should be raised exactly once`).toHaveLength(1);
      expect(
        lines[0],
        `${code} must not be compared against — branch on isDriftSecretRefusal instead`
      ).not.toContain('===');
    }

    const constructions = source.split('new DriftSecretRefusalError(').length - 1;
    expect(constructions, 'every refusal must construct DriftSecretRefusalError').toBe(
      REFUSAL_CODES.length
    );
  });

  it('picks the refusal wording from the predicate at BOTH call sites', () => {
    const source = driftSource();

    const refusalWordings = ['refused to resolve a dynamic reference', 'refused to re-resolve a'];
    for (const wording of refusalWordings) {
      expect(source, `the ${wording} branch should still exist`).toContain(wording);
    }
    const predicateUses = source.split('isDriftSecretRefusal(err)').length - 1;
    expect(predicateUses, 'both wording branches must ask the predicate').toBe(
      refusalWordings.length
    );
  });
});
