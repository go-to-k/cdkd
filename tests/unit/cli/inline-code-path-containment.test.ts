import { describe, it, expect } from 'vite-plus/test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  materializeInlineCode as materializeForInvoke,
  resolveInlineCodeFilePath,
} from '../../../src/cli/commands/local-invoke.js';
import { materializeInlineCode as materializeForStartApi } from '../../../src/cli/commands/local-start-api.js';

function tmp(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-inline-code-')));
}

function modulePathOf(handler: string): string {
  return handler.substring(0, handler.lastIndexOf('.'));
}

const CONTAINMENT = /resolves to .*, outside .*\./;

describe('resolveInlineCodeFilePath', () => {
  it('refuses a Handler whose module path escapes, and creates nothing', () => {
    const dir = tmp();
    const handler = '../../victim/evil.handler';

    expect(() => resolveInlineCodeFilePath(dir, modulePathOf(handler), '.js', handler)).toThrow(
      /Handler \.\.\/\.\.\/victim\/evil\.handler names a module path that resolves to/
    );
    expect(existsSync(join(dirname(dirname(dir)), 'victim'))).toBe(false);
  });

  it('says it is refusing to MATERIALIZE, with provenance true of a Handler', () => {
    const dir = tmp();

    let message = '';
    try {
      resolveInlineCodeFilePath(dir, '../x', '.js', '../x.handler');
    } catch (e) {
      message = (e as Error).message;
    }

    expect(message).toMatch(CONTAINMENT);
    expect(message).toContain("A Handler's module path names a file inside");
    expect(message).toContain('Refusing to materialize it.');
    expect(message).not.toContain('CDK emits assembly paths');
  });

  it('still materializes an ordinary Handler', () => {
    const dir = tmp();

    expect(resolveInlineCodeFilePath(dir, 'index', '.js', 'index.handler')).toBe(
      join(dir, 'index.js')
    );
    expect(resolveInlineCodeFilePath(dir, 'index', '.py', 'index.handler')).toBe(
      join(dir, 'index.py')
    );
  });

  it('still materializes a nested Handler, which CDK emits for a sub-directory module', () => {
    const dir = tmp();

    expect(resolveInlineCodeFilePath(dir, 'lib/handler', '.js', 'lib/handler.main')).toBe(
      join(dir, 'lib', 'handler.js')
    );
  });

  it('still materializes a module path that normalises back inside', () => {
    const dir = tmp();

    expect(resolveInlineCodeFilePath(dir, 'sub/../index', '.js', 'sub/../index.handler')).toBe(
      join(dir, 'index.js')
    );
  });

  it('accepts a module path whose own name begins with dots', () => {
    const dir = tmp();

    expect(resolveInlineCodeFilePath(dir, '..', '.js', '...x')).toBe(join(dir, '...js'));
  });

  it('is unaffected by a base REACHED THROUGH a symbolic link', () => {
    // Build the symlink explicitly: tmpdir() is already a real path on Linux, though not on macOS.
    const outer = tmp();
    const real = join(outer, 'real-base');
    mkdirSync(real);
    const viaLink = join(outer, 'linked-base');
    symlinkSync(real, viaLink, 'dir');
    expect(realpathSync(viaLink)).not.toBe(viaLink);

    expect(resolveInlineCodeFilePath(viaLink, 'index', '.js', 'index.handler')).toBe(
      join(viaLink, 'index.js')
    );
    expect(() => resolveInlineCodeFilePath(viaLink, '../x', '.js', '../x.handler')).toThrow(
      CONTAINMENT
    );
  });
});

describe('both materializeInlineCode twins route through the guard', () => {
  const EVIL = '../../victim/evil.handler';

  it('cdkd local invoke refuses an escaping Handler, creates nothing, and leaves no tmpdir', () => {
    const before = new Set(readdirSync(realpathSync(tmpdir())));

    expect(() => materializeForInvoke(EVIL, 'exports.handler = 1;', '.js')).toThrow(
      /names a module path that resolves to/
    );
    expect(existsSync(join(dirname(realpathSync(tmpdir())), 'victim'))).toBe(false);
    // Exclude `-layers-` dirs by name: a parallel worker may create them, and they share the
    // prefix.
    const leaked = readdirSync(realpathSync(tmpdir())).filter(
      (e) =>
        !before.has(e) &&
        e.startsWith('cdkd-local-invoke-') &&
        !e.startsWith('cdkd-local-invoke-layers-')
    );
    expect(leaked).toEqual([]);
  });

  it('leaves no tmpdir when a CONTAINED module path fails the write itself', () => {
    // 300 characters pass containment but throw ENAMETOOLONG at the write, exercising cleanup past
    // the guard.
    const before = new Set(readdirSync(realpathSync(tmpdir())));

    expect(() =>
      materializeForInvoke(`${'a'.repeat(300)}.handler`, 'exports.handler = 1;', '.js')
    ).toThrow();

    const leaked = readdirSync(realpathSync(tmpdir())).filter(
      (e) =>
        !before.has(e) &&
        e.startsWith('cdkd-local-invoke-') &&
        !e.startsWith('cdkd-local-invoke-layers-')
    );
    expect(leaked).toEqual([]);
  });

  it('cdkd local start-api refuses the same Handler, and its tmpdir IS registered for cleanup', () => {
    const tmpDirs = new Set<string>();

    expect(() => materializeForStartApi(EVIL, 'exports.handler = 1;', '.js', tmpDirs)).toThrow(
      /names a module path that resolves to/
    );
    expect(tmpDirs.size).toBe(1);
    expect([...tmpDirs][0]).toContain('cdkd-local-start-api-');
  });

  it('both still materialize an ordinary Handler, writing inside their own tmpdir', () => {
    const tmpDirs = new Set<string>();

    const invokeDir = materializeForInvoke('index.handler', 'exports.handler = 1;', '.js');
    const apiDir = materializeForStartApi('index.handler', 'exports.handler = 1;', '.js', tmpDirs);

    expect(existsSync(join(invokeDir, 'index.js'))).toBe(true);
    expect(existsSync(join(apiDir, 'index.js'))).toBe(true);
    expect(tmpDirs.has(apiDir)).toBe(true);
  });
});
