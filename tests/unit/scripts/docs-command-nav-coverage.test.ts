import { describe, it, expect } from 'vite-plus/test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildProgram } from '../../../src/cli/program.js';

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const DOCS_CONFIG = join(repoRoot, 'docs', '_site', 'vite.config.ts');

const HUB_PAGE = '/cli-reference';

/** One-way check on purpose: the hub index also lists pages that are not commands. */
function hubIndexedPages(): Set<string> {
  const file = docFileFor(HUB_PAGE);
  const text = readFileSync(file, 'utf8');
  const start = text.indexOf(HUB_INDEX_HEADING);
  expect(
    start,
    `${file}: could not find the "${HUB_INDEX_HEADING}" section. It was renamed or ` +
      `removed; update this extractor rather than letting it silently index nothing.`
  ).toBeGreaterThanOrEqual(0);
  const rest = text.slice(start + HUB_INDEX_HEADING.length);
  const end = rest.indexOf('\n## ');
  const section = end === -1 ? rest : rest.slice(0, end);
  return new Set([...section.matchAll(/\]\((cli-[a-z0-9-]+)\.md\)/g)].map((m) => `/${m[1]}`));
}

/**
 * The hub is deliberately absent: the topic check refuses it structurally, and a reworded hub
 * description must not fail here.
 */
const NON_DOCUMENTING_PAGES: readonly string[] = [
  '/getting-started',
  '/troubleshooting',
  '/state-management',
  '/concepts',
];

const COMMAND_REFERENCE_PAGES: Readonly<Record<string, string>> = {
  bootstrap: '/cli-bootstrap',
  diff: '/cli-diff',
  drift: '/cli-drift',
  events: '/cli-events',
  diagnose: '/cli-diagnose',
  validate: '/cli-validate',
  export: '/cli-export',
  'force-unlock': '/cli-force-unlock',
  gc: '/cli-gc',
  list: '/cli-list',
  'publish-assets': '/cli-publish-assets',
  refactor: '/cli-refactor',
  rollback: '/cli-rollback',
  scrub: '/cli-scrub',
  state: '/cli-state',
  synth: '/cli-synth',
};

const COMMAND_TOPIC_PAGES: Readonly<Record<string, { path: string; reason: string }>> = {
  deploy: {
    path: '/cli-deploy',
    reason:
      'Split across three pages by flag family (waits and concurrency, tuning, ' +
      'safety and compatibility); this is the first of them.',
  },
  destroy: {
    path: '/cli-destroy',
    reason:
      'Titled after its subject rather than the command, because the page is about ' +
      'the data guards and confirmation prompts rather than a flag list.',
  },
  import: {
    path: '/import',
    reason:
      'Documented as a task guide -- the import modes and the CloudFormation ' +
      'migration flow -- rather than as a flag reference.',
  },
  orphan: {
    path: '/orphan-vs-destroy',
    reason:
      'Only meaningful next to `cdkd destroy`, so the two are documented together ' +
      'on one comparison page.',
  },
  local: {
    path: '/local-emulation',
    reason:
      'An overview for the command family, with one page per subcommand beneath ' +
      'it in the Local Execution navigation group.',
  },
};

const UNDOCUMENTED: Readonly<Record<string, string>> = {
  // Empty is the goal state; keep the map for any command shipped without docs.
};

/** Backstops against a dead parser, kept well below the live counts; do not tighten them. */
const MIN_COMMANDS = 15;
const MIN_NAV_PATHS = 30;

/**
 * Literal on purpose: sets derived from buildProgram() cannot notice an added or removed command.
 * Aliases are omitted.
 */
const REGISTERED_COMMANDS: readonly string[] = [
  'bootstrap',
  'deploy',
  'destroy',
  'diff',
  'drift',
  'diagnose',
  'events',
  'export',
  'force-unlock',
  'gc',
  'import',
  'list',
  'local',
  'orphan',
  'publish-assets',
  'refactor',
  'rollback',
  'scrub',
  'state',
  'synth',
  'validate',
];

const MIN_REFERENCE_PAGES = 8;
const MIN_TOPIC_PAGES = 3;
const MIN_NON_DOCUMENTING_PAGES = 4;

const HUB_INDEX_HEADING = '## CLI reference pages';

const MIN_REASON_LENGTH = 20;

function topLevelCommandNames(): string[] {
  return buildProgram().commands.map((c) => c.name());
}

/**
 * Strip line comments before block ones (a `/*` inside one would swallow entries); `[^:]` spares
 * `://`.
 */
function navPaths(): Set<string> {
  expect(
    existsSync(DOCS_CONFIG),
    `${DOCS_CONFIG} does not exist. The site config was renamed or moved; point this ` +
      `extractor at it rather than letting readFileSync raise a bare ENOENT.`
  ).toBe(true);
  const source = readFileSync(DOCS_CONFIG, 'utf8');
  const block = /const navigation\b[^=]*=\s*\[([\s\S]*?)\n\];/.exec(source);
  expect(
    block,
    `${DOCS_CONFIG}: could not find the \`const navigation = [ ... ];\` array. The ` +
      `declaration was renamed or reformatted; update this extractor rather than ` +
      `letting it fall back to scanning the whole file.`
  ).not.toBeNull();
  const body = (block as RegExpExecArray)[1] as string;
  const uncommented = body
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  return new Set([...uncommented.matchAll(/path:\s*'([^']+)'/g)].map((m) => m[1] as string));
}

function docFileFor(navPath: string): string {
  return join(repoRoot, 'docs', `${navPath.slice(1)}.md`);
}

/** The word boundary matters: "How cdkd deploys CDK apps" must not count as naming `cdkd deploy`. */
function namesCommand(text: string, command: string): boolean {
  const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`cdkd ${escaped}\\b`).test(text);
}

function frontmatterOf(file: string): string | null {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(file, 'utf8'));
  return m ? (m[1] as string) : null;
}

function h1Of(file: string): string | null {
  const body = readFileSync(file, 'utf8').replace(/^```[\s\S]*?^```/gm, '');
  const m = /^# (.+)$/m.exec(body);
  return m ? (m[1] as string).trim() : null;
}

const commands = topLevelCommandNames();
const allMapped: Readonly<Record<string, string>> = {
  ...COMMAND_REFERENCE_PAGES,
  ...Object.fromEntries(Object.entries(COMMAND_TOPIC_PAGES).map(([k, v]) => [k, v.path])),
};

describe('docs command/nav coverage', () => {
  it('reads a plausible command tree', () => {
    expect(
      commands.length,
      `buildProgram() yielded ${commands.length} top-level commands, below the floor of ` +
        `${MIN_COMMANDS}. Every assertion below iterates this list, so an empty or ` +
        `truncated tree passes them all while checking nothing.`
    ).toBeGreaterThanOrEqual(MIN_COMMANDS);
  });

  it('reads a plausible navigation', () => {
    expect(
      navPaths().size,
      `${DOCS_CONFIG}: extracted fewer than ${MIN_NAV_PATHS} navigation paths. Either the ` +
        `navigation genuinely shrank (lower the floor deliberately) or this extractor ` +
        `stopped seeing its input -- an empty set makes every "is this path in the ` +
        `navigation" assertion below fail for the wrong reason.`
    ).toBeGreaterThanOrEqual(MIN_NAV_PATHS);
  });

  it('keeps a plausible amount of each structure', () => {
    expect(
      Object.keys(COMMAND_REFERENCE_PAGES).length,
      `COMMAND_REFERENCE_PAGES holds fewer than ${MIN_REFERENCE_PAGES} entries. Moving ` +
        `commands out of a checked structure and into UNDOCUMENTED is how this fence ` +
        `goes quiet without any test failing.`
    ).toBeGreaterThanOrEqual(MIN_REFERENCE_PAGES);
    expect(
      Object.keys(COMMAND_TOPIC_PAGES).length,
      `COMMAND_TOPIC_PAGES holds fewer than ${MIN_TOPIC_PAGES} entries. Same collapse as ` +
        `above, reached through the other checked structure.`
    ).toBeGreaterThanOrEqual(MIN_TOPIC_PAGES);
    expect(
      NON_DOCUMENTING_PAGES.length,
      `NON_DOCUMENTING_PAGES holds fewer than ${MIN_NON_DOCUMENTING_PAGES} entries. Its ` +
        `loop is what turns "the frontmatter rule discriminates" into an assertion; ` +
        `emptied, that claim is prose again.`
    ).toBeGreaterThanOrEqual(MIN_NON_DOCUMENTING_PAGES);
  });

  it('rejects an inflected verb as a frontmatter mention', () => {
    expect(namesCommand('How cdkd deploys CDK apps without CloudFormation', 'deploy')).toBe(false);
    expect(namesCommand('Deploy-time flags for cdkd deploy.', 'deploy')).toBe(true);
    expect(namesCommand('cdkd force-unlock clears a stale lock', 'force-unlock')).toBe(true);
  });

  it('indexes every mapped reference page from the hub', () => {
    const indexed = hubIndexedPages();
    expect(
      indexed.size,
      `${docFileFor(HUB_PAGE)}: the "${HUB_INDEX_HEADING}" section yielded fewer than ` +
        `${MIN_REFERENCE_PAGES} links. The extractor stopped seeing its input.`
    ).toBeGreaterThanOrEqual(MIN_REFERENCE_PAGES);
    const missing = Object.entries(allMapped)
      .filter(([, navPath]) => navPath.startsWith('/cli-') && !indexed.has(navPath))
      .map(([name, navPath]) => `${name} -> ${navPath}`)
      .sort();
    expect(
      missing,
      `These pages document a command but are not linked from the hub's index of ` +
        `per-command reference pages, so a reader who starts at the CLI Reference never ` +
        `finds them. Add the bullet to ${HUB_INDEX_HEADING} in docs/cli-reference.md.`
    ).toEqual([]);
  });

  it('accounts for every registered top-level command', () => {
    const unaccounted = commands.filter((name) => !(name in allMapped) && !(name in UNDOCUMENTED));
    expect(
      unaccounted,
      `These commands are registered in src/cli/program.ts but appear in none of ` +
        `COMMAND_REFERENCE_PAGES, COMMAND_TOPIC_PAGES or UNDOCUMENTED. Point each one at ` +
        `the page that documents it, or record it as undocumented with the reason -- a ` +
        `command with no documentation is a decision, and this is where it gets recorded.`
    ).toEqual([]);
  });

  it('claims each command exactly once', () => {
    const counts = new Map<string, number>();
    for (const name of [
      ...Object.keys(COMMAND_REFERENCE_PAGES),
      ...Object.keys(COMMAND_TOPIC_PAGES),
      ...Object.keys(UNDOCUMENTED),
    ]) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const duplicated = [...counts.entries()]
      .filter(([, n]) => n > 1)
      .map(([name]) => name)
      .sort();
    expect(
      duplicated,
      `A command belongs to exactly one of the three structures. Remove the stale entry ` +
        `-- a command listed twice is one whose weaker claim is never checked.`
    ).toEqual([]);
  });

  it('ships exactly the commands the pinned list names', () => {
    expect(
      [...commands].sort(),
      `The registered top-level command set changed. This is the one assertion in ` +
        `this file that is not derived from buildProgram(), so it is what makes ADDING ` +
        `or REMOVING a command a deliberate edit rather than something the derived ` +
        `checks absorb silently. If the change is intended, update REGISTERED_COMMANDS ` +
        `in the same commit -- and if a command was ADDED, give it an entry in one of ` +
        `the three structures too, which the assertions above will demand anyway.`
    ).toEqual([...REGISTERED_COMMANDS].sort());
  });

  it('keeps every structure free of commands that no longer exist', () => {
    const registered = new Set(commands);
    const stale = [
      ...Object.keys(COMMAND_REFERENCE_PAGES),
      ...Object.keys(COMMAND_TOPIC_PAGES),
      ...Object.keys(UNDOCUMENTED),
    ]
      .filter((name) => !registered.has(name))
      .sort();
    expect(
      stale,
      `These names are listed here but are no longer registered commands. A removed ` +
        `command must not leave an entry behind: the reverse direction is what stops this ` +
        `file drifting into a record of what cdkd used to ship.`
    ).toEqual([]);
  });

  it('points every mapped command at a page the navigation lists', () => {
    const nav = navPaths();
    const missing = Object.entries(allMapped)
      .filter(([, navPath]) => !nav.has(navPath))
      .map(([name, navPath]) => `${name} -> ${navPath}`)
      .sort();
    expect(
      missing,
      `These pages are claimed as a command's documentation but have no entry in the ` +
        `navigation array in docs/_site/vite.config.ts, so a reader browsing the site cannot ` +
        `reach them.`
    ).toEqual([]);
  });

  it('titles every reference page after the command it documents', () => {
    const problems: string[] = [];
    for (const [name, navPath] of Object.entries(COMMAND_REFERENCE_PAGES)) {
      const file = docFileFor(navPath);
      if (!existsSync(file)) {
        problems.push(`${name} -> ${navPath}: docs/${navPath.slice(1)}.md does not exist`);
        continue;
      }
      const h1 = h1Of(file);
      if (h1 !== `cdkd ${name}`) {
        problems.push(`${name} -> ${navPath}: H1 is ${JSON.stringify(h1)}, want "cdkd ${name}"`);
      }
    }
    expect(
      problems.sort(),
      `A COMMAND_REFERENCE_PAGES entry claims the page IS that command's reference, so its ` +
        `H1 must be the command. A page that merely mentions the command belongs in ` +
        `COMMAND_TOPIC_PAGES instead, where the weaker claim is recorded as such.`
    ).toEqual([]);
  });

  it('declares the command in the frontmatter of every topic page', () => {
    const problems: string[] = [];
    for (const [name, { path: navPath, reason }] of Object.entries(COMMAND_TOPIC_PAGES)) {
      if (navPath === HUB_PAGE) {
        problems.push(`${name} -> ${navPath}: the hub indexes every command, so it is never the page that documents one`);
        continue;
      }
      if (reason.trim().length < MIN_REASON_LENGTH) {
        problems.push(`${name} -> ${navPath}: no reason recorded for the absence of its own page`);
      }
      const file = docFileFor(navPath);
      if (!existsSync(file)) {
        problems.push(`${name} -> ${navPath}: docs/${navPath.slice(1)}.md does not exist`);
        continue;
      }
      const fm = frontmatterOf(file);
      if (fm === null) {
        problems.push(`${name} -> ${navPath}: page has no frontmatter block`);
        continue;
      }
      if (!namesCommand(fm, name)) {
        problems.push(`${name} -> ${navPath}: frontmatter never names \`cdkd ${name}\``);
      }
    }
    expect(
      problems.sort(),
      `A COMMAND_TOPIC_PAGES entry claims a broader page documents the command, and the ` +
        `page's own title or description must say so. A body mention is not evidence -- ` +
        `a command is named in the body of most navigation-listed pages, so a mapping ` +
        `repointed at Getting Started or Troubleshooting would pass on one.`
    ).toEqual([]);
  });

  it('rejects every page that discusses commands without documenting one', () => {
    const problems: string[] = [];
    for (const navPath of NON_DOCUMENTING_PAGES) {
      const file = docFileFor(navPath);
      if (!existsSync(file)) {
        problems.push(`${navPath}: docs/${navPath.slice(1)}.md does not exist`);
        continue;
      }
      const fm = frontmatterOf(file);
      if (fm === null) {
        problems.push(`${navPath}: page has no frontmatter block to check`);
        continue;
      }
      for (const name of Object.keys(COMMAND_TOPIC_PAGES)) {
        if (namesCommand(fm, name)) {
          problems.push(`${navPath} would qualify as the topic page for ${name}`);
        }
      }
    }
    expect(
      problems.sort(),
      `One of these pages now names a command in its frontmatter, so the topic check ` +
        `would accept a mapping repointed at it. Two resolutions, both fine: reword the ` +
        `description if the mention was incidental, or -- if the page genuinely became ` +
        `that command's documentation -- move it out of NON_DOCUMENTING_PAGES and into ` +
        `COMMAND_TOPIC_PAGES. Collect-then-assert so one missing page does not hide the ` +
        `rest.`
    ).toEqual([]);
  });

  it('gives every undocumented command a reason, and none of them a page', () => {
    const problems = Object.entries(UNDOCUMENTED)
      .filter(([, reason]) => reason.trim().length < MIN_REASON_LENGTH)
      .map(([name]) => `${name}: no reason recorded`)
      .concat(
        Object.keys(UNDOCUMENTED)
          .filter((name) => existsSync(docFileFor(`/cli-${name}`)))
          .map((name) => `${name}: docs/cli-${name}.md now exists, so the entry is stale`)
      );
    expect(
      problems.sort(),
      `An entry in UNDOCUMENTED records a decision, so it needs the reason the command ` +
        `ships without a page -- a bare name is an omission wearing an exclusion list's ` +
        `clothes -- and the decision must still hold: a command that has since been ` +
        `given docs/cli-<command>.md belongs in COMMAND_REFERENCE_PAGES.`
    ).toEqual([]);
  });
});
