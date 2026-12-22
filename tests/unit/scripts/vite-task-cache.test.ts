import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect } from 'vite-plus/test';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const VITE_CONFIG = join(REPO_ROOT, 'vite.config.ts');

const source = (): string => readFileSync(VITE_CONFIG, 'utf8');

/** Read as text, not imported: the config runs a `spawnSync` probe at module scope. */
const TASKS_MAP_OPEN = '\n    tasks: {\n';

function taskMapSource(text: string): string {
  const start = text.indexOf(TASKS_MAP_OPEN);
  if (start === -1) return '';
  const end = text.indexOf('\n    },', start + TASKS_MAP_OPEN.length);
  return end === -1 ? '' : text.slice(start, end);
}

function taskBlocks(text: string): Map<string, string> {
  const map = taskMapSource(text);
  const blocks = new Map<string, string>();
  const opener = /^ {6}(?:'([^']*)'|"([^"]*)"|([A-Za-z_$][\w$:-]*)): \{$/gm;
  for (let m = opener.exec(map); m !== null; m = opener.exec(map)) {
    const start = m.index + m[0].length;
    const end = map.indexOf('\n      },', start);
    if (end === -1) continue;
    blocks.set((m[1] ?? m[2] ?? m[3]) as string, map.slice(start, end));
  }
  return blocks;
}

const stripComments = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line))
    .join('\n');

/**
 * Match `cache: false` only as its own statement: comments and string values can contain the same
 * text.
 */
const declaresCacheFalse = (block: string): boolean =>
  /^\s*cache: false,?\s*(?:\/\/.*)?$/m.test(stripComments(block));

/** Literals on purpose: a list derived from the config cannot detect a deleted task. */
const CORRECTNESS_GATE_TASKS = [
  'check',
  'lint',
  'format:check',
  'test',
  'typecheck',
  'typecheck:test',
  'test:hooks',
  'verify',
] as const;

describe('vite.config.ts — a correctness gate must never replay a cached green', () => {
  it('the parse actually finds the task map', () => {
    const blocks = taskBlocks(source());
    expect(blocks.has('build')).toBe(true);
    expect(blocks.has('lint')).toBe(true);
    expect(blocks.size).toBeGreaterThan(10);
  });

  it('sees every task in the map, so none can hide from the sweep below', () => {
    // Keep both counts: keys catch one-line, spread and helper-call tasks; `command:` catches keys
    // the opener regex misses.
    const map = stripComments(taskMapSource(source()));
    const keys = (map.match(/^ {6}(?:'[^']*'|"[^"]*"|[A-Za-z_$][\w$:-]*):/gm) ?? []).length;
    const commands = (map.match(/\bcommand:/g) ?? []).length;
    const blocks = taskBlocks(source());
    const parsed = blocks.size;

    expect(
      keys,
      `the task map declares ${keys} tasks but only ${parsed} are blocks this suite can read. ` +
        'A task whose `{` does not end its line -- or which has no brace at all, being a call ' +
        'to a helper -- is invisible here and would inherit caching unchecked. Write it out as ' +
        'a multi-line object literal.'
    ).toBe(parsed);
    expect(
      commands,
      `the task map declares ${commands} \`command:\` entries against ${parsed} readable ` +
        'blocks. A task defined without a literal `command:` (a spread of a shared object, or ' +
        'a helper call) is invisible here -- write it out.'
    ).toBe(parsed);
  });

  it('does not read a same-indentation block outside the task map as a task', () => {
    const map = taskMapSource(source());
    expect(map).not.toBe('');
    expect(map).toContain("command: 'vp test run'");
    expect(map).not.toContain('globals: true');
    expect(map).not.toContain('neverBundle');
  });

  it('the root run.cache.tasks switch is off, so a new task is safe by default', () => {
    // Line-anchored: stripComments drops only whole-line comments, so a trailing comment could
    // satisfy the match.
    const config = stripComments(source());
    expect(
      /^\s*tasks: false,?\s*(?:\/\/.*)?$/m.test(config) && /cache: \{/.test(config),
      'vite.config.ts must keep `run: { cache: { tasks: false } }`: it is what stops a task ' +
        'added without an explicit `cache: false` from inheriting a replayable cache'
    ).toBe(true);
  });

  it.each(CORRECTNESS_GATE_TASKS)('`%s` is declared `cache: false`', (name) => {
    const block = taskBlocks(source()).get(name);
    expect(block, `task \`${name}\` not found in vite.config.ts`).toBeDefined();
    expect(
      declaresCacheFalse(block as string),
      `task \`${name}\` must carry \`cache: false\`: its verdict is read as evidence, and a ` +
        'cached replay reports a green that predates the edit under test'
    ).toBe(true);
  });

  it('no task caches at all', () => {
    // Blanket rule on purpose: classifying by command text misses quoted `tsc` commands, and no
    // task here should cache.
    const offenders = [...taskBlocks(source())]
      .filter(([, block]) => !declaresCacheFalse(block))
      .map(([name]) => name);
    expect(
      offenders,
      'these tasks do not set `cache: false`: ' +
        `${offenders.join(', ')}. If one genuinely may replay, say why in a comment beside it ` +
        'and carve it out here explicitly.'
    ).toEqual([]);
  });
});
