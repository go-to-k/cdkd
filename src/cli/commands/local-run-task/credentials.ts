import { getActiveWorkloadAwsWiring, resolveHostDefaultCredentials } from 'cdk-local/internal';
import { resolveProfileCredentials } from '../local-start-api.js';
import {
  writeProfileCredentialsFile,
  type ProfileCredentialsFile,
} from '../local-profile-credentials-file.js';
import type { RunEcsTaskOptions } from '../../../local/ecs-task-runner.js';
import { previewContainerEnv } from '../../../local/ecs-task-runner/docker-run-args.js';
import type { ResolvedEcsContainer } from '../../../local/ecs-task-resolver.js';
import {
  taskRoleAssumedInRealAws,
  workloadGetsEmulatorKeysOnly,
} from '../../../local/local-aws-wiring.js';
import type { LocalRunTaskOptions } from './types.js';

type TaskCredentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string };

export async function resolveSidecarCredentials(
  options: { profile?: string },
  assumedCredentials: TaskCredentials | undefined,
  emulatorTaskCredentials?: TaskCredentials
): Promise<TaskCredentials | undefined> {
  const wiring = getActiveWorkloadAwsWiring();
  if (wiring?.mode === 'emulator' || wiring?.mixed) {
    if (emulatorTaskCredentials) return emulatorTaskCredentials;
    return wiring.mode === 'emulator'
      ? wiring.emulatorCredentials
      : wiring.mixed?.emulatorCredentials;
  }
  if (assumedCredentials) return assumedCredentials;
  if (options.profile) return resolveProfileCredentials(options.profile);
  // cdkd-local-env-identity: the host's default chain, which cdk-local reads
  // without its env link once `applyRoleArnForLocal` recorded a `--role-arn`
  // assume, so it answers as the caller, never as the deploy role.
  return resolveHostDefaultCredentials();
}

/** Reads env before dynamic references resolve; `buildDockerRunArgs` judges it again afterwards. */
export function planTaskRoleCredentials(
  containers: ReadonlyArray<
    Pick<ResolvedEcsContainer, 'name' | 'environment'> &
      Partial<Pick<ResolvedEcsContainer, 'secrets'>>
  >,
  envOverrides: RunEcsTaskOptions['envOverrides'],
  roleRequested: boolean
): {
  assumeInRealAws: boolean;
  assumeInEmulator: boolean;
  ignoredInMixedMode: boolean;
  callerIdentityNeeded: boolean;
} {
  const wiring = getActiveWorkloadAwsWiring();
  const envs = containers.map((c) => previewContainerEnv(c, envOverrides));
  const realSts = envs.map((env) => taskRoleAssumedInRealAws(env, wiring));
  const assumeInRealAws = roleRequested && realSts.some((r) => r);
  const assumeInEmulator = roleRequested && wiring?.mode === 'emulator';
  const ignoredInMixedMode = roleRequested && wiring?.mixed !== undefined && !assumeInRealAws;
  // Task secrets resolve later, and an `AWS_ENDPOINT_URL*` one can change which containers need
  // the caller identity.
  const secretMayMoveException = containers.some((c) =>
    (c.secrets ?? []).some((s) => s.name.startsWith('AWS_ENDPOINT_URL'))
  );
  const callerIdentityNeeded =
    (wiring?.mixed !== undefined && secretMayMoveException) ||
    envs.some(
      (env, i) => !workloadGetsEmulatorKeysOnly(env, wiring) && !(assumeInRealAws && realSts[i])
    );
  return { assumeInRealAws, assumeInEmulator, ignoredInMixedMode, callerIdentityNeeded };
}

/**
 * cdkd-local-env-identity: the `!assumedCredentials` gate means
 * `resolveSidecarCredentials` reached its `--profile` arm, so this is
 * `resolveProfileCredentials` through
 * `awsClientDefaults({ ignoreAssumedRole: true })` — the caller's own chain,
 * never the `--role-arn` role — and never an `--assume-task-role` STS result,
 * which wins earlier and is served by the metadata sidecar instead.
 */
export async function resolveTaskCredentialChannels(
  options: { profile?: string },
  assumedCredentials: TaskCredentials | undefined,
  opts?: {
    taskId?: string;
    onDirCreated?: (hostPath: string) => void;
    onDirRemoved?: (hostPath: string) => void;
    emulatorTaskCredentials?: TaskCredentials | undefined;
    callerIdentityNeeded?: boolean;
  }
): Promise<{
  sidecarCredentials: TaskCredentials | undefined;
  profileCredsFile: ProfileCredentialsFile | undefined;
  mixedModeRealCredentials?: TaskCredentials | undefined;
  mixedModeRealTaskCredentials?: TaskCredentials | undefined;
  emulatorTaskCredentials?: TaskCredentials | undefined;
}> {
  const emulatorTaskCredentials = opts?.emulatorTaskCredentials;
  const sidecarCredentials = await resolveSidecarCredentials(
    options,
    assumedCredentials,
    emulatorTaskCredentials
  );
  const emulatorTask = emulatorTaskCredentials && { emulatorTaskCredentials };
  if (getActiveWorkloadAwsWiring()?.mixed) {
    // cdkd-local-env-identity: the caller's own identity, never the `--role-arn` role.
    const caller =
      opts?.callerIdentityNeeded === false
        ? undefined
        : options.profile
          ? await resolveProfileCredentials(options.profile)
          : await resolveHostDefaultCredentials();
    let profileCredsFile: ProfileCredentialsFile | undefined;
    if (options.profile && caller) {
      // cdkd-local-env-identity: `caller` above is `resolveProfileCredentials`
      // through `awsClientDefaults({ ignoreAssumedRole: true })` — the caller's
      // own `--profile` chain, never the `--role-arn` role, never the
      // emulator's keys (`sidecarCredentials` here) and never a task role. The
      // same bytes the excepting containers get as env keys.
      profileCredsFile = await writeProfileCredentialsFile(options.profile, caller, opts);
    }
    return {
      sidecarCredentials,
      profileCredsFile,
      ...(caller && { mixedModeRealCredentials: caller }),
      ...(assumedCredentials && { mixedModeRealTaskCredentials: assumedCredentials }),
      ...emulatorTask,
    };
  }
  if (getActiveWorkloadAwsWiring()?.mode === 'emulator')
    return { sidecarCredentials, profileCredsFile: undefined, ...emulatorTask };
  if (options.profile && sidecarCredentials && !assumedCredentials) {
    return {
      sidecarCredentials,
      // cdkd-local-env-identity: the `!assumedCredentials` gate above means
      // `resolveSidecarCredentials` reached its `--profile` arm, so these bytes
      // are `resolveProfileCredentials` through
      // `awsClientDefaults({ ignoreAssumedRole: true })` — the caller's own
      // chain, never the `--role-arn` role — and never an `--assume-task-role`
      // STS result, which wins earlier and is served by the metadata sidecar
      // instead. The doc comment above carries why that reasoning needed a
      // SEAM to become checkable (go-to-k/cdkd#3378).
      profileCredsFile: await writeProfileCredentialsFile(
        options.profile,
        sidecarCredentials,
        opts
      ),
    };
  }
  return { sidecarCredentials, profileCredsFile: undefined };
}

export function buildRunEcsTaskOptions(
  options: Pick<
    LocalRunTaskOptions,
    | 'cluster'
    | 'containerHost'
    | 'pull'
    | 'keepRunning'
    | 'detach'
    | 'platform'
    | 'region'
    | 'stackRegion'
    | 'profile'
    | 'ecrRoleArn'
  >,
  channels: Awaited<ReturnType<typeof resolveTaskCredentialChannels>>,
  extra: {
    envOverrides?: RunEcsTaskOptions['envOverrides'];
    resolvedRoleArn?: string;
    stateRecordRegion?: string;
  } = {}
): RunEcsTaskOptions {
  const runOpts: RunEcsTaskOptions = {
    cluster: options.cluster,
    containerHost: options.containerHost,
    skipPull: options.pull === false,
    keepRunning: options.keepRunning,
    detach: options.detach,
  };
  if (extra.envOverrides) runOpts.envOverrides = extra.envOverrides;
  if (channels.sidecarCredentials) runOpts.taskCredentials = channels.sidecarCredentials;
  if (channels.mixedModeRealCredentials) {
    runOpts.mixedModeRealCredentials = channels.mixedModeRealCredentials;
  }
  if (channels.mixedModeRealTaskCredentials) {
    runOpts.mixedModeRealTaskCredentials = channels.mixedModeRealTaskCredentials;
  }
  if (channels.emulatorTaskCredentials) {
    runOpts.emulatorTaskCredentials = channels.emulatorTaskCredentials;
  }
  if (extra.resolvedRoleArn) runOpts.taskRoleArn = extra.resolvedRoleArn;
  if (options.platform) runOpts.platformOverride = options.platform;
  if (options.region) runOpts.region = options.region;
  if (options.stackRegion) runOpts.stackRegion = options.stackRegion;
  if (options.profile) runOpts.profile = options.profile;
  if (extra.stateRecordRegion) runOpts.stateRecordRegion = extra.stateRecordRegion;
  if (options.ecrRoleArn !== undefined) runOpts.ecrRoleArn = options.ecrRoleArn;
  if (channels.profileCredsFile) {
    runOpts.profileCredentialsFile = {
      hostPath: channels.profileCredsFile.hostPath,
      containerPath: channels.profileCredsFile.containerPath,
      profileName: channels.profileCredsFile.profileName,
    };
  }
  return runOpts;
}
