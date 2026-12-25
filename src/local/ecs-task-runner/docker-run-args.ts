import { noImplicitEcrPullArgs } from 'cdk-local/internal';
import { randomBytes } from 'node:crypto';
import {
  applyWorkloadAwsWiringToEnv,
  awsEmulatorSqsHostBlocks,
  containsDynamicReference,
  effectiveLoopbackPorts,
  getActiveWorkloadAwsWiring,
  type LoopbackForwarderNamespace,
} from 'cdk-local/internal';
import { taskRoleAssumedInRealAws, workloadGetsEmulatorKeysOnly } from '../local-aws-wiring.js';
import { dockerImageOperand, partitionSensitiveEnv } from '../../utils/docker-cmd.js';
import { defineOwnKey } from '../../utils/own-keys.js';
import { SENSITIVE_ENV_KEYS } from '../docker-runner.js';
import { buildMetadataEnv } from '../ecs-network.js';
import type { ResolvedSecret } from '../ecs-secrets-resolver.js';
import type {
  ResolvedEcsContainer,
  ResolvedEcsTask,
  ResolvedEcsVolume,
} from '../ecs-task-resolver.js';
import type { RunEcsTaskOptions } from './types.js';
import { displayIdent } from '../../utils/display-safe.js';

export function randHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

export function overriddenEnvKeys(
  overrides: RunEcsTaskOptions['envOverrides'],
  containerName: string
): string[] {
  if (!overrides) return [];
  // Count only what applyOverrideMap applies (null or literal): counting an ignored object/array
  // skips the lookup and hands the container the raw token.
  const applied = (map: Record<string, unknown> | undefined): string[] =>
    Object.entries(map ?? {})
      .filter(
        ([, v]) =>
          v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
      )
      .map(([k]) => k);
  return [...applied(overrides['Parameters']), ...applied(overrides[containerName])];
}

/**
 * Skip keys that a Secrets entry or --env-vars replaces; already-resolved cross-stack values are
 * plaintext and must never be re-scanned.
 */
export function dynamicReferenceEnvKeys(
  container: ResolvedEcsContainer,
  overrides: RunEcsTaskOptions['envOverrides']
): string[] {
  const skip = new Set([
    ...(container.resolvedDynamicReferenceKeys ?? []),
    ...container.secrets.map((s) => s.name),
    ...overriddenEnvKeys(overrides, container.name),
  ]);
  return Object.keys(container.environment).filter(
    (k) => !skip.has(k) && containsDynamicReference(container.environment[k])
  );
}

export function groupSecretsByContainer(
  resolved: ResolvedSecret[]
): Map<string, { name: string; value: string }[]> {
  const out = new Map<string, { name: string; value: string }[]>();
  for (const r of resolved) {
    const arr = out.get(r.containerName) ?? [];
    arr.push({ name: r.name, value: r.value });
    out.set(r.containerName, arr);
  }
  return out;
}

interface BuildDockerRunArgs {
  task: ResolvedEcsTask;
  container: ResolvedEcsContainer;
  image: string;
  network: string;
  volumeByName: Map<string, ResolvedEcsVolume & { dockerVolumeName?: string }>;
  secrets: { name: string; value: string }[];
  plaintextEnvKeys?: readonly string[];
  envOverrides: Record<string, Record<string, string | null> | undefined> | undefined;
  containerHost: string;
  roleArn: string | undefined;
  platformOverride: string | undefined;
  region: string | undefined;
  sidecarIp?: string;
  skipHostPortPublish?: boolean;
  addHostFlags?: ReadonlyArray<string>;
  networkAliases?: ReadonlyArray<string>;
  profileCredentialsFile?: { hostPath: string; containerPath: string; profileName: string };
  mixedModeRealCredentials?: RunEcsTaskOptions['mixedModeRealCredentials'];
  mixedModeRealTaskCredentials?: RunEcsTaskOptions['mixedModeRealTaskCredentials'];
  emulatorTaskCredentials?: RunEcsTaskOptions['emulatorTaskCredentials'];
}

export function previewContainerEnv(
  container: Pick<ResolvedEcsContainer, 'name' | 'environment'>,
  envOverrides: RunEcsTaskOptions['envOverrides'],
  secrets: ReadonlyArray<{ name: string; value: string }> = []
): Record<string, string> {
  const previewEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(container.environment)) defineOwnKey(previewEnv, k, v);
  for (const s of secrets) defineOwnKey(previewEnv, s.name, s.value);
  if (envOverrides) {
    applyOverrideMap(previewEnv, envOverrides['Parameters']);
    applyOverrideMap(previewEnv, envOverrides[container.name]);
  }
  return previewEnv;
}

export function buildDockerRunArgs(opts: BuildDockerRunArgs): {
  args: string[];
  dockerName: string;
  sensitiveEnv: Record<string, string>;
  collisions: string[];
  loopbackPorts: number[];
  forwarder?: {
    name: string;
    container: string;
    namespace: LoopbackForwarderNamespace;
    args: string[];
  };
} {
  const { task, container, image, network, volumeByName, secrets, containerHost, roleArn } = opts;
  // Flags Docker refuses with `--network container:` (--network-alias, -p, --add-host, --link) go
  // to `namespace`, never into `joinArgs`.
  const args: string[] = ['run', '-d'];
  const joinArgs: string[] = ['run', '-d'];
  const both = (...xs: string[]): void => {
    args.push(...xs);
    joinArgs.push(...xs);
  };

  const dockerName = `cdkd-local-${task.family}-${container.name}-${randHex(3)}`;
  const forwarderName = `${dockerName}-awsfwd`;
  const ownerAliases: string[] = [container.name];
  const ownerPublish: string[] = [];
  const ownerAddHosts: string[] = [];
  const ownerLinks: string[] = [];
  both('--name', dockerName);
  args.push('--network', network);
  joinArgs.push('--network', `container:${forwarderName}`);
  args.push('--network-alias', container.name);

  if (opts.networkAliases && opts.networkAliases.length > 0) {
    const seen = new Set<string>([container.name]);
    for (const a of opts.networkAliases) {
      if (!seen.has(a)) {
        args.push('--network-alias', a);
        ownerAliases.push(a);
        seen.add(a);
      }
    }
  }

  if (opts.addHostFlags && opts.addHostFlags.length > 0) {
    for (const f of opts.addHostFlags) args.push(f);
    for (let i = 0; i + 1 < opts.addHostFlags.length; i++) {
      if (opts.addHostFlags[i] === '--add-host') ownerAddHosts.push(opts.addHostFlags[++i]!);
    }
  }

  if (opts.platformOverride) {
    both('--platform', opts.platformOverride);
  } else if (task.runtimePlatform) {
    both(
      '--platform',
      task.runtimePlatform.cpuArchitecture === 'ARM64' ? 'linux/arm64' : 'linux/amd64'
    );
  }

  if (!opts.skipHostPortPublish) {
    for (const pm of container.portMappings) {
      const hostPort = pm.hostPort ?? pm.containerPort;
      const publish = `${containerHost}:${hostPort}:${pm.containerPort}/${pm.protocol}`;
      args.push('-p', publish);
      ownerPublish.push(publish);
    }
  }

  // Mount the --profile credentials file `:ro` (handler code must not alter the host file) and
  // before the user's MountPoints, so a user mount cannot shadow it.
  const wiring = getActiveWorkloadAwsWiring();
  // Judge on the same env layers and order as `finalEnv` below; this one decision feeds the mount,
  // the real env keys and the task role.
  const previewEnv = previewContainerEnv(container, opts.envOverrides, secrets);
  const emulatorKeysOnly = workloadGetsEmulatorKeysOnly(previewEnv, wiring);
  const mixedTaskRole =
    wiring?.mixed && taskRoleAssumedInRealAws(previewEnv, wiring)
      ? opts.mixedModeRealTaskCredentials
      : undefined;
  // AWS SDK JS v3 prefers AWS_PROFILE to env keys: never mount the caller's --profile file for a
  // container given emulator keys or the real task role.
  const profileCredentialsFile =
    emulatorKeysOnly || mixedTaskRole ? undefined : opts.profileCredentialsFile;
  if (profileCredentialsFile) {
    both('-v', `${profileCredentialsFile.hostPath}:${profileCredentialsFile.containerPath}:ro`);
  }
  for (const m of wiring?.mounts ?? []) {
    if (!container.mountPoints.some((mp) => mp.containerPath === m.containerPath)) {
      both('-v', `${m.hostPath}:${m.containerPath}:ro`);
    }
  }

  for (const mp of container.mountPoints) {
    const v = volumeByName.get(mp.sourceVolume);
    if (!v) continue;
    if (v.kind === 'host') {
      if (v.hostPath) {
        const ro = mp.readOnly ? ':ro' : '';
        both('-v', `${v.hostPath}:${mp.containerPath}${ro}`);
      } else {
        both('-v', mp.containerPath);
      }
    } else {
      const name = v.dockerVolumeName ?? v.name;
      const ro = mp.readOnly ? ':ro' : '';
      both('-v', `${name}:${mp.containerPath}${ro}`);
    }
  }

  let finalEnv: Record<string, string> = {};
  const metaEnv = buildMetadataEnv({
    containerName: container.name,
    ...(roleArn !== undefined && { roleArn }),
    ...(opts.region !== undefined && { region: opts.region }),
    ...(opts.sidecarIp !== undefined && { sidecarIp: opts.sidecarIp }),
  });
  Object.assign(finalEnv, metaEnv);
  const mixedReal = mixedTaskRole || opts.mixedModeRealCredentials;
  if (mixedReal && wiring?.mixed && !emulatorKeysOnly) {
    delete finalEnv['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    // cdkd-local-env-identity: `resolveTaskCredentialChannels`' real identity:
    // the task role assumed as the caller, else --profile or the caller's
    // chain, never a `--role-arn` assumed for cdkd's own calls.
    finalEnv['AWS_ACCESS_KEY_ID'] = mixedReal.accessKeyId;
    // cdkd-local-env-identity: as above.
    finalEnv['AWS_SECRET_ACCESS_KEY'] = mixedReal.secretAccessKey;
    if (mixedReal.sessionToken) {
      // cdkd-local-env-identity: as above.
      finalEnv['AWS_SESSION_TOKEN'] = mixedReal.sessionToken;
    }
  }
  // No AWS_PROFILE in mixed mode: SDK v3 would skip the env keys, and a container user with
  // another UID cannot read the 0600 file.
  if (profileCredentialsFile) {
    finalEnv['AWS_SHARED_CREDENTIALS_FILE'] = profileCredentialsFile.containerPath;
    if (!wiring?.mixed) finalEnv['AWS_PROFILE'] = profileCredentialsFile.profileName;
  }
  if (wiring?.mode === 'forward') {
    for (const [k, v] of Object.entries(wiring.env)) defineOwnKey(finalEnv, k, v);
  }
  // Define own keys: assigning a template `__proto__` key with `[[Set]]` runs the prototype setter
  // and drops the variable.
  for (const [k, v] of Object.entries(container.environment)) defineOwnKey(finalEnv, k, v);
  for (const s of secrets) defineOwnKey(finalEnv, s.name, s.value);

  const overrides = opts.envOverrides;
  if (overrides) {
    applyOverrideMap(finalEnv, overrides['Parameters']);
    applyOverrideMap(finalEnv, overrides[container.name]);
  }
  // Must stay after every env layer: --aws-emulator wins over all of them.
  if (wiring) {
    // cdkd-local-env-identity: under `--aws-emulator` the triple is REPLACED by
    // the emulator's own keys (never the caller's or the role's); under
    // `forward` no credential is written.
    // `--assume-task-role` under `--aws-emulator` (go-to-k/cdkd#6147): the
    // role's emulator-issued credentials take the emulator keys' place, so
    // the container runs as the task role there. Not in mixed mode, where the
    // re-signing sidecar signs every emulator call with the emulator's keys.
    const task = opts.emulatorTaskCredentials;
    finalEnv = applyWorkloadAwsWiringToEnv(
      finalEnv,
      wiring.mode === 'emulator'
        ? task
          ? { ...wiring, emulatorCredentials: task }
          : wiring
        : { ...wiring, env: {} }
    );
    for (const h of awsEmulatorSqsHostBlocks(finalEnv, wiring)) {
      const mapping = `${h.host}:${h.ip}`;
      args.push('--add-host', mapping);
      ownerAddHosts.push(mapping);
    }
  }

  const sensitiveKeys = new Set<string>([
    ...SENSITIVE_ENV_KEYS,
    ...secrets.map((s) => s.name),
    // An overridden secret is never fetched, so it is not in `secrets`; list declared names too to
    // keep the override value off the argv.
    ...container.secrets.map((s) => s.name),
    ...(container.droppedSecretNames ?? []),
    ...(opts.plaintextEnvKeys ?? []),
  ]);
  const { flags, sensitiveEnv, collisions } = partitionSensitiveEnv(finalEnv, sensitiveKeys, {
    subject: `Container '${container.name}'`,
  });
  both(...flags);

  if (container.user) both('--user', container.user);
  if (container.privileged) both('--privileged');
  if (container.readonlyRootFilesystem) both('--read-only');
  if (container.workingDirectory) both('--workdir', container.workingDirectory);
  for (const u of container.ulimits) {
    both('--ulimit', `${u.name}=${u.softLimit}:${u.hardLimit}`);
  }
  for (const link of container.links) {
    args.push('--link', link);
    ownerLinks.push(link);
  }

  if (container.healthCheck) {
    both('--health-cmd', healthCmd(container.healthCheck.command));
    if (container.healthCheck.interval !== undefined) {
      both('--health-interval', `${container.healthCheck.interval}s`);
    }
    if (container.healthCheck.timeout !== undefined) {
      both('--health-timeout', `${container.healthCheck.timeout}s`);
    }
    if (container.healthCheck.retries !== undefined) {
      both('--health-retries', String(container.healthCheck.retries));
    }
    if (container.healthCheck.startPeriod !== undefined) {
      both('--health-start-period', `${container.healthCheck.startPeriod}s`);
    }
  }

  let entryPointTail: string[] = [];
  if (container.entryPoint && container.entryPoint.length > 0) {
    both('--entrypoint', container.entryPoint[0]!);
    entryPointTail = container.entryPoint.slice(1);
  }

  both(
    ...noImplicitEcrPullArgs(image),
    dockerImageOperand(image, `Container ${displayIdent(container.name)}`),
    ...entryPointTail,
    ...(container.command ?? [])
  );
  const loopbackPorts = wiring ? effectiveLoopbackPorts(finalEnv, wiring) : [];
  return {
    args,
    dockerName,
    sensitiveEnv,
    collisions,
    loopbackPorts,
    ...(loopbackPorts.length > 0 && {
      forwarder: {
        name: forwarderName,
        container: dockerName,
        namespace: {
          network,
          networkAliases: ownerAliases,
          publish: ownerPublish,
          addHosts: ownerAddHosts,
          links: ownerLinks,
        },
        args: joinArgs,
      },
    }),
  };
}

function applyOverrideMap(
  acc: Record<string, string>,
  map: Record<string, string | null> | undefined
): void {
  if (!map) return;
  for (const [k, v] of Object.entries(map)) {
    if (v === null) delete acc[k];
    else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      defineOwnKey(acc, k, String(v));
    }
  }
}

export function healthCmd(command: readonly string[]): string {
  const [marker, ...rest] = command;
  if (marker === 'CMD-SHELL') return rest.join(' ');
  return shellJoin(marker === 'CMD' ? rest : [...command]);
}

/** Docker runs --health-cmd via `/bin/sh -c`: quote CFn-supplied args against shell injection. */
function shellJoin(parts: string[]): string {
  return parts
    .map((p) => {
      if (/^[A-Za-z0-9_\-./=:]+$/.test(p)) return p;
      return `'${p.replace(/'/g, "'\\''")}'`;
    })
    .join(' ');
}
