// Build-time define, absent under vitest and strip-types: read only through the `typeof` guard.
declare const __CDKD_VERSION__: string;

export const DEV_VERSION_SENTINEL = '0.0.0-dev';

/** Keep this module import-free: it is on the CLI's `--version` fast path. */
export function getCdkdVersion(): string {
  return typeof __CDKD_VERSION__ === 'string' ? __CDKD_VERSION__ : DEV_VERSION_SENTINEL;
}

const VERSION_FLAGS = new Set(['--version', '-V']);

export function isVersionOnlyInvocation(userArgs: readonly string[]): boolean {
  return userArgs.length === 1 && VERSION_FLAGS.has(userArgs[0] as string);
}
