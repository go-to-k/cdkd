/**
 * Under `--aws-emulator` no real identity may be resolved or used, except "real-aws" services in
 * `cdkd local` mixed mode.
 */

import { existsSync, readFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { join } from 'node:path';

import type { Command } from 'commander';
import {
  DEFAULT_AWS_EMULATOR_URL,
  EMULATOR_SCRUBBED_ENV_KEYS,
  getAwsEndpointOverride,
  parseAwsEndpoint,
  readAwsEmulatorEnvVarsFile,
  realAwsServicesOf,
  readEmulatorRunFiles,
  resolveAwsEmulatorOption,
} from 'cdk-local/internal';

import { assertAwsEmulatorValue } from '../local/local-aws-wiring.js';
import { handleError } from '../utils/error-handler.js';
import { activateAwsEmulatorForCommand } from './aws-emulator-activation.js';
import { awsEmulatorOption } from './options/aws-emulator.js';
import { setAwsEndpointOverrideSource } from '../utils/aws-client-defaults.js';
import {
  getLogger,
  isStdoutReservedForPayload,
  releaseStdoutForPayload,
  reserveStdoutForPayload,
} from '../utils/logger.js';
import { safeMsg } from '../utils/display-safe.js';
import { setPasteableAwsCaBundle } from '../utils/pasteable-aws-profile.js';
import { setChildProcessAwsEnv } from '../utils/child-process-aws-env.js';
import { recordEmulatorDefaultRegion } from '../utils/emulator-default-region.js';

const LOCAL_COMMAND = 'local';

const CREDENTIAL_ENV_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
] as const;

export function addAwsEmulatorOptions(cmd: Command): void {
  for (const sub of cmd.commands) {
    if (cmd.parent === null && sub.name() === LOCAL_COMMAND) continue;
    const declares = (long: string): boolean => sub.options.some((o) => o.long === long);
    if (declares('--profile') && !declares('--aws-emulator')) sub.addOption(awsEmulatorOption());
    addAwsEmulatorOptions(sub);
  }
}

/** Covers the `cdkd local` commands too, whose option comes from cdk-local without the mark. */
export function markAwsEmulatorOptionsExperimental(cmd: Command): void {
  for (const option of cmd.options) {
    if (option.long !== '--aws-emulator' || option.description.startsWith('Experimental.'))
      continue;
    option.description = `Experimental. ${option.description}`;
  }
  for (const sub of cmd.commands) markAwsEmulatorOptionsExperimental(sub);
}

/**
 * Checked at parse time: commander reports missing arguments before preAction, hiding the
 * URL-placement remedy.
 */
export function guardAwsEmulatorValues(cmd: Command): void {
  for (const option of cmd.options) {
    if (option.long !== '--aws-emulator') continue;
    const inner = option.parseArg;
    option.argParser((value: string, previous: unknown) => {
      try {
        assertAwsEmulatorValue(value);
      } catch (err) {
        handleError(err);
      }
      return inner ? inner(value, previous) : value;
    });
  }
  for (const sub of cmd.commands) guardAwsEmulatorValues(sub);
}

function declaresAwsEmulator(cmd: Command): boolean {
  for (let c: Command | null = cmd; c !== null; c = c.parent) {
    if (c.options.some((o) => o.long === '--aws-emulator')) return true;
  }
  return false;
}

function underLocalCommand(cmd: Command): boolean {
  for (let c: Command | null = cmd; c !== null; c = c.parent) {
    if (c.parent !== null && c.parent.parent === null && c.name() === LOCAL_COMMAND) return true;
  }
  return false;
}

function clearOption(cmd: Command, attr: string): boolean {
  let cleared = false;
  for (let c: Command | null = cmd; c !== null; c = c.parent) {
    if (c.getOptionValue(attr) !== undefined) {
      c.setOptionValueWithSource(attr, undefined, 'default');
      cleared = true;
    }
  }
  return cleared;
}

/**
 * Must stay synchronous and run before the hook records `--profile`; await the returned activation
 * before building any client.
 */
export function prepareAwsEmulatorForCommand(
  actionCommand: Command
): (() => Promise<void>) | undefined {
  if (!declaresAwsEmulator(actionCommand)) return undefined;
  const flag = actionCommand.optsWithGlobals<{ awsEmulator?: string | boolean }>().awsEmulator;
  assertAwsEmulatorValue(flag);
  const value = resolveAwsEmulatorOption(flag);
  if (value === undefined) return undefined;
  const local = underLocalCommand(actionCommand);
  const endpoint = parseAwsEndpoint(
    value === true ? DEFAULT_AWS_EMULATOR_URL : value,
    '--aws-emulator'
  );
  // `localhost` becomes `127.0.0.1` so S3 stays path-style.
  const url =
    endpoint.hostname === 'localhost'
      ? endpoint.url.replace('//localhost', '//127.0.0.1')
      : endpoint.url;
  // Mixed mode: do not point this process's env at the emulator, or an escaped client sends it a
  // real-key signature.
  if (local && localCommandIsMixedMode(actionCommand)) {
    keepHostClientsOnRealAws();
    pointChildProcessesAtEmulator(url, endpoint.port);
    return undefined;
  }

  const ignored: string[] = [];
  if (clearOption(actionCommand, 'profile')) ignored.push('--profile');
  if (!local && clearOption(actionCommand, 'roleArn')) ignored.push('--role-arn');
  const scrubbed = [
    ...(local ? [] : ['CDKD_ROLE_ARN']),
    ...EMULATOR_SCRUBBED_ENV_KEYS,
    ...CREDENTIAL_ENV_KEYS,
  ];
  for (const key of scrubbed) {
    if (process.env[key] !== undefined) {
      if (process.env[key] !== '') ignored.push(key);
      delete process.env[key];
    }
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('AWS_ENDPOINT_URL') || key === 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS') {
      if (process.env[key] !== '') ignored.push(key);
      delete process.env[key];
    }
  }
  if (ignored.length > 0) {
    const names = ignored.join(', ');
    onStderr(() =>
      getLogger().info(
        safeMsg`--aws-emulator: ignoring ${names}; every AWS call uses the emulator's keys.`
      )
    );
  }

  const caBundle = actionCommand.optsWithGlobals<{ caBundle?: string }>().caBundle;
  pointEnvironmentAtEmulator(url, endpoint.port, caBundle);
  if (local) return undefined;
  setAwsEndpointOverrideSource(getAwsEndpointOverride);
  return () => onStderr(() => activateAwsEmulatorForCommand(flag));
}

/** Mixed mode signs excepted calls with real keys, so host `AWS_ENDPOINT_URL*` must be ignored. */
function keepHostClientsOnRealAws(): void {
  const ignored: string[] = [];
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('AWS_ENDPOINT_URL')) {
      if (process.env[key] !== '') ignored.push(key);
      delete process.env[key];
    }
  }
  process.env['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'] = 'true';
  if (ignored.length > 0) {
    const names = ignored.join(', ');
    onStderr(() =>
      getLogger().info(
        safeMsg`--aws-emulator (mixed mode): ignoring ${names}; the "real-aws" exceptions go to real AWS.`
      )
    );
  }
}

function localCommandIsMixedMode(actionCommand: Command): boolean {
  const envVars = actionCommand.optsWithGlobals<{ envVars?: unknown }>().envVars;
  if (typeof envVars !== 'string' || envVars === '') return false;
  // cdk-local's reader caches a pipe-backed file, so the command's later read still works.
  return realAwsServicesOf(readAwsEmulatorEnvVarsFile(envVars).exceptions).length > 0;
}

/** Logs go to stderr: these print before the action reserves stdout for its payload. */
function onStderr<T>(fn: () => T): T {
  if (isStdoutReservedForPayload()) return fn();
  reserveStdoutForPayload();
  let result: T;
  try {
    result = fn();
  } catch (err) {
    releaseStdoutForPayload();
    throw err;
  }
  if (result instanceof Promise) {
    return result.finally(releaseStdoutForPayload) as T;
  }
  releaseStdoutForPayload();
  return result;
}

function pointEnvironmentAtEmulator(url: string, port: number, caBundle?: string): void {
  const pointed = emulatorEnvironment(url, port, process.env);
  Object.assign(process.env, pointed);
  // A default, not a user-named region: a stack's or state record's region must outrank it.
  if (pointed['AWS_REGION'] !== undefined) recordEmulatorDefaultRegion(pointed['AWS_REGION']);
  const run = readEmulatorRunFiles(port);
  const caPath = join(run.dir, 'ca.pem');
  const runCa = run.present && existsSync(caPath) ? caPath : devNull;
  const ca = caBundle !== undefined && caBundle !== '' ? caBundle : runCa;
  setPasteableAwsCaBundle(url.startsWith('https:') && ca !== devNull ? ca : undefined);
}

function emulatorEnvironment(
  url: string,
  port: number,
  env: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const run = readEmulatorRunFiles(port);
  const runFile = (name: string): string => {
    const p = join(run.dir, name);
    return run.present && existsSync(p) ? p : devNull;
  };
  const config = runFile('config');
  const out: Record<string, string> = {
    AWS_ENDPOINT_URL: url,
    AWS_CONFIG_FILE: config,
    AWS_SHARED_CREDENTIALS_FILE: runFile('emulator_credentials'),
    AWS_EC2_METADATA_DISABLED: 'true',
  };
  if (!env['AWS_REGION'] && !env['AWS_DEFAULT_REGION'] && config !== devNull) {
    const region = defaultProfileRegion(readFileSync(config, 'utf8'));
    if (region !== undefined) out['AWS_REGION'] = region;
  }
  return out;
}

function pointChildProcessesAtEmulator(url: string, port: number): void {
  setChildProcessAwsEnv((env) => {
    for (const key of ['CDKD_ROLE_ARN', ...EMULATOR_SCRUBBED_ENV_KEYS, ...CREDENTIAL_ENV_KEYS]) {
      delete env[key];
    }
    for (const key of Object.keys(env)) {
      if (key.startsWith('AWS_ENDPOINT_URL') || key === 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS') {
        delete env[key];
      }
    }
    return Object.assign(env, emulatorEnvironment(url, port, env));
  });
}

export function defaultProfileRegion(ini: string): string | undefined {
  let inDefault = false;
  for (const raw of ini.split(/\r?\n/)) {
    const line = raw.trim();
    const section = /^\[\s*(.+?)\s*\]$/.exec(line);
    if (section) {
      inDefault = section[1] === 'default' || section[1] === 'profile default';
      continue;
    }
    const kv = /^region\s*=\s*([a-z0-9-]+)\s*$/i.exec(line);
    if (inDefault && kv) return kv[1]!.toLowerCase();
  }
  return undefined;
}
