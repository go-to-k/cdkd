import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const SRC_WALK_TIMEOUT_MS = 60_000;
const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

/** Docker subcommands whose argv carries an image as a positional operand. */
const IMAGE_ARGV_START =
  /(?<=[=(,]\s*)\[\s*(?:'(?:pull|run|create|push|tag)'|'image',\s*'inspect')\s*,/g;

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

function dockerModules(): string[] {
  return readdirSync(join(REPO_ROOT, 'src'), { recursive: true, encoding: 'utf-8' })
    .map((f) => `src/${f.split('\\').join('/')}`)
    .filter((rel) => rel.endsWith('.ts'))
    .filter((rel) => /from '(?:\.\.?\/)+(?:utils\/)?docker-cmd\.js'/.test(read(rel)))
    .sort();
}

function read(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), 'utf-8');
}

/** The innermost `{ ... }` block around `index`; braces in this code base's strings balance. */
function enclosingBlock(src: string, index: number): string {
  let depth = 0;
  let open = -1;
  for (let i = index; i >= 0; i--) {
    if (src[i] === '}') depth++;
    else if (src[i] === '{') {
      if (depth === 0) {
        open = i;
        break;
      }
      depth--;
    }
  }
  if (open === -1) return src;
  depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}

function sitesIn(src: string): number[] {
  return [...src.matchAll(IMAGE_ARGV_START)].map((m) => m.index);
}

describe('every docker argv with an image positional refuses an option-shaped image', () => {
  const modules = dockerModules();

  it(
    'finds exactly the expected argv sites',
    () => {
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
    'routes the image of each site through dockerImageOperand in the same block',
    () => {
      const missing: string[] = [];
      for (const rel of Object.keys(EXPECTED_SITES)) {
        const src = read(rel);
        for (const index of sitesIn(src)) {
          if (!enclosingBlock(src, index).includes('dockerImageOperand(')) {
            const line = src.slice(0, index).split('\n').length;
            missing.push(`${rel}:${line}`);
          }
        }
      }
      expect(missing).toEqual([]);
    },
    SRC_WALK_TIMEOUT_MS
  );

  it('the scanner sees an unguarded site and a guarded one', () => {
    const unguarded = "function f(image) {\n  const pullArgs = ['pull', image];\n  run(pullArgs);\n}\n";
    const guarded =
      "function g(image) {\n  const args = [\n    'run',\n    '-d',\n  ];\n  if (x) { args.push('--rm'); }\n  args.push(dockerImageOperand(image));\n}\n";
    const notArgv = "type T = Provider['create'];\nconst kinds = ['network', 'create', name];\n";
    expect(sitesIn(unguarded)).toHaveLength(1);
    expect(enclosingBlock(unguarded, sitesIn(unguarded)[0]!)).not.toContain('dockerImageOperand(');
    expect(sitesIn(guarded)).toHaveLength(1);
    expect(enclosingBlock(guarded, sitesIn(guarded)[0]!)).toContain('dockerImageOperand(');
    expect(sitesIn(notArgv)).toHaveLength(0);
  });
});
