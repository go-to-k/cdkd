import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import {
  resolveHostCredentialsForSigV4,
  sigv4NoCredentialsRefusal,
} from '../../../src/cli/commands/local-invoke-agentcore.js';
import {
  resetAwsClientDefaults,
  setAssumedRoleCredentials,
  setPreAssumeEnvCredentials,
} from '../../../src/utils/aws-client-defaults.js';
import { CdkdError } from '../../../src/utils/error-handler.js';

const CALLER_KEY = 'AKIACALLEROWNCREDS000';
const CALLER_SECRET = 'caller-secret';
const CALLER_TOKEN = 'caller-token';
const ROLE_KEY = 'ASIAASSUMEDROLECREDS0';
const ROLE_SECRET = 'role-secret';
const ROLE_TOKEN = 'role-token';

const OWNED_ENV = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_PROFILE',
] as const;

const NO_ASSUME_ROLE = {
  runtimeArn: 'arn:aws:bedrock-agentcore:us-east-1:111122223333:runtime/Agent',
  runtimeName: 'Agent',
} as never;

describe('resolveHostCredentialsForSigV4: the agent is signed for by its CALLER, never the --role-arn role', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of OWNED_ENV) saved[k] = process.env[k];
    resetAwsClientDefaults();
  });

  afterEach(() => {
    for (const k of OWNED_ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetAwsClientDefaults();
  });

  function simulateAssumedRole(): void {
    setPreAssumeEnvCredentials({
      accessKeyId: CALLER_KEY,
      secretAccessKey: CALLER_SECRET,
      sessionToken: CALLER_TOKEN,
    });
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: ROLE_SECRET,
      sessionToken: ROLE_TOKEN,
    });
    process.env['AWS_ACCESS_KEY_ID'] = ROLE_KEY;
    process.env['AWS_SECRET_ACCESS_KEY'] = ROLE_SECRET;
    process.env['AWS_SESSION_TOKEN'] = ROLE_TOKEN;
  }

  it('signs as the CALLER after --role-arn overwrote the environment with the role', async () => {
    simulateAssumedRole();
    delete process.env['AWS_PROFILE'];

    const creds = await resolveHostCredentialsForSigV4(
      {} as never,
      NO_ASSUME_ROLE,
      undefined,
      'us-east-1'
    );

    // Assert the literal key: a process.env read also yields a well-formed bag, carrying ROLE_KEY.
    expect(creds.accessKeyId).toBe(CALLER_KEY);
    expect(creds.secretAccessKey).toBe(CALLER_SECRET);
    expect(creds.sessionToken).toBe(CALLER_TOKEN);
    expect(creds.accessKeyId).not.toBe(ROLE_KEY);
  });

  it('carries the caller session token only when the caller actually had one', async () => {
    setPreAssumeEnvCredentials({ accessKeyId: CALLER_KEY, secretAccessKey: CALLER_SECRET });
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: ROLE_SECRET,
      sessionToken: ROLE_TOKEN,
    });
    process.env['AWS_ACCESS_KEY_ID'] = ROLE_KEY;
    process.env['AWS_SECRET_ACCESS_KEY'] = ROLE_SECRET;
    process.env['AWS_SESSION_TOKEN'] = ROLE_TOKEN;
    delete process.env['AWS_PROFILE'];

    const creds = await resolveHostCredentialsForSigV4(
      {} as never,
      NO_ASSUME_ROLE,
      undefined,
      'us-east-1'
    );

    expect(creds.accessKeyId).toBe(CALLER_KEY);
    expect(creds.sessionToken).toBeUndefined();
  });

  it('REFUSES rather than falling back to the role when the caller had no static credentials', async () => {
    setAssumedRoleCredentials({
      accessKeyId: ROLE_KEY,
      secretAccessKey: ROLE_SECRET,
      sessionToken: ROLE_TOKEN,
    });
    process.env['AWS_ACCESS_KEY_ID'] = ROLE_KEY;
    process.env['AWS_SECRET_ACCESS_KEY'] = ROLE_SECRET;
    process.env['AWS_SESSION_TOKEN'] = ROLE_TOKEN;
    delete process.env['AWS_PROFILE'];

    const err = await resolveHostCredentialsForSigV4(
      {} as never,
      NO_ASSUME_ROLE,
      undefined,
      'us-east-1'
    ).then(
      (creds) => creds,
      (e: unknown) => e
    );

    expect(err, 'expected a refusal, not credentials').toBeInstanceOf(CdkdError);
    expect((err as CdkdError).code).toBe('LOCAL_INVOKE_AGENTCORE_SIGV4_NO_CREDENTIALS');
    expect((err as CdkdError).message).not.toContain(ROLE_KEY);

    const message = (err as CdkdError).message;
    expect(message, 'must name the flag whose credentials it declines').toContain('--role-arn');
    expect(message, 'must say the variable is already set, and by whom').toMatch(
      /AWS_ACCESS_KEY_ID is set in this process, but cdkd set it/
    );
    expect(message).toContain('before running cdkd');
    expect(message).toContain('--profile');
    expect(message).toContain('--assume-role');
    expect(
      message.indexOf('--assume-role'),
      'the role-assuming remedies must come before the export-a-key-pair one'
    ).toBeLessThan(message.indexOf('AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY'));
    expect(message, 'the chain list must cover an exported profile too').toContain(
      'a profile you exported'
    );
  });

  it('keeps the PLAIN refusal when no role was assumed, so the exclusion is not claimed falsely', async () => {
    delete process.env['AWS_ACCESS_KEY_ID'];
    delete process.env['AWS_SECRET_ACCESS_KEY'];
    delete process.env['AWS_SESSION_TOKEN'];
    delete process.env['AWS_PROFILE'];

    const err = await resolveHostCredentialsForSigV4(
      {} as never,
      NO_ASSUME_ROLE,
      undefined,
      'us-east-1'
    ).then(
      (creds) => creds,
      (e: unknown) => e
    );

    expect(err, 'expected a refusal, not credentials').toBeInstanceOf(CdkdError);
    const message = (err as CdkdError).message;
    expect(message).toContain('no AWS credentials available to sign the request.');
    expect(message, 'must not blame a role that was never assumed').not.toContain('--role-arn');
    expect(message).toContain('--profile');
    expect(message.indexOf('AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY')).toBeLessThan(
      message.indexOf('--profile')
    );
  });

  it('drops the --profile remedy when a --profile was already passed, in BOTH branches', () => {
    for (const assumedRolePublished of [true, false]) {
      const passed = sigv4NoCredentialsRefusal({
        assumedRolePublished,
        profileAlreadyPassed: true,
      }).message;
      expect(
        passed,
        `must not suggest the flag the user already passed (assumedRolePublished=${assumedRolePublished})`
      ).not.toContain('--profile');
      expect(passed, 'the other two remedies still apply').toContain('--assume-role');
      expect(passed).toContain("--assume-role '<arn>'");
      expect(passed).toContain('AWS_ACCESS_KEY_ID');

      const notPassed = sigv4NoCredentialsRefusal({
        assumedRolePublished,
        profileAlreadyPassed: false,
      }).message;
      expect(notPassed).toContain("pass --profile '<name>'");
    }
  });

  it('is a no-op path when no role was assumed: the caller IS the environment', async () => {
    process.env['AWS_ACCESS_KEY_ID'] = CALLER_KEY;
    process.env['AWS_SECRET_ACCESS_KEY'] = CALLER_SECRET;
    delete process.env['AWS_SESSION_TOKEN'];
    delete process.env['AWS_PROFILE'];

    const creds = await resolveHostCredentialsForSigV4(
      {} as never,
      NO_ASSUME_ROLE,
      undefined,
      'us-east-1'
    );

    expect(creds.accessKeyId).toBe(CALLER_KEY);
    expect(creds.secretAccessKey).toBe(CALLER_SECRET);
  });
});
