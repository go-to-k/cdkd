import { describe, expect, it } from 'vite-plus/test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const RULES_DIR = join(REPO_ROOT, '.claude/rules');

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  'cdk.out',
  'coverage',
  '.claude',
  '_site',
]);

/**
 * Keyed by basename; the value says why. List only historical mentions; if the text means the
 * present, fix the text.
 */
const DELETED_MODULE_CITATIONS: Record<string, string> = {};

/**
 * Only for uncheckable citations (out-of-repo or illustrative). Pinned by identity, not count, so
 * entries can't be swapped.
 */
const EXEMPT_CITATIONS: Record<string, string> = {
  'docs-page-template.md :: ../src/x.ts':
    'deliberate placeholder illustrating a relative link that must NOT escape docs/.',
};

function walkFileNames(dir: string, out: Set<string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFileNames(join(dir, entry.name), out);
    } else {
      out.add(entry.name);
    }
  }
}

type CitationKind = 'bare' | 'path' | 'link';

function insideRepo(absolutePath: string): boolean {
  const rel = relative(REPO_ROOT, absolutePath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

interface Citation {
  ruleFile: string;
  cited: string;
  kind: CitationKind;
}

function collectCitations(): Citation[] {
  const citations: Citation[] = [];
  for (const name of readdirSync(RULES_DIR).sort()) {
    if (!name.endsWith('.md')) continue;
    const text = readFileSync(join(RULES_DIR, name), 'utf8');
    for (const match of text.matchAll(/`([A-Za-z0-9._/-]+\.ts)`/g)) {
      const cited = match[1] as string;
      // Skip only slash-less dot-led names (`.d.ts`, `.generated.ts` suffixes); `./x.ts` and
      // `../x.ts` are real citations.
      if (cited.startsWith('.') && !cited.includes('/')) continue;
      citations.push({ ruleFile: name, cited, kind: cited.includes('/') ? 'path' : 'bare' });
    }
    for (const match of text.matchAll(/\]\(([A-Za-z0-9._/-]+\.ts)\)/g)) {
      citations.push({ ruleFile: name, cited: match[1] as string, kind: 'link' });
    }
  }
  return citations;
}

function candidateTargetsOf(citation: Citation): string[] {
  if (citation.kind === 'bare') return [];
  // Links resolve only from the rules directory; any other base would accept a link that is broken
  // when clicked.
  if (citation.kind === 'link') return [resolve(RULES_DIR, citation.cited)];
  return [
    resolve(REPO_ROOT, citation.cited),
    resolve(REPO_ROOT, 'src', citation.cited),
    resolve(RULES_DIR, citation.cited),
  ];
}

function exemptKey(citation: Citation): string {
  return `${citation.ruleFile} :: ${citation.cited}`;
}

function resolvesInTree(citation: Citation, repoFileNames: Set<string>): boolean {
  switch (citation.kind) {
    case 'bare':
      return repoFileNames.has(citation.cited);
    case 'path':
    case 'link':
      // `insideRepo` filter keeps the verdict independent of what sits beside the checkout.
      return candidateTargetsOf(citation).filter(insideRepo).some(existsSync);
  }
}

function basenameOf(cited: string): string {
  return cited.slice(cited.lastIndexOf('/') + 1);
}

describe('.claude/rules module citations resolve against the tree', () => {
  const repoFileNames = new Set<string>();
  walkFileNames(REPO_ROOT, repoFileNames);
  const citations = collectCitations();

  it('sees the corpus it claims to check (not a vacuous pass)', () => {
    expect(citations.length).toBeGreaterThan(0);
    expect(repoFileNames.has('local-start-alb.ts')).toBe(true);
  });

  it('keeps every exemption honest in both directions', () => {
    const cited = new Map(citations.map((c) => [exemptKey(c), c]));
    const pinned = Object.keys(EXEMPT_CITATIONS).sort();

    expect(
      pinned.filter((key) => !cited.has(key)),
      'These EXEMPT_CITATIONS entries are cited by no rule file any more. Drop them.'
    ).toEqual([]);

    expect(
      pinned.filter((key) => {
        const citation = cited.get(key);
        if (citation === undefined) return false;
        const targets = candidateTargetsOf(citation);
        if (targets.length > 0 && targets.filter(insideRepo).length === 0) return false;
        return resolvesInTree(citation, repoFileNames);
      }),
      'These EXEMPT_CITATIONS entries now RESOLVE, so the exemption does nothing except hide ' +
        'future breakage at that path. Drop them — the citations are checked on their own.'
    ).toEqual([]);
  });

  it('cites no module that is missing from the tree', () => {
    const dead = citations
      .filter(
        (c) =>
          EXEMPT_CITATIONS[exemptKey(c)] === undefined &&
          !resolvesInTree(c, repoFileNames) &&
          DELETED_MODULE_CITATIONS[basenameOf(c.cited)] === undefined
      )
      .map((c) => `${c.ruleFile} cites ${c.cited} (${c.kind})`);
    expect(
      [...new Set(dead)].sort(),
      'A .claude/rules file names a .ts file that does not exist. Rules text is loaded into ' +
        'every session working in that area, so a stale name propagates. Fix the sentence to ' +
        'describe what actually ships; if the citation is deliberately HISTORICAL (recording ' +
        'a removal), add the basename to DELETED_MODULE_CITATIONS with the reason.'
    ).toEqual([]);
  });

  it('keeps DELETED_MODULE_CITATIONS honest in the other direction', () => {
    const resurrected = Object.keys(DELETED_MODULE_CITATIONS)
      .filter((module) => repoFileNames.has(module))
      .sort();
    expect(
      resurrected,
      'These modules exist in the tree again, so their DELETED_MODULE_CITATIONS entries are ' +
        'stale. Drop the entries — the citations resolve on their own now.'
    ).toEqual([]);

    const cited = new Set(citations.map((c) => basenameOf(c.cited)));
    const unused = Object.keys(DELETED_MODULE_CITATIONS)
      .filter((module) => !cited.has(module))
      .sort();
    expect(
      unused,
      'These DELETED_MODULE_CITATIONS entries are cited by no rule file any more. Drop them.'
    ).toEqual([]);
  });
});
