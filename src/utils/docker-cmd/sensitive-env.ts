import { envVarsExpandedKeys } from 'cdk-local/internal';
import { displayIdent, safeMsg } from '../display-safe.js';
import { getLogger } from '../logger.js';
import { defineOwnKey } from '../own-keys.js';
import { isDockerClientEnvKey, isMalformedEnvKey } from './client-env-keys.js';
import { getDockerCmd } from './spawn.js';

/**
 * A refused key gets no `-e` flag: a value-less `-e KEY` that is not in the spawn env makes docker
 * forward the host's value.
 */
export function partitionSensitiveEnv(
  env: Record<string, string>,
  sensitiveKeys: ReadonlySet<string>,
  options: { platform?: NodeJS.Platform; subject?: string } = {}
): { flags: string[]; sensitiveEnv: Record<string, string>; collisions: string[] } {
  const platform = options.platform ?? process.platform;
  const flags: string[] = [];
  const sensitiveEnv: Record<string, string> = {};
  const collisions: string[] = [];
  const names = platform === 'win32' ? new Win32EnvNames(Object.keys(process.env)) : undefined;
  const ambiguous: string[] = [];
  const expandedKeys = envVarsExpandedKeys();
  const filledOnArgv: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    const filled =
      !sensitiveKeys.has(k) &&
      expandedKeys.has(k) &&
      !isMalformedEnvKey(k) &&
      !isDockerClientEnvKey(k) &&
      !names?.lookup(k).ambiguous;
    if (!sensitiveKeys.has(k) && !filled) {
      flags.push('-e', `${k}=${v}`);
      if (expandedKeys.has(k)) filledOnArgv.push(k);
      continue;
    }
    if (isMalformedEnvKey(k) || isDockerClientEnvKey(k)) {
      collisions.push(k);
      continue;
    }
    if (names) {
      if (names.lookup(k).ambiguous) {
        ambiguous.push(k);
        continue;
      }
      names.replace(k);
    }
    flags.push('-e', k);
    // `defineOwnKey`: assigning a secret named `__proto__` onto `{}` silently drops its value.
    defineOwnKey(sensitiveEnv, k, v);
  }
  if (ambiguous.length > 0) {
    getLogger().warn(
      (options.subject === undefined ? '' : safeMsg`${options.subject}: `) +
        safeMsg`Sensitive env var(s) ${ambiguous.map((k) => displayIdent(k)).join(', ')} ` +
        `were NOT passed to the container. On Windows each matches another variable's name ` +
        `(in your environment or another secret) only through a letter-case difference outside ` +
        `A-Z, which cdkd does not treat as the same variable. Rename the secret if the ` +
        `container needs it.`
    );
  }
  if (names) warnCaseVariantSensitiveKeys(Object.keys(sensitiveEnv), options.subject);
  warnFilledOnArgv(filledOnArgv);
  return { flags, sensitiveEnv, collisions };
}

function warnCaseVariantSensitiveKeys(keys: readonly string[], subject: string | undefined): void {
  const byUpper = new Map<string, string[]>();
  for (const k of keys) {
    const upper = asciiUpper(k);
    const group = byUpper.get(upper);
    if (group) group.push(k);
    else byUpper.set(upper, [k]);
  }
  for (const group of byUpper.values()) {
    if (group.length < 2) continue;
    getLogger().warn(
      (subject === undefined ? '' : safeMsg`${subject}: `) +
        safeMsg`Sensitive env vars ${group.map((k) => displayIdent(k)).join(', ')} differ only by letter case. ` +
        safeMsg`Windows treats them as one variable, so the container receives the value of ` +
        safeMsg`${displayIdent(group[group.length - 1]!)} under every one of these names. ` +
        `Rename them to distinct names if the container needs each value.`
    );
  }
}

function asciiUpper(name: string): string {
  return name.replace(/[a-z]/g, (c) => c.toUpperCase());
}

/**
 * Windows env names match case-insensitively, but not exactly as `toUpperCase` does: only a-z case
 * variants are aliases; others are ambiguous.
 */
class Win32EnvNames {
  private readonly groups = new Map<string, string[]>();

  constructor(names: Iterable<string>) {
    for (const name of names) {
      const key = name.toUpperCase();
      const group = this.groups.get(key);
      if (group) group.push(name);
      else this.groups.set(key, [name]);
    }
  }

  lookup(name: string): { aliases: string[]; ambiguous: boolean } {
    const others = (this.groups.get(name.toUpperCase()) ?? []).filter((n) => n !== name);
    const folded = asciiUpper(name);
    return { aliases: others, ambiguous: others.some((n) => asciiUpper(n) !== folded) };
  }

  replace(name: string): void {
    this.groups.set(name.toUpperCase(), [name]);
  }
}

export function dockerSpawnEnvWithSensitive(
  sensitiveEnv: Record<string, string>,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  // Refuse client and malformed keys here too (exported): the OS reads a name only up to the first
  // `=`, so `PATH=x` would poison PATH.
  const env: NodeJS.ProcessEnv = { ...process.env };
  const names = platform === 'win32' ? new Win32EnvNames(Object.keys(env)) : undefined;
  for (const [k, v] of Object.entries(sensitiveEnv)) {
    if (isMalformedEnvKey(k) || isDockerClientEnvKey(k)) continue;
    if (names) {
      const { aliases, ambiguous } = names.lookup(k);
      if (ambiguous) continue;
      for (const alias of aliases) delete env[alias];
      names.replace(k);
    }
    defineOwnKey(env as Record<string, unknown>, k, v);
  }
  return env;
}

export const ALLOW_SECRETS_ON_ARGV_ENV = 'CDKD_ALLOW_SECRETS_ON_ARGV';

/**
 * finch on a Lima VM (macOS/Windows) re-emits a value-less `-e KEY` as `KEY=value` on the limactl
 * argv; finch on Linux does not.
 */
export function isFinchVmClient(
  cmd: string = getDockerCmd(),
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== 'darwin' && platform !== 'win32') return false;
  const base = (cmd.split(/[\\/]/).pop() ?? '').toLowerCase();
  return base === 'finch' || base === 'finch.exe';
}

function secretsOnArgvAllowed(): boolean {
  const v = process.env[ALLOW_SECRETS_ON_ARGV_ENV];
  return v !== undefined && ['1', 'true'].includes(v.trim().toLowerCase());
}

/**
 * AWS credentials are only warned about, not refused, so finch stays usable; `subject` is not
 * sanitized here.
 */
export function finchSecretArgvRefusal(
  secretNames: readonly string[],
  subject: string
): string | undefined {
  if (secretNames.length === 0 || !isFinchVmClient() || secretsOnArgvAllowed()) return undefined;
  const names = [...new Set(secretNames)];
  return (
    `${subject}: refusing to forward secret(s) ${names.map((k) => displayIdent(k)).join(', ')} ` +
    `under CDK_DOCKER=finch on macOS / Windows. finch turns each value-less '-e KEY' into ` +
    `'-e KEY=<value>' on the command line of the limactl process it starts, where other local ` +
    `processes can read the plaintext. Use a container client that keeps the value off the command ` +
    `line (Docker, podman, nerdctl, or finch on Linux), or set ${ALLOW_SECRETS_ON_ARGV_ENV}=1 to ` +
    `accept that exposure while it stays set.`
  );
}

const filledOnArgvWarned = new Set<string>();

function warnFilledOnArgv(keys: readonly string[]): void {
  const fresh = [...new Set(keys)].filter((k) => !filledOnArgvWarned.has(k));
  if (fresh.length === 0) return;
  for (const k of fresh) filledOnArgvWarned.add(k);
  getLogger().warn(
    safeMsg`--env-vars value(s) ${fresh.map((k) => displayIdent(k)).join(', ')} came from the ` +
      `environment through \${NAME} but are passed on the docker run command line, where other ` +
      `local processes can read them: the name is one the container client reads itself ` +
      `(such as HTTPS_PROXY), or cannot travel without its value. If the value is a secret, give ` +
      `the variable another name.`
  );
}

const finchArgvWarned = new Set<string>();

export function resetFinchArgvWarningsForTest(): void {
  finchArgvWarned.clear();
  filledOnArgvWarned.clear();
}

export function warnFinchArgvExposure(keys: readonly string[]): void {
  if (keys.length === 0 || !isFinchVmClient()) return;
  const names = [...new Set(keys)].sort();
  const latch = JSON.stringify(names);
  if (finchArgvWarned.has(latch)) return;
  finchArgvWarned.add(latch);
  getLogger().warn(
    `CDK_DOCKER=finch on macOS / Windows puts the values of ${names.map((k) => displayIdent(k)).join(', ')} ` +
      `on the command line of the limactl process it starts (finch turns a value-less '-e KEY' into ` +
      `'-e KEY=<value>'), where other local processes can read them. Docker, podman, nerdctl, or finch ` +
      `on Linux keep them off the command line.`
  );
}
