import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { STSClient } from '@aws-sdk/client-sts';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import {
  awsClientDefaults,
  resetAwsClientDefaults,
  setAssumedRoleCredentials,
  setPreAssumeEnvCredentials,
  getAssumedRoleCredentials,
  PROXY_ENV_VARS,
} from '../../../src/utils/aws-client-defaults.ts';

const PLAIN_HANDLER = {
  requestHandler: expect.any(NodeHttpHandler),
  logger: expect.any(Object),
};
import { AwsClients } from '../../../src/utils/aws-clients.ts';

/** Drive the real SDK, not a mock: the subject is its credential precedence. */
const PROFILE_KEY = 'AKIAPROFILEBASECREDS0';
const ROLE_KEY = 'ASIAASSUMEDROLECREDS0';
const SITE_KEY = 'ASIASITESUPPLIEDCREDS';
// 21 characters on purpose: `git-secrets` blocks a commit containing a 20-character AWS access key
// id.
const CALLER_KEY = 'AKIACALLEROWNCREDS000';

const PROFILE_NAME = 'ci';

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
  // Cleared so no other credential chain link can answer and pass a case for the wrong reason.
  'AWS_EC2_METADATA_DISABLED',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ROLE_ARN',
  ...PROXY_ENV_VARS,
] as const;

const scratch: string[] = [];
let saved: Record<string, string | undefined>;

function awsHomeWithProfile(): void {
  const home = mkdtempSync(join(tmpdir(), 'cdkd-assumed-role-'));
  scratch.push(home);
  mkdirSync(join(home, '.aws'), { recursive: true });
  writeFileSync(join(home, '.aws', 'config'), `[profile ${PROFILE_NAME}]\nregion = eu-west-1\n`);
  writeFileSync(
    join(home, '.aws', 'credentials'),
    `[${PROFILE_NAME}]\naws_access_key_id = ${PROFILE_KEY}\naws_secret_access_key = profilesecret\n`
  );
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
}

function awsHomeWithDefaultProfileOnly(): void {
  const home = mkdtempSync(join(tmpdir(), 'cdkd-assumed-role-default-'));
  scratch.push(home);
  mkdirSync(join(home, '.aws'), { recursive: true });
  writeFileSync(join(home, '.aws', 'config'), '[default]\nregion = eu-west-1\n');
  writeFileSync(
    join(home, '.aws', 'credentials'),
    `[default]\naws_access_key_id = ${CALLER_KEY}\naws_secret_access_key = callersecret\n`
  );
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
}

/** Pair with `AWS_EC2_METADATA_DISABLED` so the chain never reaches the network. */
function awsHomeWithNoCredentialsAnywhere(): void {
  const home = mkdtempSync(join(tmpdir(), 'cdkd-assumed-role-empty-'));
  scratch.push(home);
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
}

/**
 * Must mirror `applyRoleArnIfSet`: snapshot the caller's triple, overwrite `AWS_*` with the
 * role's, publish the role.
 */
function publishRoleOverCaller(
  caller: { accessKeyId: string; withoutSessionToken?: boolean } | undefined
): void {
  setPreAssumeEnvCredentials(
    caller
      ? {
          accessKeyId: caller.accessKeyId,
          secretAccessKey: 'callersecret',
          ...(caller.withoutSessionToken !== true && { sessionToken: 'callertoken' }),
        }
      : undefined
  );
  process.env['AWS_ACCESS_KEY_ID'] = ROLE_KEY;
  process.env['AWS_SECRET_ACCESS_KEY'] = 'assumedsecret';
  process.env['AWS_SESSION_TOKEN'] = 'assumedtoken';
  setAssumedRoleCredentials({
    accessKeyId: ROLE_KEY,
    secretAccessKey: 'assumedsecret',
    sessionToken: 'assumedtoken',
  });
}

async function resolveOptedOutIdentity(
  options: { profile?: string } = {}
): Promise<string | undefined> {
  const client = new STSClient({
    ...awsClientDefaults({ ...options, ignoreAssumedRole: true }),
    region: 'us-east-1',
    ...(options.profile !== undefined && { profile: options.profile }),
  });
  try {
    return (await client.config.credentials()).accessKeyId;
  } finally {
    client.destroy();
  }
}

async function resolveIdentityForClientWithProfile(): Promise<string | undefined> {
  const client = new STSClient({
    ...awsClientDefaults({ profile: PROFILE_NAME }),
    region: 'us-east-1',
    profile: PROFILE_NAME,
  });
  try {
    const resolved = await client.config.credentials();
    return resolved.accessKeyId;
  } finally {
    client.destroy();
  }
}

beforeEach(() => {
  saved = Object.fromEntries(AWS_ENV.map((n) => [n, process.env[n]]));
  for (const n of AWS_ENV) delete process.env[n];
  resetAwsClientDefaults();
  awsHomeWithProfile();
});

afterEach(() => {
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

describe('the defect: credential env vars are inert while a profile is selected', () => {
  it('resolves the PROFILE key even with the full AWS_* credential triple exported', async () => {
    process.env['AWS_ACCESS_KEY_ID'] = ROLE_KEY;
    process.env['AWS_SECRET_ACCESS_KEY'] = 'assumedsecret';
    process.env['AWS_SESSION_TOKEN'] = 'assumedtoken';
    process.env['AWS_PROFILE'] = PROFILE_NAME;

    const resolved = await defaultProvider()();

    expect(resolved.accessKeyId).toBe(PROFILE_KEY);
    expect(resolved.accessKeyId).not.toBe(ROLE_KEY);
  });

  it('resolves the PROFILE key when the profile arrives as a client-config key instead', async () => {
    process.env['AWS_ACCESS_KEY_ID'] = ROLE_KEY;
    process.env['AWS_SECRET_ACCESS_KEY'] = 'assumedsecret';
    process.env['AWS_SESSION_TOKEN'] = 'assumedtoken';

    expect(await resolveIdentityForClientWithProfile()).toBe(PROFILE_KEY);
  });
});

describe('the fix: published assumed-role credentials beat a profile on the same client', () => {
  it('resolves the ROLE key for a client that also carries `profile`', async () => {
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
    });

    expect(await resolveIdentityForClientWithProfile()).toBe(ROLE_KEY);
  });

  it('resolves the ROLE key with no profile anywhere — the credentials channel alone suffices', async () => {
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
    });

    const client = new STSClient({ ...awsClientDefaults(), region: 'us-east-1' });
    try {
      expect((await client.config.credentials()).accessKeyId).toBe(ROLE_KEY);
    } finally {
      client.destroy();
    }
  });

  it('leaves `--profile` alone unaffected — no role, and the PROFILE key still wins', async () => {
    expect(getAssumedRoleCredentials()).toBeUndefined();

    expect(await resolveIdentityForClientWithProfile()).toBe(PROFILE_KEY);
  });

  it('reaches a client built through AwsClients, which is how most of cdkd builds one', async () => {
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
    });
    const clients = new AwsClients({ region: 'us-east-1', profile: PROFILE_NAME });
    try {
      expect((await clients.sts.config.credentials()).accessKeyId).toBe(ROLE_KEY);
      const derived = clients.withRegion('eu-west-1');
      try {
        expect((await derived.sts.config.credentials()).accessKeyId).toBe(ROLE_KEY);
      } finally {
        derived.destroy();
      }
    } finally {
      clients.destroy();
    }
  });

  it('resolves the ROLE key behind a proxy too, with `profile` on the same client', async () => {
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
    });

    expect(await resolveIdentityForClientWithProfile()).toBe(ROLE_KEY);
  });

  it('YIELDS to the profile when the caller asks with `ignoreAssumedRole`', async () => {
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
    });

    const client = new STSClient({
      ...awsClientDefaults({ profile: PROFILE_NAME, ignoreAssumedRole: true }),
      region: 'us-east-1',
      profile: PROFILE_NAME,
    });
    try {
      expect((await client.config.credentials()).accessKeyId).toBe(PROFILE_KEY);
    } finally {
      client.destroy();
    }
  });

  it('YIELDS to the profile behind a proxy too — both arms honour the opt-out', async () => {
    // The proxied arm has `credentials` with or without the opt-out, so resolve the identity
    // rather than check the key.
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
    });

    const client = new STSClient({
      ...awsClientDefaults({ profile: PROFILE_NAME, ignoreAssumedRole: true }),
      region: 'us-east-1',
      profile: PROFILE_NAME,
    });
    try {
      expect((await client.config.credentials()).accessKeyId).toBe(PROFILE_KEY);
    } finally {
      client.destroy();
    }
  });

  it("keeps a SITE's own explicit credentials winning, because defaults are spread FIRST", async () => {
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
    });

    const client = new STSClient({
      ...awsClientDefaults({ profile: PROFILE_NAME }),
      region: 'us-east-1',
      credentials: {
        accessKeyId: SITE_KEY,
        secretAccessKey: 'sitesecret',
        sessionToken: 'sitetoken',
      },
    });
    try {
      expect((await client.config.credentials()).accessKeyId).toBe(SITE_KEY);
    } finally {
      client.destroy();
    }
  });
});

describe('`ignoreAssumedRole` resolves the CALLER, in all three shapes', () => {
  it('shape 1 — a profile is selected: the profile answers, over a role-bearing env', async () => {
    awsHomeWithProfile();
    publishRoleOverCaller(undefined);
    process.env['AWS_PROFILE'] = PROFILE_NAME;

    expect(await resolveOptedOutIdentity()).toBe(PROFILE_KEY);
  });

  it('shape 1 — the profile arriving as a client-config key only', async () => {
    awsHomeWithProfile();
    publishRoleOverCaller(undefined);

    expect(await resolveOptedOutIdentity({ profile: PROFILE_NAME })).toBe(PROFILE_KEY);
  });

  it('shape 2 — no profile, caller HAD a static triple: the pre-assume snapshot answers', async () => {
    publishRoleOverCaller({ accessKeyId: CALLER_KEY });

    expect(awsClientDefaults({ ignoreAssumedRole: true }).credentials).toEqual({
      accessKeyId: CALLER_KEY,
      secretAccessKey: 'callersecret',
      sessionToken: 'callertoken',
    });
    expect(await resolveOptedOutIdentity()).toBe(CALLER_KEY);
  });

  it('shape 3 — no profile, no static triple: the caller chain answers with its env link EXCLUDED', async () => {
    awsHomeWithDefaultProfileOnly();
    publishRoleOverCaller(undefined);

    expect(await resolveOptedOutIdentity()).toBe(CALLER_KEY);
  });

  it('shape 3 behind a proxy — the proxied arm subtracts the env link too', async () => {
    awsHomeWithDefaultProfileOnly();
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    publishRoleOverCaller(undefined);

    expect(awsClientDefaults({ ignoreAssumedRole: true }).requestHandler).toBeDefined();
    expect(await resolveOptedOutIdentity()).toBe(CALLER_KEY);
  });

  it('shape 2 behind a proxy — the snapshot answers there as well', async () => {
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    publishRoleOverCaller({ accessKeyId: CALLER_KEY });

    expect(awsClientDefaults({ ignoreAssumedRole: true }).requestHandler).toBeDefined();
    expect(await resolveOptedOutIdentity()).toBe(CALLER_KEY);
  });

  it('shape 2 for a LONG-LIVED IAM user — no `sessionToken` key is invented', async () => {
    publishRoleOverCaller({ accessKeyId: CALLER_KEY, withoutSessionToken: true });

    const defaults = awsClientDefaults({ ignoreAssumedRole: true });
    expect(defaults.credentials).toEqual({
      accessKeyId: CALLER_KEY,
      secretAccessKey: 'callersecret',
    });
    expect(defaults.credentials).not.toHaveProperty('sessionToken');
    expect(await resolveOptedOutIdentity()).toBe(CALLER_KEY);
  });

  it("treats an EMPTY `profile` as no profile, not as shape 1", async () => {
    publishRoleOverCaller({ accessKeyId: CALLER_KEY });

    expect(await resolveOptedOutIdentity({ profile: '' })).toBe(CALLER_KEY);
  });

  it('shape 1 behind a proxy, with the role-bearing env triple present', async () => {
    awsHomeWithProfile();
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    publishRoleOverCaller(undefined);
    process.env['AWS_PROFILE'] = PROFILE_NAME;

    const defaults = awsClientDefaults({ ignoreAssumedRole: true });
    expect(defaults.requestHandler).toBeDefined();
    expect(await resolveOptedOutIdentity()).toBe(PROFILE_KEY);
  });

  it('shape 3 with NO caller identity at all — REFUSES rather than inheriting the role', async () => {
    // Assert the chain's own message: a bare `toThrow()` would also pass on the suite's network
    // fence.
    awsHomeWithNoCredentialsAnywhere();
    process.env['AWS_EC2_METADATA_DISABLED'] = 'true';
    publishRoleOverCaller(undefined);

    await expect(resolveOptedOutIdentity()).rejects.toThrow(
      /Could not load credentials from any providers/
    );
  });

  it('leaves the NO-ROLE path alone: the opt-out injects nothing before a role is published', () => {
    expect(getAssumedRoleCredentials()).toBeUndefined();

    expect(awsClientDefaults({ ignoreAssumedRole: true })).toEqual(PLAIN_HANDLER);
  });

  it('does not disturb a client that did NOT opt out — it still runs as the role', () => {
    publishRoleOverCaller({ accessKeyId: CALLER_KEY });

    expect(awsClientDefaults()).toMatchObject({ credentials: { accessKeyId: ROLE_KEY } });
  });
});

describe('the shape awsClientDefaults returns', () => {
  it('carries no credentials when no role was assumed and no proxy is configured', () => {
    expect(awsClientDefaults({ profile: PROFILE_NAME })).toEqual(PLAIN_HANDLER);
  });

  it('carries the static credential bag on the unproxied path once a role is assumed', () => {
    const expiration = new Date('2026-01-01T00:00:00Z');
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
      expiration,
    });

    expect(awsClientDefaults({ profile: PROFILE_NAME })).toEqual({
      ...PLAIN_HANDLER,
      credentials: {
        accessKeyId: ROLE_KEY,
        secretAccessKey: 'assumedsecret',
        sessionToken: 'assumedtoken',
        expiration,
      },
    });
  });

  it('keeps the proxy requestHandler and injects NO chain when a role is assumed', () => {
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
    });

    const defaults = awsClientDefaults({ profile: PROFILE_NAME });

    expect(defaults.requestHandler).toBeDefined();
    expect(typeof defaults.credentials).toBe('object');
    expect(defaults.credentials).toMatchObject({ accessKeyId: ROLE_KEY });
  });

  it('still refuses a whitespace-only proxy variable after a role is assumed', () => {
    process.env['HTTPS_PROXY'] = '   ';
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
    });

    expect(() => awsClientDefaults()).toThrow(/HTTPS_PROXY is set to whitespace only/);
  });

  it('REFUSES a second publish, so "monotonic" is enforced rather than asserted', () => {
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
    });

    expect(() =>
      setAssumedRoleCredentials({
        accessKeyId: SITE_KEY,
        secretAccessKey: 'othersecret',
        sessionToken: 'othertoken',
      })
    ).toThrow(/already been published/);

    expect(getAssumedRoleCredentials()?.accessKeyId).toBe(ROLE_KEY);
  });

  it('COPIES the bag on publish, so the caller cannot rewrite every client after the fact', () => {
    const mutable = {
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
    };
    setAssumedRoleCredentials(mutable);

    mutable.accessKeyId = SITE_KEY;

    expect(getAssumedRoleCredentials()?.accessKeyId).toBe(ROLE_KEY);
    expect(awsClientDefaults()).toMatchObject({ credentials: { accessKeyId: ROLE_KEY } });
  });

  it('is cleared by resetAwsClientDefaults, so a role cannot leak between tests', () => {
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: 'assumedsecret',
      sessionToken: 'assumedtoken',
    });
    resetAwsClientDefaults();

    expect(getAssumedRoleCredentials()).toBeUndefined();
    expect(awsClientDefaults()).toEqual(PLAIN_HANDLER);
  });
});
