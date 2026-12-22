import { describe, expect, it, beforeEach, afterEach, vi } from 'vite-plus/test';

const stsConstructions = vi.hoisted(() => ({ count: 0 }));

vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(function STSClient(this: unknown) {
    stsConstructions.count++;
    return {
      // `send` must reject: an empty response takes a different arm than the fall-through under
      // test.
      send: () =>
        Promise.reject(
          new Error('AccessDenied: User is not authorized to perform sts:AssumeRole')
        ),
      destroy: () => {},
    };
  }),
  AssumeRoleCommand: vi.fn(function AssumeRoleCommand(this: unknown) {}),
  GetCallerIdentityCommand: vi.fn(function GetCallerIdentityCommand(this: unknown) {}),
}));

import {
  resetAwsClientDefaults,
  setAssumedRoleCredentials,
  setPreAssumeEnvCredentials,
} from '../../../src/utils/aws-client-defaults.js';
import { applyCallerIdentityCredentials } from '../../../src/utils/caller-credentials.js';
import {
  forwardAwsEnv as forwardAwsEnvInvoke,
  applyLambdaCredentialEnv,
  applyProfileCredentialsOverlay,
} from '../../../src/cli/commands/local-invoke.js';
import { forwardAwsEnv as forwardAwsEnvStartApi } from '../../../src/cli/commands/local-start-api.js';
import { forwardAwsEnv as forwardAwsEnvAgentCore } from '../../../src/cli/commands/local-invoke-agentcore.js';

const ROLE_AKID = 'ASIA-DEPLOY-ROLE-AKID';
const ROLE_SECRET = 'DEPLOY-ROLE-SECRET';
const ROLE_SESSION = 'DEPLOY-ROLE-SESSION-TOKEN';

const CALLER_AKID = 'AKIA-CALLER-AKID';
const CALLER_SECRET = 'CALLER-SECRET';

const CREDENTIAL_KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'];
/**
 * AWS_REGION is managed too: `forwardAwsEnv` copies it, so an ambient value would skew the region
 * assertion.
 */
const MANAGED_KEYS = [
  'AWS_PROFILE',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  ...CREDENTIAL_KEYS,
];

function simulateAssumedRole(caller: { accessKeyId: string; secretAccessKey: string } | undefined) {
  setPreAssumeEnvCredentials(caller);
  setAssumedRoleCredentials({
    accessKeyId: ROLE_AKID,
    secretAccessKey: ROLE_SECRET,
    sessionToken: ROLE_SESSION,
  });
  process.env['AWS_ACCESS_KEY_ID'] = ROLE_AKID;
  process.env['AWS_SECRET_ACCESS_KEY'] = ROLE_SECRET;
  process.env['AWS_SESSION_TOKEN'] = ROLE_SESSION;
}

describe('a --role-arn assumed role never reaches an emulated container (issue #3130)', () => {
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of MANAGED_KEYS) saved.set(key, process.env[key]);
    for (const key of MANAGED_KEYS) delete process.env[key];
    resetAwsClientDefaults();
  });

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
    resetAwsClientDefaults();
  });

  const forwarders: [string, (env: Record<string, string>) => void][] = [
    ['cdkd local invoke', forwardAwsEnvInvoke],
    ['cdkd local start-api', forwardAwsEnvStartApi],
    ['cdkd local invoke-agentcore', forwardAwsEnvAgentCore],
  ];

  for (const [command, forwardAwsEnv] of forwarders) {
    describe(command, () => {
      it('forwards the caller identity, not the role, with NO profile selected', () => {
        simulateAssumedRole({ accessKeyId: CALLER_AKID, secretAccessKey: CALLER_SECRET });
        const env: Record<string, string> = {};

        forwardAwsEnv(env);

        expect(env['AWS_ACCESS_KEY_ID']).toBe(CALLER_AKID);
        expect(env['AWS_ACCESS_KEY_ID']).not.toBe(ROLE_AKID);
        expect(env['AWS_SECRET_ACCESS_KEY']).toBe(CALLER_SECRET);
        expect(env['AWS_SESSION_TOKEN']).toBeUndefined();
      });

      it('does not gate the restore on AWS_PROFILE, and does not forward it either', () => {
        // AWS_PROFILE is set to catch skipping the restore when a profile looks selected, or
        // forwarding the variable.
        process.env['AWS_PROFILE'] = 'dev';
        simulateAssumedRole({ accessKeyId: CALLER_AKID, secretAccessKey: CALLER_SECRET });
        const env: Record<string, string> = {};

        forwardAwsEnv(env);

        expect(env['AWS_ACCESS_KEY_ID']).toBe(CALLER_AKID);
        expect(env['AWS_ACCESS_KEY_ID']).not.toBe(ROLE_AKID);
        expect(env['AWS_SECRET_ACCESS_KEY']).not.toBe(ROLE_SECRET);
        expect(env['AWS_SESSION_TOKEN']).toBeUndefined();
        expect(env['AWS_PROFILE'], 'AWS_PROFILE must not be forwarded').toBeUndefined();
      });

      it('STRIPS the triple when the caller had no static credentials (SSO / IMDS)', () => {
        simulateAssumedRole(undefined);
        const env: Record<string, string> = {};

        forwardAwsEnv(env);

        for (const key of CREDENTIAL_KEYS) {
          expect(env[key], `${key} must not be forwarded`).toBeUndefined();
        }
        expect(Object.values(env)).not.toContain(ROLE_AKID);
      });

      it('leaves a run with NO role assumed byte-identical', () => {
        process.env['AWS_ACCESS_KEY_ID'] = CALLER_AKID;
        process.env['AWS_SECRET_ACCESS_KEY'] = CALLER_SECRET;
        process.env['AWS_SESSION_TOKEN'] = 'CALLER-SESSION';
        const env: Record<string, string> = {};

        forwardAwsEnv(env);

        expect(env['AWS_ACCESS_KEY_ID']).toBe(CALLER_AKID);
        expect(env['AWS_SECRET_ACCESS_KEY']).toBe(CALLER_SECRET);
        expect(env['AWS_SESSION_TOKEN']).toBe('CALLER-SESSION');
      });
    });
  }

  it('lets the --profile overlay OUTRANK the restored caller identity', async () => {
    simulateAssumedRole({ accessKeyId: CALLER_AKID, secretAccessKey: CALLER_SECRET });
    const dockerEnv: Record<string, string> = {};

    await applyLambdaCredentialEnv(dockerEnv, {
      profileCredentials: {
        accessKeyId: 'AKIA-PROFILE',
        secretAccessKey: 'PROFILE-SECRET',
        sessionToken: 'PROFILE-SESSION',
      },
    });

    expect(dockerEnv['AWS_ACCESS_KEY_ID']).toBe('AKIA-PROFILE');
    expect(dockerEnv['AWS_SECRET_ACCESS_KEY']).toBe('PROFILE-SECRET');
    expect(dockerEnv['AWS_SESSION_TOKEN']).toBe('PROFILE-SESSION');
    expect(Object.values(dockerEnv)).not.toContain(ROLE_AKID);
    expect(Object.values(dockerEnv)).not.toContain(ROLE_SESSION);
  });

  it('leaves a legitimate --profile-only run (no role published) unchanged', async () => {
    process.env['AWS_ACCESS_KEY_ID'] = 'AKIA-SHELL';
    process.env['AWS_SECRET_ACCESS_KEY'] = 'SHELL-SECRET';
    const dockerEnv: Record<string, string> = {};

    await applyLambdaCredentialEnv(dockerEnv, {
      profileCredentials: { accessKeyId: 'AKIA-PROFILE', secretAccessKey: 'PROFILE-SECRET' },
      profileCredsFile: { containerPath: '/cdkd-aws/credentials', profileName: 'dev' },
    });

    expect(dockerEnv['AWS_ACCESS_KEY_ID']).toBe('AKIA-PROFILE');
    expect(dockerEnv['AWS_SECRET_ACCESS_KEY']).toBe('PROFILE-SECRET');
    expect(dockerEnv['AWS_SHARED_CREDENTIALS_FILE']).toBe('/cdkd-aws/credentials');
    expect(dockerEnv['AWS_PROFILE']).toBe('dev');
  });

  it('falls back to the CALLER, not the role, when --assume-role\'s STS hop fails', async () => {
    simulateAssumedRole({ accessKeyId: CALLER_AKID, secretAccessKey: CALLER_SECRET });
    const dockerEnv: Record<string, string> = {};
    const before = stsConstructions.count;

    await applyLambdaCredentialEnv(dockerEnv, {
      assumeRoleArn: 'arn:aws:iam::111122223333:role/FunctionExecutionRole',
      region: 'us-east-1',
    });

    // The STS call count is essential: the no-assume path yields an identical env and would pass.
    expect(
      stsConstructions.count - before,
      'the STS hop must have been attempted, or this is not the fall-through case'
    ).toBe(1);
    expect(dockerEnv['AWS_ACCESS_KEY_ID']).toBe(CALLER_AKID);
    expect(dockerEnv['AWS_ACCESS_KEY_ID']).not.toBe(ROLE_AKID);
    expect(dockerEnv['AWS_SECRET_ACCESS_KEY']).toBe(CALLER_SECRET);
    expect(Object.values(dockerEnv)).not.toContain(ROLE_SESSION);
  });

  it('STRIPS rather than falling back to the role when the STS hop fails and the caller had none', async () => {
    simulateAssumedRole(undefined);
    const dockerEnv: Record<string, string> = {};
    const before = stsConstructions.count;

    await applyLambdaCredentialEnv(dockerEnv, {
      assumeRoleArn: 'arn:aws:iam::111122223333:role/FunctionExecutionRole',
      region: 'us-east-1',
    });

    expect(
      stsConstructions.count - before,
      'the STS hop must have been attempted, or this is not the fall-through case'
    ).toBe(1);
    for (const key of CREDENTIAL_KEYS) {
      expect(dockerEnv[key], `${key} must not be forwarded`).toBeUndefined();
    }
    expect(Object.values(dockerEnv)).not.toContain(ROLE_AKID);
  });

  it('is a no-op on an env bag when no role was assumed', () => {
    const env: Record<string, string> = {
      AWS_ACCESS_KEY_ID: 'AKIA-UNTOUCHED',
      AWS_SECRET_ACCESS_KEY: 'UNTOUCHED-SECRET',
      AWS_SESSION_TOKEN: 'UNTOUCHED-SESSION',
      AWS_REGION: 'us-east-1',
    };

    applyCallerIdentityCredentials(env);

    expect(env).toEqual({
      AWS_ACCESS_KEY_ID: 'AKIA-UNTOUCHED',
      AWS_SECRET_ACCESS_KEY: 'UNTOUCHED-SECRET',
      AWS_SESSION_TOKEN: 'UNTOUCHED-SESSION',
      AWS_REGION: 'us-east-1',
    });
  });

  it('restores a caller session token when the caller genuinely had one', () => {
    setPreAssumeEnvCredentials({
      accessKeyId: CALLER_AKID,
      secretAccessKey: CALLER_SECRET,
      sessionToken: 'CALLER-SESSION',
    });
    setAssumedRoleCredentials({
      accessKeyId: ROLE_AKID,
      secretAccessKey: ROLE_SECRET,
      sessionToken: ROLE_SESSION,
    });
    const env: Record<string, string> = {
      AWS_ACCESS_KEY_ID: ROLE_AKID,
      AWS_SECRET_ACCESS_KEY: ROLE_SECRET,
      AWS_SESSION_TOKEN: ROLE_SESSION,
    };

    applyCallerIdentityCredentials(env);

    expect(env['AWS_ACCESS_KEY_ID']).toBe(CALLER_AKID);
    expect(env['AWS_SESSION_TOKEN']).toBe('CALLER-SESSION');
    expect(env['AWS_SESSION_TOKEN']).not.toBe(ROLE_SESSION);
  });

  it('keeps the region the forward copied', () => {
    process.env['AWS_REGION'] = 'ap-northeast-1';
    simulateAssumedRole(undefined);
    const env: Record<string, string> = {};

    forwardAwsEnvInvoke(env);

    expect(env['AWS_REGION']).toBe('ap-northeast-1');
    expect(env['AWS_ACCESS_KEY_ID']).toBeUndefined();
    applyProfileCredentialsOverlay(
      env,
      { accessKeyId: 'AKIA-PROFILE', secretAccessKey: 'PROFILE-SECRET' },
      false
    );
    expect(env['AWS_ACCESS_KEY_ID']).toBe('AKIA-PROFILE');
    expect(env['AWS_REGION']).toBe('ap-northeast-1');
  });
});
