import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { oxSlug, stripFences } from '../../ox-slug.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const DOCS = join(ROOT, 'docs');

const ISSUE_REF_RE = /issue #\d+|github\.com\/[^\s)]*\/issues\/\d+|\(#\d{3,5}\)|PR #\d+|\bgo-to-k\/[a-z-]+#\d+/g;

const walkMarkdown = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkMarkdown(full));
    } else if (entry.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
};

const handWrittenDocs = walkMarkdown(DOCS).filter(
  (f) => !relative(DOCS, f).startsWith('_generated')
);

const headingSlugsOf = (file: string): Set<string> => {
  const slugs = new Set<string>();
  for (const line of stripFences(readFileSync(file, 'utf8')).split('\n')) {
    const m = /^#{1,6}\s+(.+)$/.exec(line);
    if (m) slugs.add(oxSlug(m[1]));
  }
  return slugs;
};

describe('published docs cross-links', () => {
  // Expected slugs are ids read off the built site.
  it('slugifies the way the built site does', () => {
    expect(oxSlug('`cdkd rollback` (revert a failed deploy)')).toBe(
      'cdkd-rollback-revert-a-failed-deploy'
    );
    expect(oxSlug('Teardown (`cdkd bootstrap --destroy`, issue #1010)')).toBe(
      'teardown-cdkd-bootstrap-destroy-issue-1010'
    );
    expect(oxSlug('`--no-wait`')).toBe('no-wait');
    expect(oxSlug('Migration from pre-v0.94.0')).toBe('migration-from-pre-v0-94-0');
    expect(oxSlug('Wait semantics')).toBe('wait-semantics');
    expect(oxSlug('`AWS::ECS::Service` — steady state')).toBe('aws-ecs-service-steady-state');
    expect(oxSlug('`cdkd scrub` (state secret hygiene: clean + audit)')).toBe(
      'cdkd-scrub-state-secret-hygiene-clean-audit'
    );
    expect(oxSlug('Bounded growth (issue [#885](https://github.com/go-to-k/cdkd/issues/885))')).toBe(
      'bounded-growth-issue-885'
    );
  });

  it('every relative md#fragment link resolves to a real heading', () => {
    const failures: string[] = [];
    let checked = 0;
    for (const file of handWrittenDocs) {
      const body = stripFences(readFileSync(file, 'utf8'));
      for (const m of body.matchAll(/\]\(([^)#\s]+\.md)#([^)\s]+)\)/g)) {
        const [, target, fragment] = m;
        if (/^[a-z]+:/.test(target)) continue;
        checked += 1;
        const targetPath = resolve(dirname(file), target);
        if (!existsSync(targetPath)) {
          failures.push(`${relative(ROOT, file)} -> missing file ${target}`);
          continue;
        }
        if (!headingSlugsOf(targetPath).has(fragment)) {
          failures.push(`${relative(ROOT, file)} -> ${target}#${fragment} (no such heading)`);
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(20);
    expect(failures).toEqual([]);
  });

  it('every same-page #fragment link resolves to a heading in its own file', () => {
    const failures: string[] = [];
    let checked = 0;
    for (const file of handWrittenDocs) {
      const body = stripFences(readFileSync(file, 'utf8'));
      const slugs = headingSlugsOf(file);
      for (const m of body.matchAll(/\]\(#([^)\s]+)\)/g)) {
        checked += 1;
        if (!slugs.has(m[1])) {
          failures.push(`${relative(ROOT, file)} -> #${m[1]} (no such heading on the page)`);
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(15);
    expect(failures).toEqual([]);
  });

  it('every relative md link (no fragment) resolves to a real file', () => {
    const failures: string[] = [];
    let checked = 0;
    for (const file of handWrittenDocs) {
      const body = stripFences(readFileSync(file, 'utf8'));
      for (const m of body.matchAll(/\]\(([^)#\s]+\.md)\)/g)) {
        const [, target] = m;
        if (/^[a-z]+:/.test(target)) continue;
        checked += 1;
        if (!existsSync(resolve(dirname(file), target))) {
          failures.push(`${relative(ROOT, file)} -> missing file ${target}`);
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(50);
    expect(failures).toEqual([]);
  });

  it('no relative link escapes docs/, whatever it points at', () => {
    // Only docs/ is published, so a link to an existing `../src/x.ts` still 404s on the site.
    const failures: string[] = [];
    let checked = 0;
    for (const file of handWrittenDocs) {
      const body = stripFences(readFileSync(file, 'utf8'));
      for (const m of body.matchAll(/\]\((\.\.\/[^)\s]+)\)/g)) {
        const [, target] = m;
        checked += 1;
        const resolved = resolve(dirname(file), target.split('#')[0]!);
        if (relative(DOCS, resolved).startsWith('..')) {
          failures.push(
            `${relative(ROOT, file)} -> ${target} escapes docs/ and 404s on the site; use the GitHub blob URL`
          );
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(4);
    expect(failures).toEqual([]);
  });
});

const navGroups = (): Array<[string, string[]]> => {
  const config = readFileSync(join(ROOT, 'docs', '_site', 'vite.config.ts'), 'utf8');
  const groups: Array<[string, string[]]> = [];
  for (const g of config.matchAll(/title: '([^']+)',\s*\n\s*items: \[([\s\S]*?)\],\s*\n\s*\}/g)) {
    const paths = [...g[2].matchAll(/path: '\/([^']+)'/g)].map((m) => m[1]);
    if (paths.length > 0) groups.push([g[1], paths]);
  }
  return groups;
};

describe('site navigation config', () => {
  it('every sidebar navigation path points at an existing docs page', () => {
    const paths = navGroups().flatMap(([, p]) => p);
    expect(paths.length).toBeGreaterThanOrEqual(20);
    const missing = paths.filter((p) => !existsSync(join(DOCS, `${p}.md`)));
    expect(missing).toEqual([]);
  });

  it('every docs page is a sidebar entry or unlisted', () => {
    const navPaths = new Set(navGroups().flatMap(([, p]) => p));
    const exempt = new Set(['index']);
    const failures: string[] = [];
    let checked = 0;
    for (const file of walkMarkdown(DOCS)) {
      const slug = relative(DOCS, file).replace(/\.md$/, '');
      checked += 1;
      const head = readFileSync(file, 'utf8').slice(0, 400);
      const fm = /^---\n([\s\S]*?)\n---/.exec(head);
      const unlisted = fm !== null && /\bunlisted:\s*true\b/.test(fm[1]);
      if (navPaths.has(slug) && unlisted) {
        failures.push(`docs/${slug}.md is BOTH a sidebar entry and unlisted (contradictory)`);
        continue;
      }
      if (navPaths.has(slug) || exempt.has(slug) || unlisted) continue;
      failures.push(`docs/${slug}.md is neither in the sidebar nav nor unlisted`);
    }
    expect(checked).toBeGreaterThanOrEqual(40);
    expect(failures).toEqual([]);
  });

  it('user-facing pages carry no issue/PR references', () => {
    const groups = navGroups();
    expect(groups.map(([t]) => t)).toContain('Contributing');
    const userFacing = groups.filter(([t]) => t !== 'Contributing').flatMap(([, p]) => p);
    expect(userFacing.length).toBeGreaterThanOrEqual(15);
    const failures: string[] = [];
    for (const p of userFacing) {
      const body = stripFences(readFileSync(join(DOCS, `${p}.md`), 'utf8'))
        .replace(/`[^`\n]*`/g, '');
      for (const m of body.matchAll(ISSUE_REF_RE)) {
        failures.push(`docs/${p}.md: ${m[0]}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('shipped plugin skill pages carry no issue/PR references', () => {
    const pluginRoot = join(ROOT, 'plugins');
    const files = [...walkMarkdown(pluginRoot)];
    expect(files.length).toBeGreaterThanOrEqual(1);
    const failures: string[] = [];
    for (const file of files) {
      const body = stripFences(readFileSync(file, 'utf8')).replace(/`[^`\n]*`/g, '');
      for (const m of body.matchAll(ISSUE_REF_RE)) {
        failures.push(`${relative(ROOT, file)}: ${m[0]}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
