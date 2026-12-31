import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { DRIVERS, SIGNALS, SITES, type VerdictSite } from './_nested-row-decision-sites.js';

const ROOT = join(import.meta.dirname, '../../..');
const sources = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') && !entry.name.includes('.generated.') ? [path] : [];
  });
const SOURCE = new Map(sources('src').map((file) => [file, readFileSync(join(ROOT, file), 'utf8')]));

const NESTED_TYPE = /NESTED_STACK(?:_(?:RESOURCE_|ROW_)?TYPE)?\b|'AWS::CloudFormation::Stack'/;
const RUN_FLAGS = ['nestedChildHeal', 'nestedStackTagsChanged'];
const calls = (names: string[]) => (text: string) =>
  text
    .split('\n')
    .some((line) => !/\bfunction\s/.test(line) && new RegExp(`\\b(?:${names.join('|')})\\(`).test(line));

/** Each way a site shows in the source, with the fewest files it finds today. */
const RULES: Record<string, { finds: (text: string) => boolean; floor: number }> = {
  'diffs a template against its record': {
    finds: (text) => /\.calculateDiff\(\s*[\w\n]/.test(text),
    floor: 3,
  },
  'gathers or applies a nested-row signal': {
    finds: calls([
      'markUnfinishedChildRuns',
      'markSsmKeyChildRuns',
      'ssmKeyChildRunsFor',
      'markOutsideReadChildRuns',
      'settleStackTagChildRuns',
      'markStackTagChildRuns',
      'nestedRowsWithMovedOutsideReads',
      'unfinishedNestedChildren',
      'unfinishedNestedChildrenInBackend',
      'nestedRowsPassingSsmKey',
      'isMarkedChildRow',
      'childMovedUnderSameRow',
      'checkNestedSsmNames',
      'nestedRowsHoldingSentText',
      'nestedRowsHoldingUnsentProperties',
    ]),
    floor: 10,
  },
  'returns a rollback skip verdict for a nested row': {
    finds: (text) => NESTED_TYPE.test(text) && /'skip-(?:already-done|failed-noop)'/.test(text),
    floor: 3,
  },
  "writes or keeps the mark of a child's changed record": {
    finds: calls([
      'markNestedRowsForNextDeploy',
      'withChildRecordChanged',
      'recordHoldsUnsentWork',
      'keepingCommandMark',
    ]),
    floor: 9,
  },
  'reads a NO_CHANGE or UPDATE verdict beside the nested-stack type': {
    finds: (text) =>
      NESTED_TYPE.test(text) &&
      /'NO_CHANGE'|changeType\s*[!=]==\s*'UPDATE'|filterByType\([^)]*'UPDATE'/.test(text),
    floor: 29,
  },
  "reads a row's run flags": {
    finds: (text) => RUN_FLAGS.some((flag) => text.includes(flag)),
    floor: 11,
  },
};

const listed = new Set(SITES.flatMap((site) => site.files));
const textOf = (site: { files: string[] }): string =>
  site.files.map((file) => SOURCE.get(file) ?? '').join('\n');

describe.each(Object.keys(RULES))('a source file that %s', (rule) => {
  const { finds, floor } = RULES[rule]!;
  const found = [...SOURCE].filter(([, text]) => finds(text)).map(([file]) => file);

  it('is a classified site', () => {
    expect(found.filter((file) => !listed.has(file))).toEqual([]);
  });

  it(`is found at least ${floor} times`, () => {
    expect(found.length).toBeGreaterThanOrEqual(floor);
  });
});

describe.each(SITES.map((site) => [`${site.role} ${site.files.join(' + ')}`, site] as const))(
  '%s',
  (_name, site) => {
    it('exists and still holds what it is listed for', () => {
      for (const file of site.files) expect(SOURCE.has(file), file).toBe(true);
      const tokens =
        site.role === 'verdict'
          ? Object.values(site.uses)
          : site.role === 'flag-gate'
            ? [site.anchor, ...RUN_FLAGS]
            : [site.anchor];
      for (const token of tokens.filter((t) => !t.startsWith('n/a: '))) {
        expect(textOf(site), token).toContain(token);
      }
    });
  }
);

it('every verdict site is driven, and every driver drives one', () => {
  const verdicts = SITES.filter((site): site is VerdictSite => site.role === 'verdict');
  for (const site of verdicts) expect(site.drivers.length).toBeGreaterThan(0);
  expect(new Set(verdicts.flatMap((site) => site.drivers))).toEqual(new Set(DRIVERS));
  for (const site of verdicts) expect(Object.keys(site.uses).sort()).toEqual([...SIGNALS].sort());
});

it('names each file once', () => {
  const files = SITES.flatMap((site) => site.files);
  expect(files.filter((file, i) => files.indexOf(file) !== i)).toEqual([]);
});
