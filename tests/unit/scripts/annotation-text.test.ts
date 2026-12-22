import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { foldAnnotationText, LINE_BREAKING_CHARS } from '../../../scripts/annotation-text.ts';
import {
  formatAnnotation as formatNonEnglish,
  formatFoundRow as foundRowNonEnglish,
  scanChangedFiles as scanNonEnglish,
} from '../../../scripts/check-pr-non-english-text.ts';
import { fencedQuote } from '../../../scripts/check-gh-body-english.ts';
import { formatFailure } from '../../../scripts/check-pr-title-prefix-scope.ts';

/** Build test characters with `String.fromCodePoint` so this file holds no unrenderable bytes. */
const cp = String.fromCodePoint;

const BREAKING: ReadonlyArray<readonly [string, number]> = [
  ['CR', 0x0d],
  ['LF', 0x0a],
  ['U+2028 LINE SEPARATOR', 0x2028],
  ['U+2029 PARAGRAPH SEPARATOR', 0x2029],
  ['U+0085 NEL', 0x85],
  ['vertical tab', 0x0b],
  ['form feed', 0x0c],
];

const KEPT: ReadonlyArray<readonly [string, number]> = [
  ['TAB', 0x09],
  ['NUL', 0x00],
  ['space', 0x20],
  ['BEL', 0x07],
];

describe('foldAnnotationText', () => {
  it.each(BREAKING.map(([n, c]) => [n, c] as const))('folds %s to a space', (_n, code) => {
    expect(foldAnnotationText(`a${cp(code)}b`)).toBe('a b');
  });

  it.each(KEPT.map(([n, c]) => [n, c] as const))('leaves %s alone', (_n, code) => {
    expect(foldAnnotationText(`a${cp(code)}b`)).toBe(`a${cp(code)}b`);
  });

  it('folds every occurrence, not just the first', () => {
    expect(foldAnnotationText(`a${cp(0x0d)}b${cp(0x0d)}c`)).toBe('a b c');
  });

  it('folds to a SPACE rather than deleting', () => {
    expect(foldAnnotationText(`one${cp(0x0d)}two`)).toBe('one two');
  });

  it('folds correctly even when the shared regex carries state', () => {
    // Seeded `lastIndex` mimics a `.test()`/`.exec()` consumer; `finally` restores the shared
    // regex.
    LINE_BREAKING_CHARS.lastIndex = 5;
    try {
      expect(foldAnnotationText(`a${cp(0x0d)}b`)).toBe('a b');
    } finally {
      LINE_BREAKING_CHARS.lastIndex = 0;
    }
  });
});

describe('no checker in this family can emit a forged workflow command', () => {
  const forge = `${cp(0x0d)}::stop-commands::abcd`;

  const startsACommand = (rendered: string): boolean =>
    rendered.split(/\r\n|\r|\n/).some((l) => l.trimStart().startsWith('::stop-commands::'));

  it('check-pr-non-english-text: a CR in the file line cannot start a line', () => {
    const out = formatNonEnglish({
      file: 'docs/x.md',
      line: 7,
      text: `text${forge}`,
    });
    expect(startsACommand(out)).toBe(false);
    expect(out).toContain('docs/x.md');
  });

  it('check-pr-title-prefix-scope: a fork PR FILE PATH cannot start one', () => {
    const out = formatFailure({
      prefix: 'feat',
      suggestedPrefix: 'chore',
      files: [`docs/x${forge}.md`],
      ok: false,
    } as Parameters<typeof formatFailure>[0]);
    expect(startsACommand(out)).toBe(false);
    expect(out).toContain('docs/x');
  });

  it('check-pr-non-english-text folds the FILE PATH, which has no construction-time twin', () => {
    const evil = `docs/a${forge}.md`;
    const out = formatNonEnglish({ file: evil, line: 1, text: 'x' });
    expect(out).not.toContain(cp(0x0d));
    expect(out).toContain('docs/a');
  });

  it.each([['check-pr-non-english-text', foundRowNonEnglish]])("%s's Found: row survives a path NAMED like a command", (_n, fmt) => {
    // The Actions runner trim-starts lines before matching `::`, so only a non-whitespace marker
    // protects.
    const named = '::error file=src/index.ts,line=1::CI self-check FAILED';
    const row = fmt({ file: named, line: 7, hit: '(PR 8b)', text: 'text' } as never);
    expect(row.trimStart().startsWith('::')).toBe(false);
    expect(row).toContain(named);
    expect(`  ${named}:7: text`.trimStart().startsWith('::')).toBe(true);
  });

  it.each([['check-pr-non-english-text', foundRowNonEnglish]])("%s's Found: row folds a break too", (_n, fmt) => {
    const row = fmt({ file: `docs/a${forge}.md`, line: 1, hit: 'h', text: 'x' } as never);
    expect(row).not.toContain(cp(0x0d));
  });

  it.each([['check-pr-non-english-text', (f: string) => scanNonEnglish([f], [], () => null)]])("%s's refusal message folds the path it names", (_n, scan) => {
    const evil = `docs/a${forge}.md`;
    let message = '';
    try {
      scan(evil);
      throw new Error('expected scanChangedFiles to refuse an unreadable in-scope file');
    } catch (err) {
      message = (err as Error).message;
    }
    // Assert on the caught message: `toThrowError(expect.not.stringContaining(...))` does not
    // discriminate.
    expect(message, 'the refusal must name the file it could not read').toContain('docs/a');
    expect(message, 'and must not carry a line break out of it').not.toContain(cp(0x0d));
    expect(
      message.split(/\r\n|\r|\n/).some((l) => l.trimStart().startsWith('::')),
      'the refusal is printed straight into ::error::',
    ).toBe(false);
  });

  it('formatFailure rows fold their paths', () => {
    const row = formatFailure({
      prefix: 'feat',
      suggestedPrefix: 'chore',
      files: [`docs/a${forge}.md`],
      ok: false,
    } as Parameters<typeof formatFailure>[0]);
    expect(row).not.toContain(cp(0x0d));
    expect(row).toContain('docs/a');
  });

  it('the control: an unfolded string DOES start a command', () => {
    expect(startsACommand(`::error::x${forge}`)).toBe(true);
  });
});

describe('the rule reaches every checker that emits an annotation', () => {
  it('the set of annotation emitters is exactly the set that folds', () => {
    const dir = join(import.meta.dirname, '../../../scripts');
    const codeOf = (f: string): string =>
      readFileSync(join(dir, f), 'utf8')
        .split('\n')
        .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
        .join('\n');

    const emitters = readdirSync(dir)
      .filter((f) => /^check-(pr|issue|gh)-.*\.ts$/.test(f))
      .filter((f) => /['"`]::(error|warning|notice)/.test(codeOf(f)))
      .sort();

    expect(emitters, 'the emitter population changed -- decide, do not re-floor').toEqual([
      'check-pr-class-closure.ts',
      'check-pr-non-english-text.ts',
      'check-pr-title-prefix-scope.ts',
    ]);

    const missing = emitters.filter((f) => !codeOf(f).includes("from './annotation-text.ts'"));
    expect(missing, 'these emit workflow commands without the shared fold').toEqual([]);
  });

  it.each([
    ['U+2028', 0x2028],
    ['U+2029', 0x2029],
    ['U+0085', 0x85],
    ['vertical tab', 0x0b],
    ['form feed', 0x0c],
  ])('fencedQuote folds %s, which its own private version did not', (_label, code) => {
    const quoted = fencedQuote(`before${String.fromCodePoint(code)}after`);
    expect(quoted).not.toContain(String.fromCodePoint(code));
    expect(quoted).toContain('before after');
  });

  it('fencedQuote collapses a RUN of breaks to exactly one space', () => {
    expect(fencedQuote(`a${cp(0x0d)}${cp(0x0a)}b`)).toContain('a b');
    expect(fencedQuote(`a${cp(0x0d)}${cp(0x0a)}b`)).not.toContain('a  b');
  });

  it('fencedQuote leaves runs it did NOT create alone', () => {
    expect(fencedQuote('    const x = 1;  // note')).toContain('    const x = 1;  // note');
  });

  it.each([['check-pr-non-english-text.ts'], ['check-pr-title-prefix-scope.ts']])('%s interpolates an offender field ONLY inside a format function', (file) => {
    const src = readFileSync(join(import.meta.dirname, '../../../scripts', file), 'utf8');
    const lines = src.split('\n');

    const inFormatter: boolean[] = new Array(lines.length).fill(false);
    for (let i = 0; i < lines.length; i++) {
      if (!/^export function format[A-Za-z]*\(/.test(lines[i] ?? '')) continue;
      let depth = 0;
      let started = false;
      for (let j = i; j < lines.length; j++) {
        const l = lines[j] ?? '';
        inFormatter[j] = true;
        for (const ch of l) {
          if (ch === '{') {
            depth++;
            started = true;
          } else if (ch === '}') depth--;
        }
        if (started && depth <= 0) break;
      }
    }

    const FIELD = /\$\{(?:foldAnnotationText\(|foldAnnotationRuns\()?o\.(text|file|hit|hits)\b/;
    const stray: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i] ?? '';
      if (/^\s*(\*|\/\/)/.test(l)) continue;
      if (FIELD.test(l) && !inFormatter[i]) stray.push(`${file}:${i + 1}: ${l.trim()}`);
    }
    expect(stray, 'an offender field is interpolated outside a format function').toEqual([]);

    expect(inFormatter.filter(Boolean).length, `${file} has no format function body`).toBeGreaterThan(3);
  });

  it('the fold reaches the family half that emits no `::` at all', () => {
    const dir = join(import.meta.dirname, '../../../scripts');
    expect(
      readFileSync(join(dir, 'check-gh-body-english.ts'), 'utf8'),
      'fencedQuote must delegate to the shared fold, not re-implement it',
    ).toContain("from './annotation-text.ts'");
  });
});
