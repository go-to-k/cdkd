import { describe, it, expect } from 'vite-plus/test';
import {
  DEV_VERSION_SENTINEL,
  getCdkdVersion,
  isVersionOnlyInvocation,
} from '../../src/version.js';

describe('getCdkdVersion', () => {
  it('falls back to the dev sentinel when the build-time define has not run', () => {
    expect(getCdkdVersion()).toBe(DEV_VERSION_SENTINEL);
  });
});

describe('isVersionOnlyInvocation', () => {
  it.each([['--version'], ['-V']])('accepts a lone %s', (flag) => {
    expect(isVersionOnlyInvocation([flag])).toBe(true);
  });

  it('accepts exactly the two flags commander registers, and no others', () => {
    const accepted = ['--version', '-V', '-v', '--Version', '--VERSION', 'version', '--ver'].filter(
      (flag) => isVersionOnlyInvocation([flag])
    );
    expect(accepted).toEqual(['--version', '-V']);
  });

  it.each([
    [[], 'no arguments at all — commander prints help'],
    [['deploy'], 'a bare subcommand'],
    [['deploy', '--version'], 'a version flag AFTER a subcommand'],
    [['--version', 'deploy'], 'a version flag BEFORE a subcommand'],
    [['--version', '--version'], 'the flag twice'],
    [['-c', 'note=--version'], 'the flag spelled inside an option argument'],
    [['deploy', '-c', 'msg=-V'], 'the short flag spelled inside an option argument'],
    [['--profile', '-V'], 'a version flag positioned where an option value would go'],
    [['-c', '--version'], 'a long version flag positioned where an option value would go'],
  ])('refuses %j (%s)', (argv) => {
    expect(isVersionOnlyInvocation(argv)).toBe(false);
  });

  it('refuses every shape whose answer belongs to commander, so those paths are unchanged', () => {
    expect(isVersionOnlyInvocation(['--profile', '-V'])).toBe(false);
    expect(isVersionOnlyInvocation(['-c', '--version'])).toBe(false);
    expect(isVersionOnlyInvocation(['--version'])).toBe(true);
  });
});
