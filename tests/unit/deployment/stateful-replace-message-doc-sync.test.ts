import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readEngineFamily } from '../_engine-family.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SOURCE_PATHS = {
  engine: join(repoRoot, 'src', 'deployment', 'deploy-engine.ts'),
  engineOptions: join(repoRoot, 'src', 'deployment', 'deploy-engine/options.ts'),
  statefulTypes: join(repoRoot, 'src', 'provisioning', 'stateful-types.ts'),
  prompt: join(repoRoot, 'src', 'cli', 'commands', 'recreate-confirm-prompt.ts'),
} as const;
const docPath = join(repoRoot, 'docs', 'cli-deploy-safety.md');

/**
 * Each phrase must occur exactly once in its source file, or a sibling message or a quoting
 * comment keeps the check green after a reword.
 */
const SHARED_PHRASES: ReadonlyArray<{
  phrase: string;
  source: keyof typeof SOURCE_PATHS;
  docOccurrences: number;
}> = [
  { phrase: 'cannot be updated in place by the', source: 'engine', docOccurrences: 1 },
  { phrase: 'resource definition to avoid the update', source: 'engine', docOccurrences: 1 },
  {
    phrase: 'Removing UpdateReplacePolicy: Retain lets cdkd delete',
    source: 'engine',
    docOccurrences: 1,
  },
  { phrase: 'requires replacement (immutable property', source: 'engine', docOccurrences: 1 },
  {
    phrase: 'destroy loses all data in the resource',
    source: 'statefulTypes',
    docOccurrences: 2,
  },
  {
    phrase: 'emptiness NOT established: the live probe failed',
    source: 'prompt',
    docOccurrences: 1,
  },
  {
    phrase: 'holds data, the destroy + recreate loses it',
    source: 'prompt',
    docOccurrences: 1,
  },
];

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function fencedTextBlocks(markdown: string): readonly string[] {
  // Allow leading whitespace: some ```text fences on the page are indented inside bullets.
  return [...markdown.matchAll(/^[ \t]*```text\n([\s\S]*?)^[ \t]*```/gm)].map((m) => m[1]);
}

function flattenWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ');
}

describe('the stateful-replace refusal and its documented example stay in sync', () => {
  const sources = Object.fromEntries(
    Object.entries(SOURCE_PATHS).map(([key, path]) => [
      key,
      flattenWhitespace(readFileSync(path, 'utf8')),
    ])
  ) as Record<keyof typeof SOURCE_PATHS, string>;
  sources.engine = flattenWhitespace(readEngineFamily());
  const doc = readFileSync(docPath, 'utf8');
  const docBlocks = fencedTextBlocks(doc).map(flattenWhitespace);
  /** Count per block: joined text would let a phrase match across a block boundary. */
  const docOccurrencesOf = (needle: string): number =>
    docBlocks.reduce((total, block) => total + occurrences(block, needle), 0);

  it('checks every phrase (floor, so a shrunken list cannot pass vacuously)', () => {
    expect(SHARED_PHRASES).toHaveLength(7);
  });

  it('actually captured the blocks it claims to scan', () => {
    expect(docBlocks.length).toBeGreaterThanOrEqual(3);
    expect(docBlocks.join('\n')).toContain(
      'MyTable (AWS::DynamoDB::Table) cannot be updated in place'
    );
  });

  it("the doc sentence deploy-engine/options.ts's JSDoc quotes still exists", () => {
    const anchor = flattenWhitespace('Three exemptions apply to this trigger specifically');
    expect(occurrences(flattenWhitespace(doc), anchor)).toBe(1);
    expect(occurrences(sources.engineOptions, anchor)).toBe(1);
  });

  for (const { phrase, source, docOccurrences } of SHARED_PHRASES) {
    it(`"${phrase}" appears once in ${source} and ${docOccurrences}x in the doc's examples`, () => {
      expect(occurrences(sources[source], flattenWhitespace(phrase))).toBe(1);
      expect(docOccurrencesOf(flattenWhitespace(phrase))).toBe(docOccurrences);
    });
  }

  it('the doc lists one row per path, and every guard READER in src/ is accounted for', () => {
    // Advisory readers get no doc row; a new guarded path through an existing reader is not
    // detected by this scan.
    const srcDir = join(repoRoot, 'src');
    const readers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.name.endsWith('.ts')) continue;
        if (full === SOURCE_PATHS.statefulTypes) continue;
        const text = readFileSync(full, 'utf8');
        for (const _ of text.matchAll(
          /\bisStatefulRecreateTarget(?:Sync|ForReplace)\s*\(|\bSTATEFUL_TYPES\s*\.\s*has\s*\(/g
        )) {
          readers.push(full);
        }
      }
    };
    walk(srcDir);
    expect(readers.length).toBeGreaterThanOrEqual(5);
    expect(readers.map((f) => f.slice(repoRoot.length + 1)).sort()).toEqual([
      // Refuses nothing: makes `drift --accept` keep a recorded attribute.
      'src/cli/commands/drift/accept-attributes.ts',
      'src/cli/commands/recreate-confirm-prompt.ts',
      'src/deployment/deploy-engine/deploy-flow/plan-checks.ts',
      'src/deployment/deploy-engine/update-in-place/replace-fallback.ts',
      'src/deployment/deploy-engine/update-in-place/update-failure-remedy.ts',
      'src/deployment/deploy-engine/update-replace/preflight.ts',
      'src/deployment/recreate-target-readers.ts',
      'src/deployment/recreate-targets/validate.ts',
      'src/deployment/refused-in-place-updates.ts',
      'src/deployment/replace-resource-targets.ts',
      'src/deployment/rollback-executor/replay-reverse-replacement.ts',
    ]);

    const marker = 'Every path that consults this guard:';
    expect(doc).toContain(marker);
    const afterMarker = doc.slice(doc.indexOf(marker) + marker.length);
    const table = afterMarker.slice(0, afterMarker.indexOf('\n#'));
    const rows = table.split('\n').filter((line) => line.startsWith('| ') && line.includes(' | '));
    expect(rows).toHaveLength(2 + 10);
  });
});
