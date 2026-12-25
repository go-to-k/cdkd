import { readFileSync } from 'node:fs';
import { NodeHttpHandler } from '@smithy/node-http-handler';

import { describe, expect, it, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  buildRunEcsTaskOptions,
  resolveSidecarCredentials,
  resolveTaskCredentialChannels,
} from '../../../src/cli/commands/local-run-task.js';
import {
  resetAwsClientDefaults,
  setAssumedRoleCredentials,
  setPreAssumeEnvCredentials,
} from '../../../src/utils/aws-client-defaults.js';

const PLAIN_HANDLER = { requestHandler: expect.any(NodeHttpHandler), logger: expect.anything() };

const hostChainMock = vi.hoisted(() => vi.fn());
vi.mock('cdk-local/internal', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveHostDefaultCredentials: hostChainMock,
}));

const credsProviderMock = vi.fn();
const stsDestroyMock = vi.fn();
const stsCtorMock = vi.fn();

vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn((config: unknown) => {
    stsCtorMock(config);
    return {
      config: { credentials: credsProviderMock },
      destroy: stsDestroyMock,
    };
  }),
}));

describe('resolveSidecarCredentials (issue #658)', () => {
  beforeEach(() => {
    hostChainMock.mockReset();
    credsProviderMock.mockReset();
    stsDestroyMock.mockReset();
    stsCtorMock.mockReset();
  });

  it('returns the assumed credentials verbatim when --assume-task-role is effective (assume wins over --profile)', async () => {
    const assumed = {
      accessKeyId: 'AKIA-ASSUMED',
      secretAccessKey: 'SECRET-ASSUMED',
      sessionToken: 'SESSION-ASSUMED',
    };
    const result = await resolveSidecarCredentials({ profile: 'my-sso' }, assumed);
    expect(result).toBe(assumed);
    expect(stsCtorMock).not.toHaveBeenCalled();
    expect(credsProviderMock).not.toHaveBeenCalled();
  });

  it('resolves --profile via the SDK default chain when --assume-task-role is NOT effective', async () => {
    credsProviderMock.mockResolvedValue({
      accessKeyId: 'AKIA-PROFILE',
      secretAccessKey: 'SECRET-PROFILE',
      sessionToken: 'SESSION-PROFILE',
    });
    const result = await resolveSidecarCredentials({ profile: 'my-sso' }, undefined);
    expect(result).toEqual({
      accessKeyId: 'AKIA-PROFILE',
      secretAccessKey: 'SECRET-PROFILE',
      sessionToken: 'SESSION-PROFILE',
    });
    expect(stsCtorMock).toHaveBeenCalledWith({ ...PLAIN_HANDLER, profile: 'my-sso' });
    expect(stsDestroyMock).toHaveBeenCalledOnce();
  });

  it('serves the host default chain when neither --profile nor --assume-task-role is set (go-to-k/cdkd#6129)', async () => {
    const chain = { accessKeyId: 'HOSTCHAINKEY00000000', secretAccessKey: 'host-chain-secret' };
    hostChainMock.mockResolvedValue(chain);
    const result = await resolveSidecarCredentials({}, undefined);
    expect(result).toBe(chain);
    expect(stsCtorMock).not.toHaveBeenCalled();
    expect(credsProviderMock).not.toHaveBeenCalled();
  });

  it('serves nothing when the host chain finds nothing', async () => {
    hostChainMock.mockResolvedValue(undefined);
    await expect(resolveSidecarCredentials({}, undefined)).resolves.toBeUndefined();
  });

  it('does not consult the default chain when --profile is given', async () => {
    credsProviderMock.mockResolvedValue({ accessKeyId: 'AKIA-PROFILE', secretAccessKey: 'S' });
    await resolveSidecarCredentials({ profile: 'my-sso' }, undefined);
    expect(hostChainMock).not.toHaveBeenCalled();
  });

  it('propagates resolveProfileCredentials errors (expired SSO etc.) — no silent fallback', async () => {
    credsProviderMock.mockRejectedValue(
      new Error('The SSO session associated with this profile has expired')
    );
    await expect(
      resolveSidecarCredentials({ profile: 'expired-sso' }, undefined)
    ).rejects.toThrow(/could not resolve the profile's credentials: Error; .*aws sso login --profile expired-sso/);
  });
});

const PROFILE_KEY = 'AKIAPROFILEOWNCHAIN00';
const TASK_ROLE_KEY = 'ASIAASSUMETASKROLE000';
const DEPLOY_ROLE_KEY = 'ASIACDKDDEPLOYROLE000';

describe('resolveTaskCredentialChannels: which identity reaches the mounted INI file (issue #3378)', () => {
  beforeEach(() => {
    credsProviderMock.mockReset();
    stsDestroyMock.mockReset();
    stsCtorMock.mockReset();
    resetAwsClientDefaults();
    // Publish a --role-arn deploy role, else there is nothing for ignoreAssumedRole to exclude and
    // that assertion is vacuous.
    setPreAssumeEnvCredentials({
      accessKeyId: 'AKIACALLERSTATICPAIR0',
      secretAccessKey: 'caller-secret',
    });
    setAssumedRoleCredentials({
      accessKeyId: DEPLOY_ROLE_KEY,
      secretAccessKey: 'deploy-role-secret',
      sessionToken: 'deploy-role-token',
    });
  });

  afterEach(() => {
    resetAwsClientDefaults();
  });

  it('writes NO file at all when --assume-task-role won, even though --profile is also set', async () => {
    const assumed = {
      accessKeyId: TASK_ROLE_KEY,
      secretAccessKey: 'task-role-secret',
      sessionToken: 'task-role-token',
    };
    const channels = await resolveTaskCredentialChannels({ profile: 'my-sso' }, assumed);

    expect(channels.profileCredsFile).toBeUndefined();
    expect(channels.sidecarCredentials).toBe(assumed);
    expect(stsCtorMock).not.toHaveBeenCalled();
  });

  it("writes the CALLER's own chain, and neither role's key, when the profile arm is the one that ran", async () => {
    credsProviderMock.mockResolvedValue({
      accessKeyId: PROFILE_KEY,
      secretAccessKey: 'profile-secret',
      sessionToken: 'profile-token',
    });

    const channels = await resolveTaskCredentialChannels({ profile: 'my-sso' }, undefined);
    const file = channels.profileCredsFile;
    expect(file, 'the profile arm must produce a file to mount').toBeDefined();
    try {
      const bytes = readFileSync(file!.hostPath, 'utf8');
      expect(bytes).toContain('[my-sso]');
      expect(bytes).toContain(`aws_access_key_id = ${PROFILE_KEY}`);
      expect(bytes).toContain('aws_session_token = profile-token');
      expect(bytes, 'cdkd --role-arn deploy role leaked into the container').not.toContain(
        DEPLOY_ROLE_KEY
      );
      expect(bytes, '--assume-task-role STS result leaked into the container').not.toContain(
        TASK_ROLE_KEY
      );
      const config = stsCtorMock.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(config).not.toHaveProperty('credentials');
      expect(config).toMatchObject({ profile: 'my-sso' });
    } finally {
      await file?.dispose();
    }
  });

  it('writes no file when no profile was named, whatever else is published', async () => {
    const channels = await resolveTaskCredentialChannels({}, undefined);
    expect(channels.profileCredsFile).toBeUndefined();
    expect(channels.sidecarCredentials).toBeUndefined();
  });
});

describe('buildRunEcsTaskOptions: the credentials file reaches the runner (issue go-to-k/cdkd#3394)', () => {
  const BASE = {
    cluster: 'cdkd-local',
    containerHost: '127.0.0.1',
    pull: true,
    keepRunning: false,
    detach: false,
  };
  const FILE = {
    hostPath: '/tmp/cdkd-profile-creds-abc/credentials',
    containerPath: '/cdkd-aws/credentials',
    profileName: 'my-sso',
    dispose: async () => {},
    release: () => {},
  };

  it('mounts the file the channels produced, with the three fields the runner needs', () => {
    const runOpts = buildRunEcsTaskOptions(BASE, {
      sidecarCredentials: { accessKeyId: 'AKIA-SIDECAR', secretAccessKey: 'S' },
      profileCredsFile: FILE,
    });
    expect(runOpts.profileCredentialsFile).toEqual({
      hostPath: FILE.hostPath,
      containerPath: FILE.containerPath,
      profileName: FILE.profileName,
    });
    expect(runOpts.profileCredentialsFile).not.toHaveProperty('dispose');
    expect(runOpts.taskCredentials).toEqual({
      accessKeyId: 'AKIA-SIDECAR',
      secretAccessKey: 'S',
    });
  });

  it('omits the mount entirely when the channels produced no file', () => {
    const runOpts = buildRunEcsTaskOptions(BASE, {
      sidecarCredentials: { accessKeyId: 'AKIA-ASSUMED', secretAccessKey: 'S' },
      profileCredsFile: undefined,
    });
    expect(runOpts.profileCredentialsFile).toBeUndefined();
    expect(runOpts).not.toHaveProperty('profileCredentialsFile');
    expect(runOpts.taskCredentials).toEqual({
      accessKeyId: 'AKIA-ASSUMED',
      secretAccessKey: 'S',
    });
  });

  it('threads the rest of the bag, so the wiring case is not the only thing pinned', () => {
    const runOpts = buildRunEcsTaskOptions(
      {
        ...BASE,
        pull: false,
        keepRunning: true,
        detach: true,
        platform: 'linux/arm64',
        region: 'eu-west-1',
        ecrRoleArn: 'arn:aws:iam::111122223333:role/Pull',
      },
      { sidecarCredentials: undefined, profileCredsFile: undefined },
      { envOverrides: { Web: { KEY: 'VALUE' } }, resolvedRoleArn: 'arn:aws:iam::111122223333:role/Task' }
    );
    expect(runOpts).toMatchObject({
      cluster: 'cdkd-local',
      containerHost: '127.0.0.1',
      skipPull: true,
      keepRunning: true,
      detach: true,
      platformOverride: 'linux/arm64',
      region: 'eu-west-1',
      ecrRoleArn: 'arn:aws:iam::111122223333:role/Pull',
      taskRoleArn: 'arn:aws:iam::111122223333:role/Task',
      envOverrides: { Web: { KEY: 'VALUE' } },
    });
    expect(buildRunEcsTaskOptions({ ...BASE, pull: true }, {
      sidecarCredentials: undefined,
      profileCredsFile: undefined,
    }).skipPull).toBe(false);
    expect(runOpts).not.toHaveProperty('taskCredentials');
  });
});
