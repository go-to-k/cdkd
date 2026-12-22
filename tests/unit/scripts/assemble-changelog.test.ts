import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { marked } from 'marked';
import { describe, expect, it } from 'vite-plus/test';
import type { Entry } from '../../../scripts/assemble-changelog.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import {
  ARCHIVE_FILE,
  ENTRIES_DIR,
  FRAGMENT_DIR,
  HEADER_FILE,
  HEADING,
  assembleChangelog,
  byNewest,
  headingFor,
  readEntries,
} from '../../../scripts/assemble-changelog.js';

interface Tree {
  readonly root: string;
  readonly cleanup: () => void;
}

function makeTree(archive: string, entries: Record<string, string>, header = '# header\n'): Tree {
  const root = mkdtempSync(join(tmpdir(), 'cdkd-changelog-'));
  mkdirSync(join(root, FRAGMENT_DIR, ENTRIES_DIR), { recursive: true });
  writeFileSync(join(root, FRAGMENT_DIR, HEADER_FILE), header);
  writeFileSync(join(root, FRAGMENT_DIR, ARCHIVE_FILE), archive);
  for (const [name, body] of Object.entries(entries)) {
    writeFileSync(join(root, FRAGMENT_DIR, ENTRIES_DIR, name), body);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const ARCHIVE = [headingFor('2026-09-08'), '- archived entry A', '', headingFor('2026-09-07'), '- archived entry B'].join('\n');

function withTree<T>(archive: string, entries: Record<string, string>, fn: (root: string) => T): T {
  const t = makeTree(archive, entries);
  try {
    return fn(t.root);
  } finally {
    t.cleanup();
  }
}

function headings(doc: string): string[] {
  return doc.split('\n').filter((l) => /^\*\*Recently Implemented\*\* \(/.test(l));
}

/**
 * Match a whole dated-heading line, not the marker text: the real header quotes the heading shape
 * in prose.
 */
function assertEveryHeadingOpensItsBlock(d: string): void {
  const lines = d.split('\n');
  const at = lines.findIndex((l) => /^\*\*Recently Implemented\*\* \(\d{4}-\d{2}-\d{2}/.test(l));
  const html = marked.parse(lines.slice(at).join('\n')) as string;
  const opens = (html.match(/<(?:p|li)>\s*<strong>Recently Implemented<\/strong>/g) ?? []).length;
  const total = (html.match(/<strong>Recently Implemented<\/strong>/g) ?? []).length;
  expect(total, 'no section heading survived the render at all').toBeGreaterThan(1);
  expect(
    total - opens,
    'a section heading was absorbed into the block above it -- the section it heads disappears from the rendered page'
  ).toBe(0);
}


/**
 * Subsequence, not substring: splices insert inside the archive. `budget` bounds the inserted
 * lines, which order alone does not.
 */
function assertArchiveConserved(doc: string, archive: string, budget?: number): void {
  const want = archive.split('\n');
  const have = doc.split('\n');
  let i = 0;
  for (const line of have) if (i < want.length && line === want[i]) i++;
  expect(
    i,
    `the archive is no longer reproduced in full -- the assembler is reformatting settled history. ` +
      `First archived line not found in order (${i + 1} of ${want.length}): ${JSON.stringify(want[i] ?? '')}`
  ).toBe(want.length);
  if (budget !== undefined) {
    expect(
      have.length - want.length,
      `the assembler inserted more than the ${budget} line(s) this assembly can account for -- ` +
        `presence and order alone do not bound how much text lands between archived lines`
    ).toBeLessThanOrEqual(budget);
  }
}


describe('assemble-changelog', () => {
  it('emits ONE heading per date, not one per entry', () => {
    const doc = withTree(
      ARCHIVE,
      {
        '2026-09-09-1000-first.md': '- first entry',
        '2026-09-09-1001-second.md': '- second entry',
      },
      (root) => assembleChangelog(root)
    );
    expect(headings(doc).filter((h) => h.includes('2026-09-09'))).toEqual([headingFor('2026-09-09')]);
    expect(new Set(headings(doc)).size, 'a date heading is duplicated in the assembled output').toBe(
      headings(doc).length
    );
  });

  it('splices an entry dated as the archive top UNDER the existing heading', () => {
    const doc = withTree(ARCHIVE, { '2026-09-08-1000-same-day.md': '- same-day entry' }, (root) =>
      assembleChangelog(root)
    );
    expect(headings(doc)).toEqual([headingFor('2026-09-08'), headingFor('2026-09-07')]);
    const lines = doc.split('\n');
    const at = lines.indexOf(headingFor('2026-09-08'));
    expect(lines[at + 1], 'the same-day entry did not land directly under the archive heading').toBe(
      '- same-day entry'
    );
    expect(lines).toContain('- archived entry A');
  });

  it('merges a date the archive heads BELOW its top into that section', () => {
    const doc = withTree(ARCHIVE, { '2026-09-07-1000-older.md': '- older entry' }, (root) =>
      assembleChangelog(root)
    );
    expect(headings(doc)).toEqual([headingFor('2026-09-08'), headingFor('2026-09-07')]);
    const lines = doc.split('\n');
    expect(lines[lines.indexOf(headingFor('2026-09-07')) + 1]).toBe('- older entry');
    expect(lines).toContain('- archived entry B');
  });

  it('inserts a date the archive does NOT head in descending position', () => {
    const doc = withTree(ARCHIVE, { '2026-09-07-1000-x.md': '- x', '2026-09-06-1000-oldest.md': '- oldest' }, (root) =>
      assembleChangelog(root)
    );
    expect(headings(doc)).toEqual([
      headingFor('2026-09-08'),
      headingFor('2026-09-07'),
      headingFor('2026-09-06'),
    ]);
  });

  it('conserves every fragment: each is read, and each appears exactly once', () => {
    const entries = {
      '2026-09-09-1000-a.md': '- alpha entry',
      '2026-09-09-1001-b.md': '- beta entry',
      '2026-09-08-1002-c.md': '- gamma entry',
    };
    withTree(ARCHIVE, entries, (root) => {
      expect(readEntries(root).length, 'a fragment on disk was not read').toBe(Object.keys(entries).length);
      const doc = assembleChangelog(root);
      for (const text of Object.values(entries)) {
        expect(doc.split(text).length - 1, `${text} does not appear exactly once in the assembled output`).toBe(1);
      }
      expect(doc).toContain('- archived entry A');
      expect(doc).toContain('- archived entry B');
    });
  });

  it('orders dates newest-first and breaks ties deterministically', () => {
    const doc = withTree(
      ARCHIVE,
      {
        '2026-09-10-2000-newer.md': '- newer day',
        '2026-09-09-1000-lower-issue.md': '- lower issue',
        '2026-09-09-1001-higher-issue.md': '- higher issue',
      },
      (root) => assembleChangelog(root)
    );
    expect(headings(doc)).toEqual([
      headingFor('2026-09-10'),
      headingFor('2026-09-09'),
      headingFor('2026-09-08'),
      headingFor('2026-09-07'),
    ]);
    const lines = doc.split('\n');
    expect(
      lines.indexOf('- higher issue') < lines.indexOf('- lower issue'),
      'same-date entries are not ordered by issue number descending, so the output depends on directory-read order'
    ).toBe(true);
  });

  it('refuses a fragment whose name cannot guarantee collision-freedom', () => {
    for (const bad of ['entry.md', '2026-09-09-first.md', '9-9-1000-x.md', '2026-09-09-1000-Caps.md']) {
      expect(
        () => withTree(ARCHIVE, { [bad]: '- x' }, (root) => readEntries(root)),
        `${bad} was accepted, so two lanes could choose the same fragment path`
      ).toThrow(/<YYYY-MM-DD>-<issue>-<slug>\.md/);
    }
    expect(() => withTree(ARCHIVE, { '2026-09-09-1000-ok-slug.md': '- x' }, (root) => readEntries(root))).not.toThrow();
  });

  it('orders two entries on the SAME issue by a TOTAL comparator', () => {
    // Test the comparator on two permutations: readdir order can already match the tie-break, so
    // an assembled document may not catch its removal.
    const es: Entry[] = [
      { file: '2026-09-09-2779-option-a.md', date: '2026-09-09', issue: 2779, text: '- A' },
      { file: '2026-09-09-2779-option-b.md', date: '2026-09-09', issue: 2779, text: '- B' },
    ];
    const forward = [...es].sort(byNewest).map((e) => e.file);
    const reversed = [...es].reverse().sort(byNewest).map((e) => e.file);
    expect(
      reversed,
      'the entry order is not TOTAL: two permutations of the same set sort differently, so the assembled ' +
        'document depends on directory-read order and differs between filesystems'
    ).toEqual(forward);
  });

  it('refuses an impossible date in a fragment name', () => {
    expect(() => withTree(ARCHIVE, { '2026-99-99-1000-x.md': '- x' }, (root) => readEntries(root))).toThrow(
      /<YYYY-MM-DD>/
    );
  });

  it('refuses a heading a lane MEANT to write, however it is spelled', () => {
    for (const spelling of [
      `  ${headingFor('2026-09-09')}`,
      `> ${headingFor('2026-09-09')}`,
      `- ${headingFor('2026-09-09')}`,
    ]) {
      expect(
        () => withTree(ARCHIVE, { '2026-09-09-1000-x.md': `- entry\n\n${spelling}\n` }, (root) => readEntries(root)),
        `a heading spelled "${spelling.slice(0, 6)}..." was accepted into a fragment`
        // Match this message exactly: the `- ` spelling also trips the bullet-count refusal, which
        // would hide a missed heading.
      ).toThrow(/must NOT carry a dated heading/);
    }
  });

  it('refuses a fragment holding more than one entry', () => {
    expect(() => withTree(ARCHIVE, { '2026-09-09-1000-x.md': '- one\n- two\n' }, (root) => readEntries(root))).toThrow(
      /is ONE entry/
    );
    expect(() =>
      withTree(ARCHIVE, { '2026-09-09-1000-y.md': '- one\n  continued here\n\n  and here\n' }, (root) =>
        readEntries(root)
      )
    ).not.toThrow();
  });

  it('refuses a fragment that carries its own dated heading', () => {
    expect(() =>
      withTree(ARCHIVE, { '2026-09-09-1000-x.md': `- entry\n\n${headingFor('2026-09-09')}\n` }, (root) =>
        readEntries(root)
      )
    ).toThrow(/must NOT carry a dated heading/);
  });

  it('refuses a fragment that is not a single entry', () => {
    expect(() => withTree(ARCHIVE, { '2026-09-09-1000-x.md': 'prose, not a bullet\n' }, (root) => readEntries(root))
    ).toThrow(/must start with "- "/);
  });

  it('renders every section as a section, not swallowed into the bullet above', () => {
    const doc = withTree(ARCHIVE, { '2026-09-09-1000-x.md': '- probe entry' }, (root) =>
      assembleChangelog(root)
    );
    assertEveryHeadingOpensItsBlock(doc);
    // A fragment older than every archived day lands after the last section, where the seam blank
    // is otherwise absent.
    assertEveryHeadingOpensItsBlock(
      withTree(ARCHIVE, { '2026-01-01-1000-oldest.md': '- oldest entry' }, (root) => assembleChangelog(root))
    );
  });

  it('keeps the header first and the archive last', () => {
    const doc = withTree(ARCHIVE, { '2026-09-09-1000-x.md': '- fresh' }, (root) => assembleChangelog(root));
    expect(doc.startsWith('# header')).toBe(true);
    const lines = doc.split('\n');
    expect(lines.indexOf('- fresh')).toBeLessThan(lines.indexOf('- archived entry B'));
  });


  /** The fixture dates are a week apart so that a date strictly inside the archive's span exists. */
  describe('the archive survives a fragment at any date position', () => {
    const WIDE = [
      headingFor('2026-09-08'),
      '- archived entry A',
      '',
      headingFor('2026-09-01'),
      '- archived entry B',
    ].join('\n');

    /**
     * Lines one probe may add to a two-section archive: header + blank, bullet, new heading, two
     * seams, trailing newline.
     */
    const TWO_SECTION_BUDGET = 7;

    for (const [date, where] of [
      ['2026-09-09', 'newer than the newest archived section'],
      ['2026-09-08', 'the newest archived section itself'],
      ['2026-09-05', 'strictly inside the archived span'],
      ['2026-09-01', 'the oldest archived section itself'],
      ['2026-08-01', 'older than the oldest archived section'],
    ] as const) {
      it(`conserves it for a fragment dated ${date} (${where})`, () => {
        const doc = withTree(WIDE, { [`${date}-2813-probe.md`]: '- probe entry' }, (root) =>
          assembleChangelog(root)
        );
        assertArchiveConserved(doc, WIDE, TWO_SECTION_BUDGET);
        expect(doc.split('- probe entry').length - 1, 'the fragment did not land exactly once').toBe(1);
        const lines = doc.split('\n');
        expect(
          lines[lines.indexOf(headingFor(date)) + 1],
          'the fragment did not land directly under its own dated heading'
        ).toBe('- probe entry');
        const h = headings(doc);
        expect(new Set(h).size, 'a date heading is duplicated').toBe(h.length);
        const dates = h.map((x) => /\((\d{4}-\d{2}-\d{2})/.exec(x)![1]!);
        expect([...dates].sort((a, b) => b.localeCompare(a)), 'the document stopped running newest-first').toEqual(
          dates
        );
        assertEveryHeadingOpensItsBlock(doc);
      });
    }

    it('merges into a VARIANT heading and keeps it verbatim', () => {
      const VARIANT = '**Recently Implemented** (2026-07-02, second batch):';
      const archive = [VARIANT, '- archived entry V', '', headingFor('2026-07-01'), '- archived entry W'].join('\n');
      const doc = withTree(archive, { '2026-07-02-2813-probe.md': '- probe entry' }, (root) =>
        assembleChangelog(root)
      );
      assertArchiveConserved(doc, archive, TWO_SECTION_BUDGET);
      const lines = doc.split('\n');
      expect(
        lines[lines.indexOf(VARIANT) + 1],
        'the fragment did not merge under the variant heading it shares a date with'
      ).toBe('- probe entry');
      expect(
        headings(doc).filter((x) => x.includes('2026-07-02')),
        'the variant heading was duplicated by a generated one'
      ).toEqual([VARIANT]);
    });

    it('places TWO fragments in one run, one merging and one opening a section', () => {
      const doc = withTree(
        WIDE,
        { '2026-09-08-2813-merge.md': '- merged entry', '2026-09-05-2813-fresh.md': '- fresh entry' },
        (root) => assembleChangelog(root)
      );
      // +1 because two probes add two bullets.
      assertArchiveConserved(doc, WIDE, TWO_SECTION_BUDGET + 1);
      const lines = doc.split('\n');
      expect(lines[lines.indexOf(headingFor('2026-09-08')) + 1], 'the same-date fragment did not merge').toBe(
        '- merged entry'
      );
      expect(lines[lines.indexOf(headingFor('2026-09-05')) + 1], 'the in-span fragment did not open a section').toBe(
        '- fresh entry'
      );
      const dates = headings(doc).map((x) => /\((\d{4}-\d{2}-\d{2})/.exec(x)![1]!);
      expect(dates, 'the two fragments did not leave the document newest-first').toEqual([
        '2026-09-08',
        '2026-09-05',
        '2026-09-01',
      ]);
      assertEveryHeadingOpensItsBlock(doc);
    });
  });

  describe('the conservation check rejects a genuine reformat', () => {
    const A = ['x', '- one', '- two', '', 'y'].join('\n');
    const spliced = ['x', '- one', '- NEW', '- two', '', 'y'].join('\n');

    it('accepts a splice, which is the whole reason it is not a substring check', () => {
      expect(() => assertArchiveConserved(spliced, A)).not.toThrow();
    });

    it('rejects a dropped archived line', () => {
      expect(() => assertArchiveConserved(['x', '- one', '', 'y'].join('\n'), A)).toThrow(
        /no longer reproduced in full/
      );
    });

    it('rejects reordered archived lines', () => {
      expect(() => assertArchiveConserved(['x', '- two', '- one', '', 'y'].join('\n'), A)).toThrow(
        /no longer reproduced in full/
      );
    });

    it('rejects a re-wrapped archived line', () => {
      expect(() => assertArchiveConserved(['x', '- one', '-  two', '', 'y'].join('\n'), A)).toThrow(
        /no longer reproduced in full/
      );
    });

    it('rejects a DELETED blank line, which an insertion-tolerant check could have missed', () => {
      expect(() => assertArchiveConserved(['x', '- one', '- two', 'y'].join('\n'), A)).toThrow(
        /no longer reproduced in full/
      );
    });

    it('accepts a splice INSIDE its budget', () => {
      expect(() => assertArchiveConserved(spliced, A, 1)).not.toThrow();
    });

    it('rejects padding that conserves every archived line but reformats around them', () => {
      const padded = ['x', '', '- one', '', '- two', '', '', 'y'].join('\n');
      expect(() => assertArchiveConserved(padded, A)).not.toThrow();
      expect(() => assertArchiveConserved(padded, A, 1)).toThrow(/inserted more than the 1 line/);
    });
  });

  it('assembles the REPO tree, and that tree is the shape the fences read', () => {
    const root = join(import.meta.dirname, '..', '..', '..');
    const doc = assembleChangelog(root);
    const archive = readFileSync(join(root, FRAGMENT_DIR, ARCHIVE_FILE), 'utf-8').replace(/\s+$/, '');
    // Budget a seam only where a body ends non-blank; one per heading would leave slack that grows
    // with the archive.
    const headerLines = readFileSync(join(root, FRAGMENT_DIR, HEADER_FILE), 'utf-8').replace(/\s+$/, '').split('\n')
      .length;
    const archiveLines = archive.split('\n');
    const archiveDates = new Set(
      archiveLines.map((l) => HEADING.exec(l)?.[1]).filter((d): d is string => d !== undefined)
    );
    const firstHeading = archiveLines.findIndex((l) => HEADING.test(l));
    const bodies: string[][] = [];
    for (const line of archiveLines.slice(firstHeading)) {
      if (HEADING.test(line)) bodies.push([]);
      else bodies[bodies.length - 1]!.push(line);
    }
    const sectionEndsNonBlank = bodies.filter((b) => b.length > 0 && b[b.length - 1]!.trim() !== '').length;
    const preamble = archiveLines.slice(0, firstHeading);
    const preambleSeam = preamble.length > 0 && preamble[preamble.length - 1]!.trim() !== '' ? 1 : 0;
    const fragments = readEntries(root);
    const fragmentLines = fragments.reduce((n, e) => n + e.text.split('\n').length, 0);
    const newHeadings = new Set(fragments.map((e) => e.date).filter((d) => !archiveDates.has(d))).size;
    const seams = sectionEndsNonBlank + 2 * newHeadings + preambleSeam;
    assertArchiveConserved(doc, archive, headerLines + 1 + fragmentLines + newHeadings + seams + 1);
    assertEveryHeadingOpensItsBlock(doc);
    const onDisk = readdirSync(join(root, FRAGMENT_DIR, ENTRIES_DIR)).filter((n) => n !== '.gitkeep');
    expect(readEntries(root).length, 'a fragment on disk was not read into the assembly').toBe(onDisk.length);
    for (const e of readEntries(root)) {
      expect(doc.split(e.text).length - 1, `${e.file} does not appear exactly once in the assembled output`).toBe(1);
    }
    expect(doc.length, 'the assembled changelog collapsed -- the archive or header is not being read').toBeGreaterThan(
      2_000_000
    );
    expect(doc).toContain('## WHEN an entry is required');
    expect(doc).toContain('## What a SECTION HEADING must be');
    const h = headings(doc);
    expect(h.length, 'the assembled document lost its dated headings').toBeGreaterThanOrEqual(49);
    expect(new Set(h).size, 'the assembled repo document carries a duplicate heading').toBe(h.length);
    const dates = h.map((x) => /\((\d{4}-\d{2}-\d{2})/.exec(x)![1]!);
    expect([...dates].sort((a, b) => b.localeCompare(a))).toEqual(dates);
  }, CONTENDED_CASE_TIMEOUT_MS);
});
