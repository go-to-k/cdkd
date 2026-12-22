import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Not recursive cpSync: it can rewrite, throw on, or write through symlinks (even into host dirs).
 * Links must stay verbatim.
 */
export function copyLayerTreeLastWins(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  // Use `.native`: plain realpathSync misresolves `..` after a symlink and can spin forever on
  // some link shapes.
  copyDirLastWins(realpathSync.native(src), dest);
}

function copyDirLastWins(fromDir: string, toDir: string): void {
  for (const entry of readdirSync(fromDir, { withFileTypes: true })) {
    const from = join(fromDir, entry.name);
    const to = join(toDir, entry.name);
    if (entry.isSymbolicLink()) {
      removeUnless(to, 'symlink');
      symlinkSync(readlinkSync(from), to);
    } else if (entry.isDirectory()) {
      removeUnless(to, 'directory');
      mkdirSync(to, { recursive: true });
      copyDirLastWins(from, to);
    } else {
      removeUnless(to, 'file');
      cpSync(from, to, { force: true });
    }
  }
}

function removeUnless(to: string, kind: 'symlink' | 'directory' | 'file'): void {
  let st;
  try {
    st = lstatSync(to);
  } catch {
    return;
  }
  if (kind === 'directory' && st.isDirectory()) return;
  if (kind === 'file' && st.isFile()) return;
  rmSync(to, { recursive: true, force: true });
}

export async function layerAssetDirectory(
  assetPath: string
): Promise<{ dir: string; tmpDir?: string }> {
  if (!assetPath.toLowerCase().endsWith('.zip') || !lstatSync(assetPath).isFile()) {
    return { dir: assetPath };
  }
  const tmpDir = mkdtempSync(join(tmpdir(), 'cdkd-layer-zip-'));
  try {
    const { default: AdmZip } = await import('adm-zip');
    // The third argument keeps mode bits, so layer executables stay +x.
    new AdmZip(assetPath).extractAllTo(tmpDir, true, true);
  } catch (error) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
  return { dir: tmpDir, tmpDir };
}
