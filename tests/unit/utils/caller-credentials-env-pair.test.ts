import { describe, expect, it } from 'vite-plus/test';

import { readEnvCredentials } from '../../../src/utils/caller-credentials.js';

const AKID = 'AKIACALLEROWNCREDS000';
const SECRET = 'caller-secret';
const TOKEN = 'caller-token';

describe('readEnvCredentials: an access key without its secret is not an identity', () => {
  it('returns the pair when both halves are present', () => {
    expect(readEnvCredentials({ AWS_ACCESS_KEY_ID: AKID, AWS_SECRET_ACCESS_KEY: SECRET })).toEqual({
      accessKeyId: AKID,
      secretAccessKey: SECRET,
    });
  });

  it('carries the session token when there is one, and omits the key when there is not', () => {
    expect(
      readEnvCredentials({
        AWS_ACCESS_KEY_ID: AKID,
        AWS_SECRET_ACCESS_KEY: SECRET,
        AWS_SESSION_TOKEN: TOKEN,
      })
    ).toEqual({ accessKeyId: AKID, secretAccessKey: SECRET, sessionToken: TOKEN });

    expect(
      readEnvCredentials({ AWS_ACCESS_KEY_ID: AKID, AWS_SECRET_ACCESS_KEY: SECRET })
    ).not.toHaveProperty('sessionToken');
  });

  it('REFUSES an access key id with no secret', () => {
    expect(readEnvCredentials({ AWS_ACCESS_KEY_ID: AKID })).toBeUndefined();
  });

  it('REFUSES a secret with no access key id', () => {
    expect(readEnvCredentials({ AWS_SECRET_ACCESS_KEY: SECRET })).toBeUndefined();
  });

  it('treats an EMPTY value as absent, not as a supplied half', () => {
    expect(
      readEnvCredentials({ AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: SECRET })
    ).toBeUndefined();
    expect(
      readEnvCredentials({ AWS_ACCESS_KEY_ID: AKID, AWS_SECRET_ACCESS_KEY: '' })
    ).toBeUndefined();
  });

  it('returns undefined for an environment carrying neither half', () => {
    expect(readEnvCredentials({})).toBeUndefined();
    expect(readEnvCredentials({ AWS_PROFILE: 'dev' })).toBeUndefined();
  });
});
