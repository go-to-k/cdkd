import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/** GATE_PERL_WORD must stay even with no gate consumers: two shell class fences interpolate it. */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HOOKS = join(repoRoot, '.claude', 'hooks');
const LIB = join(HOOKS, 'lib', 'command-match.sh');

function consumers(): string[] {
  return readdirSync(HOOKS)
    .filter((f) => f.endsWith('.sh') && !f.endsWith('.test.sh'))
    .filter((f) => readFileSync(join(HOOKS, f), 'utf8').includes('GATE_PERL_WORD'))
    .sort();
}

function perlPrograms(source: string): { body: string; whole: string }[] {
  // `-\S*e` matches fused flags like `-ne`; the one-line alternative must come first or a match
  // swallows later programs.
  const re =
    /perl\s+(?:-\S+\s+)*-\S*e\s+(?:"\$GATE_PERL_WORD")?(?:'([^'\n]*)'|'([\s\S]*?)'\s*2>\/dev\/null)/g;
  return [...source.matchAll(re)].map((m) => ({ body: m[1] ?? m[2] ?? '', whole: m[0] }));
}

describe('GATE_PERL_WORD consumers', () => {
  it('the library header names the same count as the tree', () => {
    const found = consumers();
    const words: Record<number, string> = {
      0: 'NO',
      1: 'ONE',
      2: 'TWO',
      3: 'THREE',
      4: 'FOUR',
      5: 'FIVE',
      6: 'SIX',
      7: 'SEVEN',
      8: 'EIGHT',
    };
    const word = words[found.length];
    expect(word, `no spelling for ${found.length} consumers`).toBeDefined();
    const lib = readFileSync(LIB, 'utf8');
    // Search only this block: phrases like "one gate" occur elsewhere in the file and would
    // satisfy the check.
    const BLOCK_START = '# ── A shell WORD, for the gates that extract with PERL';
    const blockStart = lib.indexOf(BLOCK_START);
    expect(
      blockStart,
      `could not find the "${BLOCK_START}" block in command-match.sh; this assertion reads the count out of that block, so a rename here would make it search nothing`,
    ).toBeGreaterThanOrEqual(0);
    const rest = lib.slice(blockStart + BLOCK_START.length);
    const end = rest.search(/\n# ──|\n[^#\n]/);
    const block = rest.slice(0, end === -1 ? undefined : end);
    expect(
      new RegExp(`\\b${word}\\s+gates?\\b`, 'i').test(block),
      `the "A shell WORD" block in command-match.sh should say "${word} gate${found.length === 1 ? '' : 's'}"; consumers are:\n  ${found.join('\n  ')}`,
    ).toBe(true);
  });

  it('the library header names every consumer by name', () => {
    const lib = readFileSync(LIB, 'utf8');
    for (const f of consumers()) {
      const stem = f.replace(/-gate\.sh$/, '').replace(/\.sh$/, '');
      expect(lib.includes(stem), `command-match.sh does not name ${f}`).toBe(true);
    }
  });
});

describe('perl programs are self-contained', () => {
  it('every program calling line_writes reaches it through the prelude', () => {
    const offenders: string[] = [];
    for (const f of consumers()) {
      const src = readFileSync(join(HOOKS, f), 'utf8');
      perlPrograms(src).forEach(({ body, whole }, i) => {
        // Check only the invocation before the quote: a marker mentioned in the program body must
        // not count.
        const hasPrelude = whole.slice(0, whole.indexOf("'")).includes('"$GATE_PERL_WORD"');
        if (body.includes('line_writes(')) {
          if (body.includes('sub line_writes')) {
            offenders.push(`${f} program #${i}: defines line_writes privately again`);
          }
          if (!body.includes('my $want')) offenders.push(`${f} program #${i}: no $want`);
          if (!hasPrelude) {
            offenders.push(`${f} program #${i}: calls line_writes without the prelude`);
          }
        }
        if ((body.includes('$GW') || body.includes('gate_unq(')) && !hasPrelude) {
          offenders.push(`${f} program #${i}: uses $GW/gate_unq without the prelude`);
        }
      });
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('the extractor reaches every perl invocation in every consumer', () => {
    const offenders: string[] = [];
    for (const f of consumers()) {
      const src = readFileSync(join(HOOKS, f), 'utf8');
      const invocations = [...src.matchAll(/perl\s+(?:-\S+\s+)*-\S*e\s+(?:"\$GATE_PERL_WORD")?'/g)].length;
      const extracted = perlPrograms(src).length;
      if (invocations !== extracted) {
        offenders.push(`${f}: ${invocations} perl invocations, ${extracted} extracted`);
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('every consumer guards the prelude functionally, at top level', () => {
    const offenders: string[] = [];
    for (const f of consumers()) {
      const src = readFileSync(join(HOOKS, f), 'utf8');
      // The guard must be top level: inside `$( )`, `exit 2` ends only the subshell.
      const call = src.match(/^gate_perl_word_or_die \S+ \|\| exit 2$/m);
      if (!call) offenders.push(`${f}: no top-level \`gate_perl_word_or_die ... || exit 2\``);
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });
});
