import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUTPUT_PATH, assembleChangelog } from '../scripts/assemble-changelog.js';

/**
 * A globalSetup, not a task dependency: `vp test run` invokes vitest directly, so task
 * dependencies never fire.
 */
export default function setup(): void {
  const root = join(import.meta.dirname, '..');
  const target = join(root, OUTPUT_PATH);
  // Write then rename: a concurrent vitest run on this tree must never see a truncated page.
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, assembleChangelog(root));
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}
