import { describe, expect, it, beforeEach, afterEach } from 'vite-plus/test';
import { applyProfileCredentialsOverlay } from '../../../src/cli/commands/local-invoke.js';

describe('applyProfileCredentialsOverlay (issue #657)', () => {
  let originalSessionToken: string | undefined;

  beforeEach(() => {
    originalSessionToken = process.env['AWS_SESSION_TOKEN'];
  });

  afterEach(() => {
    if (originalSessionToken === undefined) {
      delete process.env['AWS_SESSION_TOKEN'];
    } else {
      process.env['AWS_SESSION_TOKEN'] = originalSessionToken;
    }
  });

  it('overlays profile creds (incl. sessionToken) onto dockerEnv when --profile set and no --assume-role', () => {
    const dockerEnv: Record<string, string> = {
      AWS_REGION: 'us-east-1',
      AWS_SESSION_TOKEN: 'stale-from-process-env',
    };
    const profileCreds = {
      accessKeyId: 'AKIA-SSO',
      secretAccessKey: 'SECRET-SSO',
      sessionToken: 'SESSION-FROM-PROFILE',
    };

    applyProfileCredentialsOverlay(dockerEnv, profileCreds, false);

    expect(dockerEnv['AWS_ACCESS_KEY_ID']).toBe('AKIA-SSO');
    expect(dockerEnv['AWS_SECRET_ACCESS_KEY']).toBe('SECRET-SSO');
    expect(dockerEnv['AWS_SESSION_TOKEN']).toBe('SESSION-FROM-PROFILE');
    expect(dockerEnv['AWS_REGION']).toBe('us-east-1');
  });

  it('strips inherited AWS_SESSION_TOKEN when profile resolves to long-lived creds (no sessionToken)', () => {
    const dockerEnv: Record<string, string> = {
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'AKIA-FORWARDED',
      AWS_SECRET_ACCESS_KEY: 'SECRET-FORWARDED',
      AWS_SESSION_TOKEN: 'INHERITED-FOREIGN-SESSION',
    };
    const profileCreds = {
      accessKeyId: 'AKIA-LONG',
      secretAccessKey: 'SECRET-LONG',
    };

    applyProfileCredentialsOverlay(dockerEnv, profileCreds, false);

    expect(dockerEnv['AWS_ACCESS_KEY_ID']).toBe('AKIA-LONG');
    expect(dockerEnv['AWS_SECRET_ACCESS_KEY']).toBe('SECRET-LONG');
    expect(dockerEnv).not.toHaveProperty('AWS_SESSION_TOKEN');
    expect(dockerEnv['AWS_REGION']).toBe('us-east-1');
  });

  it('preserves assume-role STS creds when --assume-role is active (overlay no-ops)', () => {
    const dockerEnv: Record<string, string> = {
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'AKIA-ASSUMED',
      AWS_SECRET_ACCESS_KEY: 'SECRET-ASSUMED',
      AWS_SESSION_TOKEN: 'SESSION-ASSUMED',
    };
    const profileCreds = {
      accessKeyId: 'AKIA-PROFILE-SHOULD-BE-IGNORED',
      secretAccessKey: 'SECRET-PROFILE-SHOULD-BE-IGNORED',
      sessionToken: 'SESSION-PROFILE-SHOULD-BE-IGNORED',
    };

    applyProfileCredentialsOverlay(dockerEnv, profileCreds, true);

    expect(dockerEnv['AWS_ACCESS_KEY_ID']).toBe('AKIA-ASSUMED');
    expect(dockerEnv['AWS_SECRET_ACCESS_KEY']).toBe('SECRET-ASSUMED');
    expect(dockerEnv['AWS_SESSION_TOKEN']).toBe('SESSION-ASSUMED');
  });

  it('no-ops when --profile is not set (regression guard: forwarded process.env wins)', () => {
    const dockerEnv: Record<string, string> = {
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'AKIA-FROM-PROCESS-ENV',
      AWS_SECRET_ACCESS_KEY: 'SECRET-FROM-PROCESS-ENV',
      AWS_SESSION_TOKEN: 'SESSION-FROM-PROCESS-ENV',
    };
    const before = { ...dockerEnv };

    applyProfileCredentialsOverlay(dockerEnv, undefined, false);

    expect(dockerEnv).toEqual(before);
  });
});
