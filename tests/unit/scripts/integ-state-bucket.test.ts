import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  collectStateDestroyInvocations,
  checkFixture,
} from '../../../scripts/check-integ-state-bucket.js';

const INTEG_ROOT = join(import.meta.dirname, '../../../tests/integration');
const CLI = 'node "${LOCAL_DIST}"';

/**
 * Must not reuse the classifier's normalizer (both could over-strip and agree); being cruder is
 * the safe direction.
 */
function stripProseForAudit(script: string): string {
  return script
    .split('\n')
    .filter((l) => !/^\s*#/.test(l) && !/^\s*echo\b/.test(l))
    .map((l) => l.replace(/\s#.*$/, ''))
    .join('\n');
}

function readFixtures() {
  return readdirSync(INTEG_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(INTEG_ROOT, e.name, 'verify.sh')))
    .map((e) => ({
      name: e.name,
      path: join(INTEG_ROOT, e.name, 'verify.sh'),
      ...checkFixture(readFileSync(join(INTEG_ROOT, e.name, 'verify.sh'), 'utf8')),
    }));
}

const parse = (script: string) => collectStateDestroyInvocations(script).invocations;

describe('collectStateDestroyInvocations', () => {
  it('accepts the canonical form', () => {
    const inv = parse(
      `${CLI} state destroy "\${STACK}" --state-bucket "\${STATE_BUCKET:-}" --region "\${REGION}" --yes\n`,
    );
    expect(inv).toHaveLength(1);
    expect(inv[0]!.passesStateBucket).toBe(true);
  });

  it('flags an invocation that omits the flag', () => {
    const inv = parse(
      `${CLI} state destroy "\${STACK}" --region "\${REGION}" --yes\n`,
    );
    expect(inv).toHaveLength(1);
    expect(inv[0]!.passesStateBucket).toBe(false);
  });

  it.each([
    ['plain', `${CLI} state destroy "\${STACK}" --region "\${R}" --yes`],
    ['&&-guarded', `[ -x "\${LOCAL_DIST}" ] && ${CLI} state destroy "\${STACK}" --region "\${R}" --yes`],
    ['if-guarded', `if ${CLI} state destroy "\${STACK}" --region "\${R}" --yes; then :; fi`],
    ['env-prefixed', `CDKD_TEST_UPDATE=true ${CLI} state destroy "\${STACK}" --region "\${R}" --yes`],
    ['bare \${CLI} var', `\${CLI} state destroy "\${STACK}" --region "\${R}" --yes`],
    [
      'continuation-joined',
      `${CLI} state destroy "\${STACK}" \\\n  --region "\${R}" --yes`,
    ],
    ['indented in a function', `cleanup() {\n  ${CLI} state destroy "\${S}" --region "\${R}" --yes\n}`],
  ])('sees the %s shape', (_label, script) => {
    const inv = parse(`${script}\n`);
    expect(inv).toHaveLength(1);
    expect(inv[0]!.passesStateBucket).toBe(false);
  });

  it('credits the flag when it lands on a continuation line', () => {
    const inv = parse(
      `${CLI} state destroy "\${STACK}" --state-bucket "\${STATE_BUCKET:-}" \\\n  --region "\${R}" --yes\n`,
    );
    expect(inv[0]!.passesStateBucket).toBe(true);
  });

  it('accepts the --state-bucket=value spelling', () => {
    const inv = parse(
      `${CLI} state destroy "\${STACK}" --state-bucket="\${STATE_BUCKET:-}" --yes\n`,
    );
    expect(inv[0]!.passesStateBucket).toBe(true);
  });

  it.each([
    ['a comment', `# ${CLI} state destroy "\${STACK}" --yes`],
    ['a trailing comment', `echo hi  # then ${CLI} state destroy "\${S}" --yes`],
    ['an echo hint', `echo "    node \${LOCAL_DIST} state destroy \${STACK} --yes" >&2`],
    ['a heredoc body', `cat <<'EOF'\n${CLI} state destroy "\${S}" --yes\nEOF`],
    ['prose naming the command', `echo "destroying stack via cdkd state destroy"`],
  ])('ignores %s', (_label, script) => {
    expect(parse(`${script}\n`)).toEqual([]);
  });

  it('does not match a different subcommand', () => {
    expect(
      parse(`${CLI} state show "\${STACK}" --yes\n`),
    ).toEqual([]);
    expect(parse(`${CLI} destroy "\${STACK}" --yes\n`)).toEqual([]);
  });

  it('does not match a non-cdkd binary', () => {
    expect(
      parse(`terraform state destroy "\${STACK}" --yes\n`),
    ).toEqual([]);
  });

  it('finds both invocations when a line runs two', () => {
    const inv = parse(
      `${CLI} state destroy "\${A}" --yes; ${CLI} state destroy "\${B}" --state-bucket "\${SB}" --yes\n`,
    );
    expect(inv.map((i) => i.passesStateBucket)).toEqual([false, true]);
  });
});

describe('integ fixture state-bucket convention (#1567)', () => {
  const fixtures = readFixtures();
  const all = fixtures.flatMap((f) => f.invocations);

  it('finds the fixture tree', () => {
    expect(fixtures.length).toBeGreaterThan(100);
  });

  it('parses the invocations it claims to', () => {
    expect(all.length).toBeGreaterThanOrEqual(165);
    expect(fixtures.filter((f) => f.invocations.length > 0).length).toBeGreaterThanOrEqual(160);
  });

  it('parses a state destroy out of every fixture whose code contains one', () => {
    const missed = fixtures
      .filter((f) => {
        const code = stripProseForAudit(readFileSync(f.path, 'utf8'));
        return code.includes('state destroy') && f.invocations.length === 0;
      })
      .map((f) => f.name);
    expect(missed).toEqual([]);
  });

  it('recognizes the binary in every state destroy it finds', () => {
    const unrecognized = fixtures
      .filter((f) => f.unrecognized.length > 0)
      .map((f) => `${f.name}: ${f.unrecognized[0]!.slice(0, 90)}`);
    expect(unrecognized).toEqual([]);
  });

  it('every state destroy passes --state-bucket explicitly', () => {
    const offenders = fixtures
      .filter((f) => f.offenders.length > 0)
      .map((f) => `${f.name}: ${f.offenders[0]!.command.slice(0, 90)}`);
    expect(offenders).toEqual([]);
  });

  it('uses the set -u-safe ${STATE_BUCKET:-} form', () => {
    const bad = fixtures
      .flatMap((f) => f.invocations.map((i) => ({ name: f.name, ...i })))
      .filter((i) => isUnguardedStateBucket(i.command))
      .map((i) => i.name);
    expect(bad).toEqual([]);
  });
});

function isUnguardedStateBucket(command: string): boolean {
  return /--state-bucket[= ]"?\$(?:\{STATE_BUCKET\}|STATE_BUCKET\b)/.test(command);
}

describe('isUnguardedStateBucket', () => {
  it.each([
    ['braced unguarded', '--state-bucket "${STATE_BUCKET}" --yes', true],
    ['unbraced unguarded', '--state-bucket "$STATE_BUCKET" --yes', true],
    ['unquoted unguarded', '--state-bucket ${STATE_BUCKET} --yes', true],
    ['equals form unguarded', '--state-bucket="${STATE_BUCKET}" --yes', true],
    ['guarded', '--state-bucket "${STATE_BUCKET:-}" --yes', false],
    ['guarded equals form', '--state-bucket="${STATE_BUCKET:-}" --yes', false],
    ['guarded with default', '--state-bucket "${STATE_BUCKET:-fallback}" --yes', false],
    ['a different variable', '--state-bucket "${OTHER_BUCKET}" --yes', false],
  ])('%s', (_label, command, expected) => {
    expect(isUnguardedStateBucket(command)).toBe(expected);
  });
});

describe('real-code fail probe', () => {
  it('reports a real fixture whose flag is removed again', () => {
    const path = join(INTEG_ROOT, 'apigateway/verify.sh');
    const original = readFileSync(path, 'utf8');
    expect(original).toContain('--state-bucket "${STATE_BUCKET:-}"');

    const regressed = original.replace(' --state-bucket "${STATE_BUCKET:-}"', '');
    expect(regressed).not.toEqual(original);

    const verdict = checkFixture(regressed);
    expect(verdict.offenders).toHaveLength(1);
    expect(verdict.offenders[0]!.command).toContain('state destroy');
    expect(checkFixture(original).offenders).toEqual([]);
  });

  it('reports a real fixture whose binary spelling is unrecognized', () => {
    const original = readFileSync(join(INTEG_ROOT, 'apigateway/verify.sh'), 'utf8');
    const regressed = original.replaceAll('node "${LOCAL_DIST}"', 'node dist/cli.js');

    const verdict = checkFixture(regressed);
    expect(verdict.invocations).toEqual([]);
    expect(verdict.unrecognized.length).toBeGreaterThanOrEqual(1);
    expect(verdict.unrecognized[0]).toContain('state destroy');
  });
});

describe('the premise that makes the ${STATE_BUCKET:-} form safe', () => {
  it('treats an empty --state-bucket as not-supplied', async () => {
    const { resolveStateBucketWithSource } = await import('../../../src/cli/config-loader.js');
    const saved = process.env['CDKD_STATE_BUCKET'];
    process.env['CDKD_STATE_BUCKET'] = 'env-bucket';
    try {
      expect(resolveStateBucketWithSource('real-bucket')?.bucket).toBe('real-bucket');
      expect(resolveStateBucketWithSource('')?.bucket).toBe('env-bucket');
      expect(resolveStateBucketWithSource(undefined)?.bucket).toBe('env-bucket');
    } finally {
      if (saved === undefined) delete process.env['CDKD_STATE_BUCKET'];
      else process.env['CDKD_STATE_BUCKET'] = saved;
    }
  });
});
