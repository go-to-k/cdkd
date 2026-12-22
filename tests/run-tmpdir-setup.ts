import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Do not realpath TMPDIR: some suites need tmpdir() to go through macOS's /var -> /private/var
 * symlink.
 */
export default function setup(): () => void {
  const runDir = mkdtempSync(join(tmpdir(), 'cdkd-vitest-'));
  const saved = process.env['TMPDIR'];
  process.env['TMPDIR'] = runDir;
  return () => {
    if (saved === undefined) delete process.env['TMPDIR'];
    else process.env['TMPDIR'] = saved;
    rmSync(runDir, { recursive: true, force: true });
  };
}
