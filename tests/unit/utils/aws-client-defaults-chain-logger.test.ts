import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';

import {
  awsClientDefaults,
  resetAwsClientDefaults,
  setAssumedRoleCredentials,
  CHAIN_LOGGER,
  PROXY_ENV_VARS,
} from '../../../src/utils/aws-client-defaults.ts';

/**
 * Own file: the SDK warns once per process even if the logger drops it, so the drop case must run
 * first.
 */

const ROLE_KEY = 'ASIAASSUMEDROLECREDS0';
// 21 characters on purpose: `git-secrets` blocks a commit containing a 20-character AWS access key
// id.
const CALLER_KEY = 'AKIACALLEROWNCREDS000';

const AWS_ENV = [
  'HOME',
  'USERPROFILE',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_PROFILE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_EC2_METADATA_DISABLED',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ROLE_ARN',
  ...PROXY_ENV_VARS,
] as const;

const scratch: string[] = [];
let saved: Record<string, string | undefined>;

function awsHome(withDefaultProfile: boolean): void {
  const home = mkdtempSync(join(tmpdir(), 'cdkd-chain-logger-'));
  scratch.push(home);
  if (withDefaultProfile) {
    mkdirSync(join(home, '.aws'), { recursive: true });
    writeFileSync(join(home, '.aws', 'config'), '[default]\nregion = eu-west-1\n');
    writeFileSync(
      join(home, '.aws', 'credentials'),
      `[default]\naws_access_key_id = ${CALLER_KEY}\naws_secret_access_key = callersecret\n`
    );
  }
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
}

function publishRole(): void {
  process.env['AWS_ACCESS_KEY_ID'] = ROLE_KEY;
  process.env['AWS_SECRET_ACCESS_KEY'] = 'assumedsecret';
  process.env['AWS_SESSION_TOKEN'] = 'assumedtoken';
  setAssumedRoleCredentials({
    accessKeyId: ROLE_KEY,
    secretAccessKey: 'assumedsecret',
    sessionToken: 'assumedtoken',
  });
}

async function runShape3Chain(): Promise<void> {
  const credentials = awsClientDefaults({ ignoreAssumedRole: true }).credentials;
  expect(typeof credentials).toBe('function');
  await (credentials as () => Promise<unknown>)().catch(() => undefined);
}

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  saved = Object.fromEntries(AWS_ENV.map((n) => [n, process.env[n]]));
  for (const n of AWS_ENV) delete process.env[n];
  resetAwsClientDefaults();
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
  for (const n of AWS_ENV) {
    const v = saved[n];
    if (v === undefined) delete process.env[n];
    else process.env[n] = v;
  }
  resetAwsClientDefaults();
});

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function warnedText(): string {
  const calls = warnSpy.mock.calls as unknown as unknown[][];
  return calls.map((call) => call.map((arg) => String(arg)).join(' ')).join('\n');
}

it('DROPS the `Multiple credential sources detected` warning, which is false here', async () => {
  awsHome(true);
  publishRole();

  await runShape3Chain();

  expect(warnedText()).not.toContain('Multiple credential sources detected');
  expect(warnedText()).not.toContain('AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY pair');
});

it('FORWARDS a warning it does not match, so the filter is not a silencer', async () => {
  // `fromHttp` rejects this URI host after its warnings and before opening any socket.
  awsHome(false);
  process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = 'http://not-link-local.example/creds';
  process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'] = 'inline-token';
  process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'] = '/nonexistent/token';
  publishRole();

  await runShape3Chain();

  expect(warnedText()).toContain('awsContainerAuthorizationTokenFile will take precedence');
});

/**
 * Call the logger directly: no installed chain link calls `logger.error`, so an SDK-driven case
 * cannot reach this arm.
 */
it('FORWARDS `error` to the console, the arm no installed chain link reaches', () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const cause = new Error('boom');
    CHAIN_LOGGER.error('Credential renew failed: ', cause);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]).toEqual(['Credential renew failed: ', cause]);
  } finally {
    errorSpy.mockRestore();
  }
});

it('does NOT apply the `warn` filter to `error`', () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    CHAIN_LOGGER.error('Multiple credential sources detected');

    expect(errorSpy).toHaveBeenCalledTimes(1);
  } finally {
    errorSpy.mockRestore();
  }
});

it('keeps `trace` / `debug` / `info` silent, so no chain trace is newly printed', () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
  try {
    CHAIN_LOGGER.trace('per-link trace');
    CHAIN_LOGGER.debug('per-link debug');
    CHAIN_LOGGER.info('per-link info');

    expect(warnedText()).toBe('');
    for (const spy of [errorSpy, logSpy, infoSpy, debugSpy]) {
      expect(spy).not.toHaveBeenCalled();
    }
  } finally {
    debugSpy.mockRestore();
    infoSpy.mockRestore();
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
});
