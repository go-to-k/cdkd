import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Entry as AssemblerEntry } from '../../../scripts/assemble-changelog.js';
import { CHANGELOG_ENTRY_LIMIT } from '../../../scripts/diagnose-schema-refresh.mjs';
import {
  ENTRIES_DIR,
  FRAGMENT_DIR,
  assembleChangelog,
  readEntries,
} from '../../../scripts/assemble-changelog.js';
import { describe, expect, it } from 'vite-plus/test';

/** Deliberately no per-entry escape hatch or allowlist for the cap: long rationale moves elsewhere. */
const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const assembled = () => assembleChangelog(REPO_ROOT);

const LIMIT = 2000;

/** CUTOFF only spares the uncapped `_archive.md` text; fragments are capped whatever their date. */
const CUTOFF = '2026-09-05';

/**
 * Files restating the limit in prose. List only independently authored copies, not generated ones
 * like `docs/changelog-cdkd.md`.
 */
const PROSE_COPIES = [
  join('changelog.d', '_header.md'),
  join('.claude', 'skills', 'check-docs', 'SKILL.md'),
] as const;

const BULLET = '- ';

/**
 * Keep both the end anchor and the bounded qualifier: skipped lines are never measured, so a
 * looser regex lets prose evade the cap.
 */
const HEADING = /^\*\*Recently Implemented\*\* \((\d{4}-\d{2}-\d{2})(?:, [^)]{1,30})?\):\s*$/;

const HEADING_PREFIX = /^\*\*Recently Implemented\*\*/;

const MAX_SKIPPED_LINE = 200;

/** Whole-line on purpose: a prefix match would let `--- <prose>` escape measurement. */
const RULE = /^-{3,}\s*$/;

function isSkipped(line: string): boolean {
  return HEADING.test(line) || RULE.test(line);
}

interface Entry {
  readonly line: number;
  readonly date: string | null;
  readonly text: string;
}

interface Parsed {
  readonly entries: Entry[];
  readonly consumed: ReadonlySet<number>;
}

function parseEntries(text: string): Parsed {
  const lines = text.split('\n');
  const entries: Entry[] = [];
  const consumed = new Set<number>();
  let current: { line: number; date: string | null; parts: string[] } | null = null;
  let date: string | null = null;
  const flush = () => {
    if (current) entries.push({ line: current.line, date: current.date, text: current.parts.join('\n') });
    current = null;
  };
  for (const [i, raw] of lines.entries()) {
    const heading = HEADING.exec(raw);
    if (heading) {
      flush();
      date = heading[1]!;
      continue;
    }
    if (raw.startsWith(BULLET)) {
      flush();
      current = { line: i + 1, date, parts: [raw] };
      consumed.add(i + 1);
      continue;
    }
    if (!current) continue;
    if (RULE.test(raw)) {
      flush();
      continue;
    }
    if (raw.trim() === '') continue;
    current.parts.push(raw);
    consumed.add(i + 1);
  }
  flush();
  return { entries, consumed };
}

function overLimit(parsed: Parsed): Entry[] {
  return parsed.entries.filter((e) => e.date !== null && e.date >= CUTOFF).filter((e) => e.text.length > LIMIT);
}

function fragmentsOverLimit(fragments: readonly AssemblerEntry[]): AssemblerEntry[] {
  return fragments.filter((f) => f.text.length > LIMIT);
}

const FRAGMENT_CAP_ADVICE =
  `A changelog.d/entries/ fragment exceeds ${LIMIT} characters. The cap does NOT depend on the date in ` +
  'the filename -- a fragment is new whatever date it carries, which is what stops an over-long entry ' +
  'shipping under a pre-cutoff name (go-to-k/cdkd#2859). Same remedy as the assembled-document cap: keep ' +
  'the user-visible behavior delta, the changed files, the issue / PR numbers and the residual\'s issue ' +
  'number, and move a design decision to docs/design/<issue>-<slug>.md or a mechanism to the doc comment ' +
  'on the module or test that implements it, linked from the entry.';

const CAP_ADVICE =
  `A docs/changelog-cdkd.md entry exceeds ${LIMIT} characters (line numbers are in that file). ` +
  'The entry keeps the user-visible behavior delta, the changed files, the issue / PR numbers, and the ' +
  "residual's issue number. Everything else moves: a design decision to docs/design/<issue>-<slug>.md, a " +
  'mechanism to the doc comment on the module or test that implements it, and the entry links to it. ' +
  'This is not a formatting nit -- prose in this file asserts implementation detail that no fence can ' +
  'verify, and it drifts (go-to-k/cdkd#2549). There is no per-entry opt-out on purpose.';

describe('changelog entry size', () => {
  const source = assembled();
  const lines = source.split('\n');
  const parsed = parseEntries(source);
  const entries = parsed.entries;

  it('attributes every entry to a dated heading', () => {
    expect(entries.length).toBeGreaterThanOrEqual(520);
    const undated = entries.filter((e) => e.date === null).map((e) => `L${e.line}`);
    expect(undated, 'an entry sits above the first dated heading and is exempt by accident').toEqual([]);

    const bulletLines = lines.filter((l) => l.startsWith(BULLET)).length;
    expect(entries.length, 'parseEntries lost or fused a bullet').toBe(bulletLines);

    const headingLines = lines.filter((l) => HEADING_PREFIX.test(l));
    const unparsed = headingLines.filter((l) => !HEADING.test(l));
    expect(
      unparsed,
      'a line opens like a section heading but HEADING does not match it -- a new date spelling, or prose ' +
        'hiding behind a heading prefix'
    ).toEqual([]);

    // Check only that the first date is newest: the real file is not monotonic, so a global
    // ordering assertion would fail.
    const dates = headingLines.map((l) => HEADING.exec(l)![1]!);
    const newest = [...dates].sort().at(-1)!;
    expect(dates[0], 'the first section is not the newest; an older heading was inserted above it').toBe(newest);
  });

  it('keeps the multi-line parse load-bearing', () => {
    const wrapped = entries.filter((e) => e.text.includes('\n'));
    expect(
      wrapped.length,
      'no entry spans multiple lines any more, so a one-line-per-entry parser would be indistinguishable here'
    ).toBeGreaterThanOrEqual(30);

    const swallowedRules = entries
      .filter((e) => e.text.split('\n').some((l) => RULE.test(l)))
      .map((e) => `L${e.line}`);
    expect(swallowedRules, 'an entry absorbed a horizontal rule; the --- flush arm is gone').toEqual([]);
  });

  it('measures every line of every entry', () => {
    const firstHeading = lines.findIndex((l) => HEADING_PREFIX.test(l));
    expect(firstHeading, 'no section heading at all -- the whole file parsed as preamble').toBeGreaterThan(-1);
    const orphans = lines
      .map((l, i) => ({ l, n: i + 1 }))
      // `n` is 1-based, so `> firstHeading` includes the first heading line. The `bulky` length
      // check below needs this same boundary to measure that heading.
      .filter(({ n }) => n > firstHeading)
      .filter(({ l }) => l.trim() !== '')
      .filter(({ l }) => !isSkipped(l))
      .filter(({ n }) => !parsed.consumed.has(n))
      .map(({ l, n }) => `L${n}: ${l.slice(0, 80)}`);
    const bulky = lines
      .map((l, i) => ({ l, n: i + 1 }))
      .filter(({ n }) => n > firstHeading)
      .filter(({ l }) => isSkipped(l))
      .filter(({ l }) => l.length > MAX_SKIPPED_LINE)
      .map(({ l, n }) => `L${n}: ${l.length} chars: ${l.slice(0, 80)}...`);
    expect(
      bulky,
      `A line this verdict SKIPS is longer than ${MAX_SKIPPED_LINE} characters. A heading or a rule is ` +
        'short by nature (the longest in this file is 52), so a long one is prose wearing a heading or ' +
        'rule as a costume -- the shape three review rounds each found one spelling of. Either the line ' +
        'is really an entry, in which case make it one, or a skip pattern has grown too permissive.'
    ).toEqual([]);

    expect(
      orphans,
      'These lines sit below a section heading but belong to no entry, so their length is counted ' +
        'against nothing. The usual cause is a `---` in the middle of an entry, which ENDS it -- move ' +
        'the text above the rule or drop the rule. A cap that stops counting partway through an entry ' +
        'is not a cap.'
    ).toEqual([]);
  });

  it('gives every section at least one entry', () => {
    const sections: { line: number; count: number }[] = [];
    for (const [i, l] of lines.entries()) {
      if (HEADING.test(l)) sections.push({ line: i + 1, count: 0 });
      else if (l.startsWith(BULLET) && sections.length > 0) sections[sections.length - 1]!.count++;
    }
    const empty = sections.filter((s) => s.count === 0).map((s) => `L${s.line}`);
    expect(empty, 'a section heading introduces no entry -- prose parked in heading qualifiers looks like this').toEqual(
      []
    );
    expect(sections.length, 'no sections parsed at all').toBeGreaterThanOrEqual(45);
  });

  it('pins the limit, and keeps the prose copies agreeing with it', () => {
    expect(LIMIT).toBe(2000);
    expect(MAX_SKIPPED_LINE).toBe(200);
    const missing = PROSE_COPIES.filter((path) => {
      const full = existsSync(join(REPO_ROOT, path)) ? readFileSync(join(REPO_ROOT, path), 'utf-8') : '';
      return !full.includes(`${LIMIT} characters`);
    });
    expect(
      missing,
      `these files no longer state "${LIMIT} characters" where the contract lives; the cap and its ` +
        'documentation disagree (a missing file reports here too, rather than throwing)'
    ).toEqual([]);
    expect(CHANGELOG_ENTRY_LIMIT, 'the refresh job renders against a different cap').toBe(LIMIT);
  });

  it('selects over-limit entries and only those', () => {
    const long = 'x'.repeat(LIMIT + 1);
    const wrappedLong = ['- **Wrapped**', ...Array.from({ length: 40 }, () => `  ${'y'.repeat(60)}`)].join('\n');
    const exactly = `- ${'e'.repeat(LIMIT - 2)}`;
    const doc = [
      '**Recently Implemented** (2026-09-06):',
      `- **After the cutoff** ${long}`,
      '',
      // Keep both the cutoff date and a later one, so neither `> CUTOFF` nor `=== CUTOFF` passes.
      '**Recently Implemented** (2026-09-05):',
      `- **On the cutoff** ${long}`,
      '- **Under the limit** short enough.',
      exactly,
      wrappedLong,
      '',
      '**Recently Implemented** (2026-09-04):',
      `- **Pre-cutoff, over the limit** ${long}`,
      '',
      // Heading followed by non-bullet prose: only this exercises the heading arm's `flush()`.
      '**Recently Implemented** (2026-09-06):',
      '- **Stops at the next heading** short.',
      '',
      '**Recently Implemented** (2026-09-04):',
      long,
      '- **Trailing bullet** ends it.',
      '',
      '**Recently Implemented** (2026-09-06):',
      `- **Just over** ${'j'.repeat(LIMIT + 1 - '- **Just over** '.length)}`,
      '',
    ].join('\n');
    const flagged = overLimit(parseEntries(doc)).map((e) => /\*\*(.+?)\*\*/.exec(e.text)?.[1] ?? e.text.slice(0, 20));

    expect(flagged).toEqual(['After the cutoff', 'On the cutoff', 'Wrapped', 'Just over']);
  });

  it('caps entries dated on or after the cutoff', () => {
    const offenders = overLimit(parsed).map(
      (e) => `L${e.line}: ${e.text.length} chars (limit ${LIMIT}): ${e.text.slice(2, 90)}...`
    );
    expect(offenders, CAP_ADVICE).toEqual([]);
  });

  it('caps every fragment, whatever date its filename carries', () => {
    const fragments = readEntries(REPO_ROOT);

    const onDisk = readdirSync(join(REPO_ROOT, FRAGMENT_DIR, ENTRIES_DIR)).filter((n) => n !== '.gitkeep');
    expect(onDisk.length, 'no fragment on disk at all -- this verdict has no subject').toBeGreaterThan(0);
    expect(fragments.length, 'readEntries lost a fragment the directory still holds').toBe(onDisk.length);

    const offenders = fragmentsOverLimit(fragments).map(
      (f) => `${f.file}: ${f.text.length} chars (limit ${LIMIT})`
    );
    expect(offenders, FRAGMENT_CAP_ADVICE).toEqual([]);
  });

  it('selects over-limit fragments and only those, ignoring the filename date', () => {
    const root = mkdtempSync(join(tmpdir(), 'cdkd-fragment-cap-'));
    try {
      mkdirSync(join(root, FRAGMENT_DIR, ENTRIES_DIR), { recursive: true });
      const write = (name: string, body: string) =>
        writeFileSync(join(root, FRAGMENT_DIR, ENTRIES_DIR, name), body);

      const long = 'x'.repeat(LIMIT + 1);
      write('2025-01-01-2859-ancient-and-over.md', `- **Ancient** ${long}`);
      write('2026-08-01-2859-in-span-and-over.md', `- **In span** ${long}`);
      write('2026-09-04-2859-just-under-cutoff-and-over.md', `- **Just under cutoff** ${long}`);
      write('2026-09-09-2859-after-cutoff-and-over.md', `- **After cutoff** ${long}`);
      write('2026-09-09-2859-exactly-at-limit.md', `- **Exact** ${'e'.repeat(LIMIT - '- **Exact** '.length)}`);
      write(
        '2026-09-09-2859-just-over.md',
        `- **Just over** ${'j'.repeat(LIMIT + 1 - '- **Just over** '.length)}`
      );
      write('2026-09-09-2859-short.md', '- **Short** short enough.');
      // Must exceed the limit only because of the blank lines, which `parseEntries` skips.
      const paddedProse = `- **Blank padded** ${'b'.repeat(LIMIT - 60)}`;
      const padded = [paddedProse, ...Array.from({ length: 40 }, () => ''), '  tail'].join('\n');
      const asAssembledEntry = parseEntries(padded).entries[0]!.text;
      expect(padded.length, 'the blank-padded case must exceed the limit').toBeGreaterThan(LIMIT);
      expect(
        asAssembledEntry.length,
        'and must fall UNDER it as an assembled entry, or it does not discriminate the two measures'
      ).toBeLessThanOrEqual(LIMIT);
      write('2026-09-09-2859-blank-padded.md', padded);

      const flagged = fragmentsOverLimit(readEntries(root))
        .map((f) => /\*\*(.+?)\*\*/.exec(f.text)?.[1] ?? f.file)
        .sort();

      expect(flagged).toEqual(
        ['Ancient', 'After cutoff', 'Blank padded', 'In span', 'Just over', 'Just under cutoff'].sort()
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('holds the entry this change added to its own rule', () => {
    const own = entries.filter(
      (e) => e.text.includes(`entries are capped at ${LIMIT} characters`) && e.text.includes('issues/2552')
    );
    expect(own.length, 'the entry this change added is gone or was reworded past recognition').toBeGreaterThanOrEqual(
      1
    );
    const over = own.filter((e) => e.text.length > LIMIT).map((e) => `L${e.line}: ${e.text.length} chars`);
    expect(over, 'the entry announcing the cap must itself meet it').toEqual([]);
  });
});
