import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const SRC_WALK_TIMEOUT_MS = 60_000;
const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

/** Docker subcommands whose argv carries an image as a positional operand. */
const IMAGE_ARGV_START =
  /(?<=(?:[=(,?:{]|\breturn)\s*)\[\s*(?:'(?:pull|run|create|push|tag|save|history)'|'image',\s*'(?:inspect|pull|push|tag|save|history)'|'container',\s*'(?:run|create)')\s*[,\]]/g;

/** Literal on purpose: a new site must be added here, after it routes its image through the helper. */
const EXPECTED_SITES: Record<string, number> = {
  'src/assets/docker-asset-publisher.ts': 3,
  'src/local/docker-runner.ts': 4,
  'src/local/ecr-puller.ts': 2,
  'src/local/ecs-network.ts': 1,
  'src/local/ecs-task-runner/docker-run-args.ts': 2,
  'src/local/ecs-task-runner/images.ts': 1,
  'src/local/rie-mount.ts': 3,
};

const GUARD = 'dockerImageOperand(';

function read(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), 'utf-8');
}

/** Every module that spawns docker or builds argv with the docker-cmd helpers. */
function dockerModules(): string[] {
  return readdirSync(join(REPO_ROOT, 'src'), { recursive: true, encoding: 'utf-8' })
    .map((f) => `src/${f.split('\\').join('/')}`)
    .filter((rel) => rel.endsWith('.ts') && !rel.startsWith('src/utils/docker-cmd/'))
    .filter((rel) => {
      const src = read(rel);
      return (
        /\bgetDockerCmd\(|\brunDocker(?:Streaming|Foreground)\(|\bspawnStreaming\(/.test(src) ||
        /from '(?:\.\.?\/)+(?:utils\/)?docker-cmd(?:\/[\w-]+)?\.js'/.test(src)
      );
    })
    .sort();
}

/** The text from the bracket at `open` to its match; braces and brackets in strings here balance. */
function matched(src: string, open: number): string {
  const close = { '[': ']', '(': ')', '{': '}' }[src[open]!]!;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === src[open]) depth++;
    else if (src[i] === close && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}

/** The innermost `{ ... }` block around `index`. */
function enclosingBlock(src: string, index: number): string {
  let depth = 0;
  for (let i = index; i >= 0; i--) {
    if (src[i] === '}') depth++;
    else if (src[i] === '{' && depth-- === 0) return matched(src, i);
  }
  return src;
}

/** Each `name(...)` call's argument text in `text`. */
function callArgs(text: string, name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`(?<![\\w$.])${name.replace(/[.$]/g, '\\$&')}\\(`, 'g');
  for (const m of text.matchAll(re)) out.push(matched(text, m.index + m[0].length - 1));
  return out;
}

/**
 * A site is guarded when its own literal holds the guard, or a later `<argv>.push(...)` (directly,
 * or through a local helper that pushes onto it) passes the image through the guard.
 */
function siteGuarded(src: string, index: number): boolean {
  const literal = matched(src, src.indexOf('[', index));
  if (literal.includes(GUARD)) return true;
  const head = src.slice(src.lastIndexOf('\n', index) + 1, index);
  const argv = /(?:const|let)\s+([\w$]+)\s*(?::[^=]+)?=\s*$/.exec(head)?.[1];
  if (!argv) return false;
  const block = enclosingBlock(src, index);
  const after = block.slice(block.indexOf(literal) + literal.length);
  if (callArgs(after, `${argv}.push`).some((a) => a.includes(GUARD))) return true;
  for (const h of block.matchAll(/const\s+([\w$]+)\s*=\s*\([^)]*\)[^=]*=>\s*\{/g)) {
    const body = matched(block, h.index + h[0].length - 1);
    if (callArgs(body, `${argv}.push`).length === 0) continue;
    if (callArgs(after, h[1]!).some((a) => a.includes(GUARD))) return true;
  }
  return false;
}

function sitesIn(src: string): number[] {
  return [...src.matchAll(IMAGE_ARGV_START)].map((m) => m.index);
}

describe('every docker argv with an image positional refuses an option-shaped image', () => {
  const modules = dockerModules();

  it(
    'finds exactly the expected argv sites',
    () => {
      expect(modules.length, 'docker-spawning modules the walk read').toBeGreaterThanOrEqual(12);
      const found: Record<string, number> = {};
      for (const rel of modules) {
        const n = sitesIn(read(rel)).length;
        if (n > 0) found[rel] = n;
      }
      expect(found).toEqual(EXPECTED_SITES);
    },
    SRC_WALK_TIMEOUT_MS
  );

  it(
    'routes the image of each site through dockerImageOperand',
    () => {
      const missing: string[] = [];
      for (const rel of Object.keys(EXPECTED_SITES)) {
        const src = read(rel);
        for (const index of sitesIn(src)) {
          if (!siteGuarded(src, index)) {
            missing.push(`${rel}:${src.slice(0, index).split('\n').length}`);
          }
        }
      }
      expect(missing).toEqual([]);
    },
    SRC_WALK_TIMEOUT_MS
  );

  it.each([
    ['an argv literal', "function f(image) {\n  run(['pull', image]);\n}\n"],
    [
      'a push of an unrelated guarded value',
      "function f(a, b) {\n  const args = ['run', '-d'];\n  const x = dockerImageOperand(a);\n  args.push(b);\n}\n",
    ],
    [
      'a second argv beside a guarded one',
      "function f(a, b) {\n  const one = ['pull', dockerImageOperand(a)];\n  const two = ['tag', b];\n}\n",
    ],
    ['a returned argv', 'function f(image) {\n  return [\'image\', \'pull\', image];\n}\n'],
    ['a one-element argv', "function f(image) {\n  const args = ['run'];\n  args.push(image);\n}\n"],
  ])('sees an unguarded site in %s', (_, src) => {
    const sites = sitesIn(src);
    expect(sites.length).toBeGreaterThanOrEqual(1);
    expect(sites.some((i) => !siteGuarded(src, i))).toBe(true);
  });

  it.each([
    ['an argv literal', "function f(image) {\n  run(['pull', dockerImageOperand(image)]);\n}\n"],
    [
      'a later push inside a nested block',
      "function g(image) {\n  const args: string[] = [\n    'run',\n    '-d',\n  ];\n  if (x) { args.push('--rm'); }\n  args.push(\n    ...pre(image),\n    dockerImageOperand(image),\n  );\n}\n",
    ],
    [
      'a local helper that pushes onto the argv',
      "function h(image) {\n  const args: string[] = ['run', '-d'];\n  const both = (...xs: string[]): void => {\n    args.push(...xs);\n  };\n  both('--name', n);\n  both(dockerImageOperand(image));\n}\n",
    ],
  ])('accepts a guarded site in %s', (_, src) => {
    const sites = sitesIn(src);
    expect(sites).toHaveLength(1);
    expect(siteGuarded(src, sites[0]!)).toBe(true);
  });

  it('ignores lookalikes that are not argv', () => {
    expect(sitesIn("type T = Provider['create'];\nconst kinds = ['network', 'create', name];\n")).toEqual(
      []
    );
  });
});
