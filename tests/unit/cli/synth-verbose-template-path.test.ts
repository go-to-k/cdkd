import { describe, it, expect } from 'vite-plus/test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveVerboseTemplatePath } from '../../../src/cli/commands/synth.js';

function tmp(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-synth-outdir-')));
}

function outdir(): { out: string; outer: string } {
  const outer = tmp();
  const out = join(outer, 'cdk.out');
  mkdirSync(out);
  return { out, outer };
}

describe('resolveVerboseTemplatePath', () => {
  it('refuses a stack name that escapes the output directory', () => {
    const { out } = outdir();

    expect(() => resolveVerboseTemplatePath(out, '../../evil')).toThrow(
      /Stack \.\.\/\.\.\/evil would write its template to a path that resolves to .*evil\.template\.json, outside/
    );
  });

  it('says it is refusing to WRITE, not to load', () => {
    const { out } = outdir();

    expect(() => resolveVerboseTemplatePath(out, '../evil')).toThrow(/Refusing to write it\./);
  });

  it('refuses a name that stays inside lexically but leads out through a symlink', () => {
    const { out, outer } = outdir();
    mkdirSync(join(outer, 'elsewhere'));
    symlinkSync(join(outer, 'elsewhere'), join(out, 'link'), 'dir');

    expect(() => resolveVerboseTemplatePath(out, 'link/Stack')).toThrow(
      /leads through a symbolic link to .*elsewhere\/Stack\.template\.json, outside/
    );
  });

  it('refuses a DANGLING symbolic link at the template path itself', () => {
    const { out, outer } = outdir();
    mkdirSync(join(outer, 'victim'));
    symlinkSync(join(outer, 'victim', 'authorized_keys'), join(out, 'Foo.template.json'), 'file');

    expect(() => resolveVerboseTemplatePath(out, 'Foo')).toThrow(
      /leads through a symbolic link to .*victim\/authorized_keys, outside/
    );
  });

  it('does not create the victim file when it refuses', () => {
    const { out, outer } = outdir();
    mkdirSync(join(outer, 'victim'));
    symlinkSync(join(outer, 'victim', 'authorized_keys'), join(out, 'Foo.template.json'), 'file');

    expect(() => resolveVerboseTemplatePath(out, 'Foo')).toThrow();
    expect(existsSync(join(outer, 'victim', 'authorized_keys'))).toBe(false);
  });

  it('refuses ANY symbolic link at the template path, whatever it points at', () => {
    const { out, outer } = outdir();
    mkdirSync(join(outer, 'sub'), { recursive: true });
    symlinkSync(join(outer, 'sub'), join(out, 'a'), 'dir');
    symlinkSync('a/../c.json', join(out, 'C.template.json'), 'file');

    expect(() => resolveVerboseTemplatePath(out, 'C')).toThrow(
      /would write its template over a symbolic link at .*C\.template\.json\. /
    );
    expect(existsSync(join(outer, 'c.json'))).toBe(false);
  });

  it('refuses a symbolic link even when it points back INSIDE the output directory', () => {
    const { out } = outdir();
    writeFileSync(join(out, 'real.json'), '{}');
    symlinkSync(join(out, 'real.json'), join(out, 'Inside.template.json'), 'file');

    expect(() => resolveVerboseTemplatePath(out, 'Inside')).toThrow(/over a symbolic link/);
  });

  it('still writes over an ordinary REGULAR file, so a re-run is unaffected', () => {
    const { out } = outdir();
    writeFileSync(join(out, 'MainStack.template.json'), '{"old":true}');

    expect(resolveVerboseTemplatePath(out, 'MainStack')).toBe(
      join(out, 'MainStack.template.json')
    );
  });

  it('still writes an ordinary stack name beside the assembly', () => {
    const { out } = outdir();

    expect(resolveVerboseTemplatePath(out, 'MainStack')).toBe(
      join(out, 'MainStack.template.json')
    );
  });

  it('still allows a hierarchical name that stays inside', () => {
    const { out } = outdir();

    expect(resolveVerboseTemplatePath(out, 'sub/../MainStack')).toBe(
      join(out, 'MainStack.template.json')
    );
  });
});
