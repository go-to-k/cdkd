/**
 * go-to-k/cdkd#8420: `local run-task --profile` in AWS Emulator mixed mode.
 *
 * Without `--aws-emulator`, `run-task --profile <p>` mounts a credentials file
 * and sets `AWS_PROFILE=<p>`, so app code calling `fromIni({ profile })` works.
 * Mixed mode wrote no file: a container keeping a `"real-aws"` exception got
 * the access-key triple only. The fix writes the caller's `--profile`
 * credentials to the file and mounts it only into a container whose env keys
 * are those same credentials. A container with no exception still gets no real
 * credential of any kind, and a container taking the task role assumed in real
 * AWS gets no file (its `AWS_PROFILE` would outrank its role keys).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  hostDefaults: vi.fn(),
  profileCreds: vi.fn(),
}));

vi.mock('cdk-local/internal', async () => {
  const actual = await vi.importActual<typeof import('cdk-local/internal')>('cdk-local/internal');
  return { ...actual, resolveHostDefaultCredentials: mocks.hostDefaults };
});

vi.mock('../../../src/cli/commands/local-start-api.js', () => ({
  resolveProfileCredentials: mocks.profileCreds,
}));

import { setActiveWorkloadAwsWiring, type WorkloadAwsWiring } from 'cdk-local/internal';
import {
  buildRunEcsTaskOptions,
  planTaskRoleCredentials,
  resolveTaskCredentialChannels,
} from '../../../src/cli/commands/local-run-task/credentials.js';
import { CONTAINER_AWS_CREDENTIALS_PATH } from '../../../src/cli/commands/local-profile-credentials-file.js';
import { buildDockerRunArgs } from '../../../src/local/ecs-task-runner/docker-run-args.js';
import type { ResolvedEcsContainer, ResolvedEcsTask } from '../../../src/local/ecs-task-resolver.js';
import type { ProfileCredentialsFile } from '../../../src/cli/commands/local-profile-credentials-file.js';

const CA_PATH = '/cdkd-aws/ca-bundle.pem';
const EMULATOR_KEYS = { accessKeyId: 'EMULATORKEY000000000', secretAccessKey: 'emulator-secret' };
const HOST_KEYS = { accessKeyId: 'HOSTCHAINKEYID000000', secretAccessKey: 'host-chain-secret' };
const PROFILE_KEYS = {
  accessKeyId: 'PROFILEKEYID00000000',
  secretAccessKey: 'profile-secret',
  sessionToken: 'profile-token',
};
const REAL_ROLE = {
  accessKeyId: 'real-role-key',
  secretAccessKey: 'real-role-secret',
  sessionToken: 'real-role-token',
};

function mixedWiring(): WorkloadAwsWiring {
  return {
    mode: 'forward',
    env: { AWS_ENDPOINT_URL: 'https://127.0.0.1:47297', AWS_CA_BUNDLE: CA_PATH },
    scrubEnvKeys: [],
    mounts: [],
    loopbackPorts: [9297, 47297],
    probeHealth: true,
    mixed: {
      realServices: ['SECRETS_MANAGER', 'STS'],
      emulatorEndpoint: { url: 'https://127.0.0.1:9297', hostname: '127.0.0.1', port: 9297, loopback: true },
      resignPort: 47297,
      resignEndpoint: 'https://127.0.0.1:47297',
      emulatorCredentials: EMULATOR_KEYS,
      region: 'us-east-1',
      resignConfigHostPath: '/tmp/cdkd-resign-test/resign.json',
      emulatorClientOverride: { endpoint: 'https://127.0.0.1:9297', credentials: EMULATOR_KEYS },
    },
    dispose: () => {},
  } as WorkloadAwsWiring;
}

const container = (name: string): ResolvedEcsContainer =>
  ({
    name,
    environment: { AWS_REGION: 'us-east-1' },
    secrets: [],
    portMappings: [],
    mountPoints: [],
    ulimits: [],
    links: [],
  }) as unknown as ResolvedEcsContainer;

/** `api` excepts STS (takes the task role when one is assumed), `web` excepts Secrets Manager only, `worker` nothing. */
const EXCEPTIONS = {
  api: { AWS_ENDPOINT_URL_STS: 'real-aws', AWS_ENDPOINT_URL_SECRETS_MANAGER: 'real-aws' },
  web: { AWS_ENDPOINT_URL_SECRETS_MANAGER: 'real-aws' },
};

function build(
  name: string,
  extra: Partial<Parameters<typeof buildDockerRunArgs>[0]> = {}
): ReturnType<typeof buildDockerRunArgs> {
  return buildDockerRunArgs({
    task: { family: 'fam', containers: [], volumes: [] } as unknown as ResolvedEcsTask,
    container: container(name),
    image: 'img',
    network: 'net',
    volumeByName: new Map(),
    secrets: [],
    containerHost: '127.0.0.1',
    region: 'us-east-1',
    roleArn: 'arn:aws:iam::000000000000:role/TaskRole',
    platformOverride: undefined,
    ...extra,
  } as Parameters<typeof buildDockerRunArgs>[0]);
}

/** Every env entry the container gets, from `-e` flags and the spawn env. */
function containerEnv(built: ReturnType<typeof buildDockerRunArgs>): Record<string, string> {
  const env: Record<string, string> = {};
  built.args.forEach((a, i) => {
    if (built.args[i - 1] !== '-e') return;
    const eq = a.indexOf('=');
    if (eq > 0) env[a.slice(0, eq)] = a.slice(eq + 1);
  });
  return { ...env, ...built.sensitiveEnv };
}

/**
 * The credentials-file mounts on the argv the runner really uses: under a
 * loopback endpoint (mixed mode's re-signing sidecar) that is
 * `forwarder.args`, the container joined to its forwarder, so both are read.
 */
function fileMounts(built: ReturnType<typeof buildDockerRunArgs>): string[] {
  const of = (argv: string[]): string[] =>
    argv.filter((a) => a.includes(CONTAINER_AWS_CREDENTIALS_PATH) && a.endsWith(':ro'));
  const direct = of(built.args);
  if (built.forwarder) expect(of(built.forwarder.args)).toEqual(direct);
  return direct;
}

const realSecrets = [
  HOST_KEYS.secretAccessKey,
  PROFILE_KEYS.secretAccessKey,
  PROFILE_KEYS.sessionToken,
  REAL_ROLE.secretAccessKey,
  REAL_ROLE.sessionToken,
];

const written: ProfileCredentialsFile[] = [];

beforeEach(() => {
  createdDirs.length = 0;
  mocks.hostDefaults.mockReset().mockResolvedValue(HOST_KEYS);
  mocks.profileCreds.mockReset().mockResolvedValue(PROFILE_KEYS);
  setActiveWorkloadAwsWiring(mixedWiring());
});

afterEach(async () => {
  setActiveWorkloadAwsWiring(undefined);
  for (const f of written.splice(0)) await f.dispose();
});

const createdDirs: string[] = [];

async function channelsFor(
  options: { profile?: string },
  assumed?: typeof REAL_ROLE,
  callerIdentityNeeded?: boolean
): ReturnType<typeof resolveTaskCredentialChannels> {
  const channels = await resolveTaskCredentialChannels(options, assumed, {
    taskId: 'cdkdunittask8420',
    onDirCreated: (hostPath) => createdDirs.push(hostPath),
    ...(callerIdentityNeeded !== undefined && { callerIdentityNeeded }),
  });
  if (channels.profileCredsFile) written.push(channels.profileCredsFile);
  return channels;
}

describe('resolveTaskCredentialChannels in mixed mode (go-to-k/cdkd#8420)', () => {
  it('--profile: writes the caller profile credentials (not the emulator keys) under [<profile>]', async () => {
    const channels = await channelsFor({ profile: 'dev' });
    expect(channels.sidecarCredentials).toEqual(EMULATOR_KEYS);
    expect(channels.mixedModeRealCredentials).toEqual(PROFILE_KEYS);
    const file = channels.profileCredsFile!;
    expect(file.profileName).toBe('dev');
    expect(file.containerPath).toBe(CONTAINER_AWS_CREDENTIALS_PATH);
    const ini = readFileSync(file.hostPath, 'utf8');
    expect(ini).toContain('[dev]');
    expect(ini).toContain(`aws_access_key_id = ${PROFILE_KEYS.accessKeyId}`);
    expect(ini).toContain(`aws_session_token = ${PROFILE_KEYS.sessionToken}`);
    expect(ini).not.toContain(EMULATOR_KEYS.secretAccessKey);
    // The command's signal-path bookkeeping reaches the writer in mixed mode
    // too: the task id names the directory, and its path is reported the
    // instant it exists.
    expect(path.basename(path.dirname(file.hostPath))).toContain('cdkdunittask8420');
    expect(createdDirs).toEqual([file.hostPath]);
  });

  it('--profile with a real task role: the file still holds the caller, never the role', async () => {
    const channels = await channelsFor({ profile: 'dev' }, REAL_ROLE);
    expect(channels.mixedModeRealTaskCredentials).toBe(REAL_ROLE);
    const ini = readFileSync(channels.profileCredsFile!.hostPath, 'utf8');
    expect(ini).toContain(PROFILE_KEYS.accessKeyId);
    expect(ini).not.toContain(REAL_ROLE.accessKeyId);
  });

  it('no file when no container takes the caller identity, or without --profile', async () => {
    const unneeded = await channelsFor({ profile: 'dev' }, REAL_ROLE, false);
    expect(unneeded.profileCredsFile).toBeUndefined();
    expect(mocks.profileCreds).not.toHaveBeenCalled();
    const noProfile = await channelsFor({});
    expect(noProfile.profileCredsFile).toBeUndefined();
    expect(noProfile.mixedModeRealCredentials).toEqual(HOST_KEYS);
  });

  it('reaches the runner options (the wiring the docker mount reads)', async () => {
    const channels = await channelsFor({ profile: 'dev' });
    const runOpts = buildRunEcsTaskOptions(
      {
        profile: 'dev',
        cluster: 'cdkd-local',
        containerHost: '127.0.0.1',
        pull: true,
        keepRunning: false,
        detach: false,
      } as Parameters<typeof buildRunEcsTaskOptions>[0],
      channels
    );
    expect(runOpts.profileCredentialsFile).toEqual({
      hostPath: channels.profileCredsFile!.hostPath,
      containerPath: CONTAINER_AWS_CREDENTIALS_PATH,
      profileName: 'dev',
    });
  });
});

describe('buildDockerRunArgs in mixed mode: the profile file per container (go-to-k/cdkd#8420)', () => {
  const FILE = {
    hostPath: '/tmp/cdkd-profile-test/credentials',
    containerPath: CONTAINER_AWS_CREDENTIALS_PATH,
    profileName: 'dev',
  };

  it('--profile: an excepting container gets the file and the same keys, but no AWS_PROFILE', () => {
    const opts = {
      envOverrides: EXCEPTIONS,
      mixedModeRealCredentials: PROFILE_KEYS,
      profileCredentialsFile: FILE,
    };
    for (const name of ['api', 'web']) {
      const built = build(name, opts);
      const env = containerEnv(built);
      expect(fileMounts(built)).toEqual([`${FILE.hostPath}:${FILE.containerPath}:ro`]);
      expect(env['AWS_SHARED_CREDENTIALS_FILE']).toBe(CONTAINER_AWS_CREDENTIALS_PATH);
      expect(env['AWS_ACCESS_KEY_ID']).toBe(PROFILE_KEYS.accessKeyId);
      // The JS SDK v3 skips env keys once AWS_PROFILE is set; the file may be
      // unreadable to the container user, so the env keys must stay in charge.
      expect(env['AWS_PROFILE']).toBeUndefined();
    }
  });

  it('--profile: a container keeping no exception gets no file, no AWS_PROFILE and no real key', () => {
    const built = build('worker', {
      envOverrides: EXCEPTIONS,
      mixedModeRealCredentials: PROFILE_KEYS,
      mixedModeRealTaskCredentials: REAL_ROLE,
      profileCredentialsFile: FILE,
    });
    const env = containerEnv(built);
    expect(fileMounts(built)).toEqual([]);
    expect(built.args.join(' ')).not.toContain(FILE.hostPath);
    expect(env['AWS_PROFILE']).toBeUndefined();
    expect(env['AWS_SHARED_CREDENTIALS_FILE']).toBeUndefined();
    expect(env['AWS_ACCESS_KEY_ID']).toBe(EMULATOR_KEYS.accessKeyId);
    for (const s of realSecrets) expect(Object.values(env)).not.toContain(s);
  });

  it('a real task role: the STS-excepting container gets the role keys and no file; the other excepting one gets the caller and the file', () => {
    const opts = {
      envOverrides: EXCEPTIONS,
      mixedModeRealCredentials: PROFILE_KEYS,
      mixedModeRealTaskCredentials: REAL_ROLE,
      profileCredentialsFile: FILE,
    };
    const api = build('api', opts);
    const apiEnv = containerEnv(api);
    expect(apiEnv['AWS_ACCESS_KEY_ID']).toBe(REAL_ROLE.accessKeyId);
    expect(fileMounts(api)).toEqual([]);
    expect(apiEnv['AWS_PROFILE']).toBeUndefined();
    expect(apiEnv['AWS_SHARED_CREDENTIALS_FILE']).toBeUndefined();
    const web = build('web', opts);
    const webEnv = containerEnv(web);
    expect(webEnv['AWS_ACCESS_KEY_ID']).toBe(PROFILE_KEYS.accessKeyId);
    expect(fileMounts(web)).toHaveLength(1);
    expect(webEnv['AWS_SHARED_CREDENTIALS_FILE']).toBe(CONTAINER_AWS_CREDENTIALS_PATH);
  });

  it('a refused or absent real task role: the STS-excepting container takes the caller and the file', () => {
    const api = build('api', {
      envOverrides: EXCEPTIONS,
      mixedModeRealCredentials: PROFILE_KEYS,
      profileCredentialsFile: FILE,
    });
    expect(containerEnv(api)['AWS_ACCESS_KEY_ID']).toBe(PROFILE_KEYS.accessKeyId);
    expect(fileMounts(api)).toHaveLength(1);
  });

  it('a task secret that overrides the exception: no file, no real key (judged after secrets)', () => {
    // The template excepts Secrets Manager; a task secret of the same name
    // points it back at the emulator, so the container keeps no exception.
    const built = buildDockerRunArgs({
      task: { family: 'fam', containers: [], volumes: [] } as unknown as ResolvedEcsTask,
      container: {
        ...container('svc'),
        environment: { AWS_REGION: 'us-east-1', AWS_ENDPOINT_URL_SECRETS_MANAGER: 'real-aws' },
      } as ResolvedEcsContainer,
      image: 'img',
      network: 'net',
      volumeByName: new Map(),
      secrets: [{ name: 'AWS_ENDPOINT_URL_SECRETS_MANAGER', value: 'https://127.0.0.1:9297' }],
      containerHost: '127.0.0.1',
      region: 'us-east-1',
      roleArn: 'arn:aws:iam::000000000000:role/TaskRole',
      platformOverride: undefined,
      mixedModeRealCredentials: PROFILE_KEYS,
      profileCredentialsFile: FILE,
    } as Parameters<typeof buildDockerRunArgs>[0]);
    const env = containerEnv(built);
    expect(fileMounts(built)).toEqual([]);
    expect(built.args.join(' ')).not.toContain(FILE.hostPath);
    expect(env['AWS_SHARED_CREDENTIALS_FILE']).toBeUndefined();
    expect(env['AWS_ACCESS_KEY_ID']).toBe(EMULATOR_KEYS.accessKeyId);
    for (const s of realSecrets) expect(Object.values(env)).not.toContain(s);
  });

  it('a task secret that makes the exception: the file and the caller keys (judged after secrets)', () => {
    const built = buildDockerRunArgs({
      task: { family: 'fam', containers: [], volumes: [] } as unknown as ResolvedEcsTask,
      container: container('svc'),
      image: 'img',
      network: 'net',
      volumeByName: new Map(),
      secrets: [{ name: 'AWS_ENDPOINT_URL_SECRETS_MANAGER', value: 'real-aws' }],
      containerHost: '127.0.0.1',
      region: 'us-east-1',
      roleArn: 'arn:aws:iam::000000000000:role/TaskRole',
      platformOverride: undefined,
      mixedModeRealCredentials: PROFILE_KEYS,
      profileCredentialsFile: FILE,
    } as Parameters<typeof buildDockerRunArgs>[0]);
    expect(fileMounts(built)).toHaveLength(1);
    expect(containerEnv(built)['AWS_ACCESS_KEY_ID']).toBe(PROFILE_KEYS.accessKeyId);
  });

  it('a secret that drops only the STS exception: the plan still resolves the caller, and the container gets it with the file', () => {
    // go-to-k/cdkd#8421 review: every container excepts STS before secrets,
    // so the plan skipped the caller; a secret then points `api`'s STS back
    // at the emulator while its Secrets Manager exception stays, leaving it
    // with neither the role nor the caller.
    const api = {
      ...container('api'),
      secrets: [{ name: 'AWS_ENDPOINT_URL_STS', valueFrom: 'arn:aws:ssm:us-east-1:000000000000:parameter/x' }],
    } as unknown as ResolvedEcsContainer;
    const onlyApi = { api: EXCEPTIONS.api };
    expect(planTaskRoleCredentials([api], onlyApi, true).callerIdentityNeeded).toBe(true);
    // Without such a secret the caller is still skipped (the role covers it).
    expect(planTaskRoleCredentials([container('api')], onlyApi, true).callerIdentityNeeded).toBe(
      false
    );
    const built = build('api', {
      envOverrides: { api: { AWS_ENDPOINT_URL_SECRETS_MANAGER: 'real-aws' } },
      secrets: [{ name: 'AWS_ENDPOINT_URL_STS', value: 'https://127.0.0.1:9297' }],
      mixedModeRealCredentials: PROFILE_KEYS,
      mixedModeRealTaskCredentials: REAL_ROLE,
      profileCredentialsFile: FILE,
    });
    const env = containerEnv(built);
    expect(env['AWS_ACCESS_KEY_ID']).toBe(PROFILE_KEYS.accessKeyId);
    expect(Object.values(env)).not.toContain(REAL_ROLE.secretAccessKey);
    expect(fileMounts(built)).toHaveLength(1);
  });

  it('without --profile: no file anywhere; the excepting container gets the host chain keys only', () => {
    const opts = { envOverrides: EXCEPTIONS, mixedModeRealCredentials: HOST_KEYS };
    const web = build('web', opts);
    expect(fileMounts(web)).toEqual([]);
    expect(containerEnv(web)['AWS_PROFILE']).toBeUndefined();
    expect(containerEnv(web)['AWS_ACCESS_KEY_ID']).toBe(HOST_KEYS.accessKeyId);
    const worker = build('worker', opts);
    expect(fileMounts(worker)).toEqual([]);
    for (const s of realSecrets) expect(Object.values(containerEnv(worker))).not.toContain(s);
  });
});
