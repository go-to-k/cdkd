/**
 * go-to-k/cdkd#8171: `ResourceState.ccReadModelKeys` is the ONE proof that a
 * Cloud Control read model omits a key, so only the capture right after
 * cdkd's own create / update writes it. Every other writer of
 * `observedProperties` (a read that followed no write of cdkd's, or a
 * transform of an existing bag) must not set it.
 *
 * Generated over the tree: every `src/` file that assigns `observedProperties`
 * must carry a decision below, so a NEW writer fails until someone decides
 * what it means for the key list; and `ccReadModelKeys` may be assigned only
 * in the own-write capture.
 */
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';

const ROOT = resolve(__dirname, '../../..');

/** Each writer of `observedProperties`, and why it leaves `ccReadModelKeys` alone. */
const DECISIONS: Readonly<Record<string, string>> = {
  'src/deployment/deploy-engine/observed-capture.ts':
    'THE writer: stamps the key list only for an afterOwnWrite capture on a cc-api record; the deploy-start refresh and masked re-capture do not',
  'src/cli/commands/state/refresh-observed-stack.ts':
    'a read that followed no write of cdkd: keeps the last own-write key list (spread)',
  'src/cli/commands/import/observed-capture.ts':
    'an imported record was never written by cdkd: no key list, so an omission only warns',
  'src/cli/commands/drift/accept.ts':
    'rewrites the baseline from an out-of-band read: keeps the own-write key list',
  'src/cli/commands/drift/revert.ts':
    'a revert re-reads AWS, not an own create/update capture: keeps the key list',
  'src/cli/commands/scrub/noecho.ts': 'masks values of the same bag; keys unchanged',
  'src/cli/commands/scrub/stack-resolve.ts': 'reads the bag for scrubbing; no key list',
  'src/cli/commands/scrub/stack-rewrite.ts': 'masks values of the same bag; keys unchanged',
  'src/cli/commands/scrub/twin-references.ts': 'masks values of the same bag; keys unchanged',
  'src/cli/commands/scrub/unpositioned.ts': 'masks values of the same bag; keys unchanged',
  'src/deployment/deploy-engine/noecho.ts': 'masks values of the same bag; keys unchanged',
  'src/deployment/secret-redaction/off-template-echo.ts': 'redacts the same bag; keys unchanged',
  'src/deployment/secret-redaction/redact-state/scrub-record.ts':
    'redacts the same bag at persist; keys unchanged',
  'src/deployment/secret-redaction/stored-reference-positions.ts':
    'redacts the same bag; keys unchanged',
  'src/deployment/ssm-slashed-name-heal.ts': 'respells one value of the same bag',
  'src/deployment/stack-records-scope.ts':
    'drops sibling-owned members from the drift baseline; the own-write key list is separate',
  'src/deployment/rollback-executor/revision-readers.ts':
    'restores an older revision whole: its key list belongs to its own properties',
  'src/deployment/rollback-executor/replay-observed-refresh.ts':
    'a rollback replay re-read, not an own create/update capture: keeps the restored key list',
  'src/deployment/rollback-executor/replay-failed-replaced-deleted.ts':
    'drops the deleted copy stale observed bag AND its key list (the re-created resource has none)',
  'src/deployment/rollback-executor/replay-reverse-replacement/finish.ts':
    'drops the deleted copy stale observed bag AND its key list (the re-created resource has none)',
};

const strip = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
const srcFiles = execFileSync('git', ['ls-files', 'src'], { cwd: ROOT, encoding: 'utf8' })
  .trim()
  .split('\n')
  .filter((f) => f.endsWith('.ts') && !f.startsWith('src/types/'));
const code = new Map(srcFiles.map((f) => [f, strip(readFileSync(join(ROOT, f), 'utf8'))]));

const WRITES_OBSERVED =
  /\bobservedProperties\s*=(?!=)|[{,(\s]observedProperties:\s*(?!Record|undefined\b)[^\s]/;
const WRITES_KEYS = /\bccReadModelKeys\s*=(?!=)|[{,(\s]ccReadModelKeys:\s*(?!_)[^\s]/;

describe('who writes the own-write key list (#8171)', () => {
  it('decides every writer of observedProperties, and lists none that no longer writes it', () => {
    const writers = [...code].filter(([, t]) => WRITES_OBSERVED.test(t)).map(([f]) => f).sort();
    // A literal floor, so a dead scan cannot pass.
    expect(writers.length).toBeGreaterThanOrEqual(20);
    expect(writers, 'a writer of observedProperties needs a ccReadModelKeys decision').toEqual(
      Object.keys(DECISIONS).sort()
    );
  });

  it('lets only the own-write capture assign ccReadModelKeys', () => {
    const writers = [...code].filter(([, t]) => WRITES_KEYS.test(t)).map(([f]) => f);
    expect(writers).toEqual(['src/deployment/deploy-engine/observed-capture.ts']);
  });
});
