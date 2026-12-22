import { describe, expect, it } from 'vite-plus/test';

import {
  resetAwsClientDefaults,
  setAssumedRoleCredentials,
  setPreAssumeEnvCredentials,
} from '../../../src/utils/aws-client-defaults.js';
import {
  applyCallerIdentityCredentials,
  AWS_CREDENTIAL_ENV_KEYS,
} from '../../../src/utils/caller-credentials.js';
import { SENSITIVE_ENV_KEYS } from '../../../src/local/docker-runner.js';

describe('AWS_CREDENTIAL_ENV_KEYS cannot be widened without its readers agreeing', () => {
  it('is exactly the static-credential triple', () => {
    expect([...AWS_CREDENTIAL_ENV_KEYS]).toEqual([
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
    ]);
  });

  it('is a SUBSET of the keys kept off the docker argv', () => {
    const leaked = [...AWS_CREDENTIAL_ENV_KEYS].filter((k) => !SENSITIVE_ENV_KEYS.has(k));
    expect(
      leaked,
      'every key forwarded into a container must also be masked off the `docker run` argv ' +
        '(`SENSITIVE_ENV_KEYS` in `src/local/docker-runner.ts`) — otherwise its value is ' +
        'readable from /proc/<pid>/cmdline by any local user'
    ).toEqual([]);
  });

  it('has every key both STRIPPED and RESTORED, so no key is corrected on only one path', () => {
    const ROLE = 'ASIA-ROLE-AKID';
    try {
      setPreAssumeEnvCredentials(undefined);
      setAssumedRoleCredentials({ accessKeyId: ROLE, secretAccessKey: 's', sessionToken: 't' });
      const stripped: Record<string, string> = {};
      for (const key of AWS_CREDENTIAL_ENV_KEYS) stripped[key] = `ROLE-${key}`;
      stripped['AWS_REGION'] = 'us-east-1';
      applyCallerIdentityCredentials(stripped);
      expect(Object.keys(stripped), 'the strip arm must remove every key in the population').toEqual(
        ['AWS_REGION']
      );

      resetAwsClientDefaults();
      setPreAssumeEnvCredentials({
        accessKeyId: 'AKIA-CALLER',
        secretAccessKey: 'caller-secret',
        sessionToken: 'caller-token',
      });
      setAssumedRoleCredentials({ accessKeyId: ROLE, secretAccessKey: 's', sessionToken: 't' });
      const restored: Record<string, string> = {};
      for (const key of AWS_CREDENTIAL_ENV_KEYS) restored[key] = `ROLE-${key}`;
      applyCallerIdentityCredentials(restored);
      const uncorrected = [...AWS_CREDENTIAL_ENV_KEYS].filter((k) =>
        (restored[k] ?? '').startsWith('ROLE-')
      );
      expect(
        uncorrected,
        "these keys keep the assumed role's value after the restore — add them to " +
          '`applyCallerIdentityCredentials`, which names its restored keys one by one'
      ).toEqual([]);
    } finally {
      resetAwsClientDefaults();
    }
  });
});
