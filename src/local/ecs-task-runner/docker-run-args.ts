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
import { partitionSensitiveEnv } from '../../utils/docker-cmd.js';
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

export function randHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

/** Env keys a `--env-vars` override names for this container (a `null` clear included). */
export function overriddenEnvKeys(
  overrides: RunEcsTaskOptions['envOverrides'],
  containerName: string
): string[] {
  if (!overrides) return [];
  // Only the entries `applyOverrideMap` actually APPLIES (a `null` clear or a
  // literal): an object or array value is ignored there, so counting it here
  // would skip the lookup and hand the container the token.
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
 * `Environment` keys whose value holds a dynamic reference that will be
 * resolved (issue #2056). A same-name `Secrets` entry replaces the env value
 * in the container and a `--env-vars` override replaces it at `docker run`,
 * so neither one's token is what the container receives; a value already
 * resolved at the cross-stack boundary is plaintext and never re-scanned.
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
  /**
   * `environment` keys holding a resolved CloudFormation dynamic reference
   * (issue #2056): passed value-less like a resolved secret, off the argv.
   */
  plaintextEnvKeys?: readonly string[];
  envOverrides: Record<string, Record<string, string | null> | undefined> | undefined;
  containerHost: string;
  roleArn: string | undefined;
  platformOverride: string | undefined;
  region: string | undefined;
  /**
   * Optional sidecar IP for the metadata-endpoints sidecar on this
   * task's docker network. Defaults to `169.254.170.2`; `cdkd local
   * start-service` overrides per replica so each replica's containers
   * point at their own sidecar instance.
   */
  sidecarIp?: string;
  /**
   * Issue #585 — when true, omit EVERY `-p <hostPort>:<containerPort>`
   * flag. Set by `cdkd local start-service` for multi-replica services
   * so the 2nd+ replica does not collide on a shared host port (see the
   * matching field on {@link RunEcsTaskOptions} for the full rationale).
   */
  skipHostPortPublish?: boolean;
  /**
   * Issue #460 — extra `--add-host name:ip` flag pairs forwarded
   * verbatim to `docker run`. Used by the Cloud Map overlay so
   * `<discoveryName>.<namespace>` (and bare ClientAlias short forms)
   * resolve inside this container. Caller is responsible for the
   * flag-pair shape (`['--add-host', 'name:ip', ...]`).
   */
  addHostFlags?: ReadonlyArray<string>;
  /**
   * Issue #460 / design § 5 Option A — extra `--network-alias <alias>`
   * values the runner adds to the `docker run` invocation. Used by
   * `cdkd local start-service` shared-network mode so peers can reach
   * this container by its Service Connect discoveryName / ClientAlias
   * / fqdn via docker's built-in DNS server. The container's
   * `--name`-derived alias is ALWAYS added (line 813); these are
   * additional aliases registered alongside it.
   */
  networkAliases?: ReadonlyArray<string>;
  /**
   * ECS analogue of the Lambda-container fix in PR #670 — bind-mounts
   * a host-side AWS shared credentials file (one `[<profileName>]`
   * INI section) read-only into the container and sets
   * `AWS_SHARED_CREDENTIALS_FILE` + `AWS_PROFILE` env vars so handler
   * code calling `fromIni({ profile })` resolves to the same creds
   * the metadata sidecar serves. When undefined (the default), no
   * mount / env vars are emitted — `--profile` is forwarded to the
   * sidecar only.
   */
  profileCredentialsFile?: { hostPath: string; containerPath: string; profileName: string };
  /**
   * AWS Emulator mixed mode (go-to-k/cdkd#6150): the caller's REAL identity
   * for a container that keeps a `"real-aws"` exception, delivered as env keys.
   */
  mixedModeRealCredentials?: RunEcsTaskOptions['mixedModeRealCredentials'];
  /** The task role assumed in real AWS, for an excepting container that excepts STS too (#6147). */
  mixedModeRealTaskCredentials?: RunEcsTaskOptions['mixedModeRealTaskCredentials'];
  /** `--aws-emulator`: the task role assumed in AWS Emulator, in place of its keys (#6147). */
  emulatorTaskCredentials?: RunEcsTaskOptions['emulatorTaskCredentials'];
}

/**
 * The env a container will end up with before the AWS wiring and the
 * metadata / credential layers: its template env, then its resolved task
 * secrets, then the `--env-vars` `Parameters` and per-container sections, in
 * the precedence `buildDockerRunArgs` gives them. What the mixed-mode
 * decisions (`workloadGetsEmulatorKeysOnly`, `taskRoleAssumedInRealAws`) read.
 *
 * `buildDockerRunArgs` passes the resolved `secrets`, so its decision is made
 * on the env the container really gets: a secret that overrides a template
 * `AWS_ENDPOINT_URL_<SERVICE>: "real-aws"` leaves the container with no
 * exception, and the real credentials file must not be mounted
 * (go-to-k/cdkd#8421 review). `local run-task`'s command plans before the
 * secrets resolve and passes none; a disagreement there only costs an unused
 * caller lookup, or leaves a secret-made exception without the caller's keys
 * (fails closed).
 */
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

/**
 * Build the full `docker run -d` argument list for one container.
 * Exported (no-leading-underscore) so the unit tests can assert against
 * the shape directly without spawning a process.
 */
export function buildDockerRunArgs(opts: BuildDockerRunArgs): {
  args: string[];
  /** The `--name` the container gets, known before `docker run` returns its id. */
  dockerName: string;
  sensitiveEnv: Record<string, string>;
  /** Secret names dropped because they name a docker-client var (issue #2183). */
  collisions: string[];
  /** Loopback ports the final env still points at (the forwarder serves them). */
  loopbackPorts: number[];
  /**
   * Set when {@link loopbackPorts} is non-empty: the loopback forwarder that
   * OWNS this container's network namespace (go-to-k/cdkd#6142). The runner
   * starts it first and, on READY, runs {@link forwarder.args} — the same
   * container joined to the forwarder with `--network container:<name>` — in
   * place of {@link args}, so the app's first AWS call cannot race it.
   */
  forwarder?: {
    /** The forwarder container's name (`<dockerName>-awsfwd`). */
    name: string;
    /** {@link dockerName}: the container that joins it. */
    container: string;
    /** What Docker refuses on a `--network container:` joiner, carried by the forwarder. */
    namespace: LoopbackForwarderNamespace;
    /** This container's `docker run` argv joined to the forwarder's namespace. */
    args: string[];
  };
} {
  const { task, container, image, network, volumeByName, secrets, containerHost, roleArn } = opts;
  // `args` is the container on its own network endpoint. `joinArgs` is the
  // same container in the loopback forwarder's namespace: every flag Docker
  // refuses with `--network container:<id>` (`--network-alias`, `-p`,
  // `--add-host`, `--link`; verified live) goes to `namespace` instead, which
  // the forwarder carries. A flag pushed through `both` reaches both argvs.
  const args: string[] = ['run', '-d'];
  const joinArgs: string[] = ['run', '-d'];
  const both = (...xs: string[]): void => {
    args.push(...xs);
    joinArgs.push(...xs);
  };

  // Stable name so siblings can reach this container via DNS.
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

  // Issue #460 / design § 5 Option A — extra `--network-alias` for
  // every Service Connect discoveryName / ClientAlias short-form /
  // fqdn this container should be reachable as. With a shared docker
  // network across all services in the CLI run, peers resolve any
  // alias via docker's built-in DNS server — no extra DNS sidecar
  // needed. De-duplicated against the `container.name` alias above.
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

  // Issue #460 — Cloud Map / Service Connect overlay. The
  // `--add-host` flags here come from the in-process CloudMapRegistry
  // populated by the service runner after each peer replica boots.
  // Multi-replica routing is approximated as "first registered
  // endpoint per fqdn" — full multi-instance DNS rotation requires
  // the deferred DNS-sidecar option (§6 of the design).
  if (opts.addHostFlags && opts.addHostFlags.length > 0) {
    for (const f of opts.addHostFlags) args.push(f);
    // Verbatim `['--add-host', 'name:ip', ...]` pairs: the values go to the owner.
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

  // Issue #585 — multi-replica services skip the host-port publish.
  // N replicas of one service all map the same container port; binding
  // a fixed host port makes the 2nd+ replica fail with `port is already
  // allocated`. Peer comms still works via container IP / network alias
  // on the shared docker network (production-like — real ECS Service
  // Connect tasks have per-task ENIs and never share a host port).
  if (!opts.skipHostPortPublish) {
    for (const pm of container.portMappings) {
      const hostPort = pm.hostPort ?? pm.containerPort;
      const publish = `${containerHost}:${hostPort}:${pm.containerPort}/${pm.protocol}`;
      args.push('-p', publish);
      ownerPublish.push(publish);
    }
  }

  // PR #670 follow-up — bind-mount the host-side profile credentials
  // file read-only at the fixed in-container path so `fromIni({
  // profile })` handlers resolve to the same creds the sidecar
  // serves. The `:ro` flag is load-bearing: a compromised handler
  // must not be able to tamper with the host-side temp file. Set
  // BEFORE the user's own `MountPoints` so a (malformed) user mount
  // that targets `/cdkd-aws/credentials` doesn't shadow the creds
  // file — docker honors mount-order by container path uniqueness;
  // a later mount at the same target would fail or shadow.
  // The process-wide AWS wiring (`local-aws-wiring.ts`): under
  // `--aws-emulator` alone no host credentials file reaches the container (in
  // mixed mode, only one that runs as the caller; see below), and the CA
  // bundle is mounted read-only unless a MountPoint already owns its path.
  const wiring = getActiveWorkloadAwsWiring();
  // A mixed-mode container keeping no "real-aws" exception gets the emulator's
  // keys only (go-to-k/cdkd#6150), so judge on the env it will end up with:
  // the template, the resolved secrets and `--env-vars`, the same layers and
  // order `finalEnv` gets below. One decision feeds the mount, the real
  // env keys and the task-role choice.
  const previewEnv = previewContainerEnv(container, opts.envOverrides, secrets);
  const emulatorKeysOnly = workloadGetsEmulatorKeysOnly(previewEnv, wiring);
  // Mixed mode: this container takes the task role assumed in real AWS
  // (it excepts STS) rather than the caller's identity.
  const mixedTaskRole =
    wiring?.mixed && taskRoleAssumedInRealAws(previewEnv, wiring)
      ? opts.mixedModeRealTaskCredentials
      : undefined;
  // The `--profile` file holds the caller's keys (go-to-k/cdkd#8420), so it
  // reaches only a container whose env keys are the caller's: never one
  // getting the emulator's keys only, and not one taking the real task role:
  // the AWS SDK for JavaScript v3 prefers a set `AWS_PROFILE` to env keys, so
  // the file would outrank the role keys there (the same precedence that
  // writes no file when `--assume-task-role` won without `--aws-emulator`).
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

  // Mounts: walk the container's `MountPoints` and look up the matching
  // volume to decide bind-mount vs docker volume.
  for (const mp of container.mountPoints) {
    const v = volumeByName.get(mp.sourceVolume);
    if (!v) continue;
    if (v.kind === 'host') {
      if (v.hostPath) {
        const ro = mp.readOnly ? ':ro' : '';
        both('-v', `${v.hostPath}:${mp.containerPath}${ro}`);
      } else {
        // Anonymous: only the container path, docker manages the volume.
        both('-v', mp.containerPath);
      }
    } else {
      const name = v.dockerVolumeName ?? v.name;
      const ro = mp.readOnly ? ':ro' : '';
      both('-v', `${name}:${mp.containerPath}${ro}`);
    }
  }

  // Env precedence (highest wins):
  //   1. function-specific `--env-vars` entry
  //   2. global `Parameters` `--env-vars` entry
  //   3. resolved secrets
  //   4. template literal env
  //   5. forwarded AWS endpoint / CA entries (`local-aws-wiring.ts`, `forward` mode)
  //   6. profile credentials file env (AWS_SHARED_CREDENTIALS_FILE / AWS_PROFILE)
  //   7. metadata sidecar env (sidecar URL / role URL)
  // `--aws-emulator` is applied after all of them and wins over every layer.
  let finalEnv: Record<string, string> = {};
  const metaEnv = buildMetadataEnv({
    containerName: container.name,
    ...(roleArn !== undefined && { roleArn }),
    ...(opts.region !== undefined && { region: opts.region }),
    ...(opts.sidecarIp !== undefined && { sidecarIp: opts.sidecarIp }),
  });
  Object.assign(finalEnv, metaEnv);
  // Mixed mode: the real identity reaches only a container that keeps an
  // exception, as env keys — the task role assumed in real AWS when this
  // container excepts STS, else the caller's (go-to-k/cdkd#6147).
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
  // PR #670 follow-up — point the container's SDK chain at the bind-
  // mounted credentials file so `fromIni({ profile })` calls inside
  // the handler resolve to the same creds. `AWS_PROFILE` makes
  // `fromIni()` (no explicit arg) ALSO use this profile. Sits ABOVE
  // template / secret / --env-vars overrides so a user template that
  // sets its own `AWS_PROFILE` (e.g. for a different in-container
  // chain) still wins.
  //
  // Mixed mode sets no `AWS_PROFILE` (go-to-k/cdkd#8421 review): the
  // container's identity there is the env keys above, and the AWS SDK for
  // JavaScript v3 skips env keys once `AWS_PROFILE` is set. The file is
  // mode 0600, owned by the host user, and on a native Linux engine a
  // container user with another UID cannot read it, so `AWS_PROFILE` would
  // turn a container that worked on its env keys into one with no
  // credentials (no metadata-sidecar fallback either: mixed mode removes
  // `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` above). Without it the default
  // chain keeps the env keys, and `fromIni({ profile })` / a named
  // `--profile` still reads the file.
  if (profileCredentialsFile) {
    finalEnv['AWS_SHARED_CREDENTIALS_FILE'] = profileCredentialsFile.containerPath;
    if (!wiring?.mixed) finalEnv['AWS_PROFILE'] = profileCredentialsFile.profileName;
  }
  // Forwarded endpoint / CA entries sit BELOW the template and `--env-vars`,
  // so a value the task declares wins.
  if (wiring?.mode === 'forward') {
    for (const [k, v] of Object.entries(wiring.env)) defineOwnKey(finalEnv, k, v);
  }
  // Own-key defines, not `Object.assign` / `finalEnv[k] = v` (issue #3515):
  // these keys come from the template, and a `[[Set]]` of an own `__proto__`
  // key runs Object.prototype's setter, so the variable never reached the
  // container. The metadata / profile keys above are constants. A secret
  // named `__proto__` then travels value-less on the argv and through
  // `partitionSensitiveEnv`'s `sensitiveEnv`, which defines it as an own key.
  for (const [k, v] of Object.entries(container.environment)) defineOwnKey(finalEnv, k, v);
  for (const s of secrets) defineOwnKey(finalEnv, s.name, s.value);

  const overrides = opts.envOverrides;
  if (overrides) {
    applyOverrideMap(finalEnv, overrides['Parameters']);
    applyOverrideMap(finalEnv, overrides[container.name]);
  }
  // `--aws-emulator` is forced last: the endpoint, its credentials only, and
  // the scrub of every variable that could reach real credentials. Under
  // `forward` the entries were applied above; only the region mirror
  // (AWS_DEFAULT_REGION next to AWS_REGION) is left to do here. The task's
  // credentials come from the metadata sidecar, so no default-chain fill here.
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
    // Under --aws-emulator, the real SQS hosts are unreachable from a
    // container whose SQS goes to the emulator (go-to-k/cdkd#6257,
    // go-to-k/cdk-local#947). On a joiner the entries go to the namespace
    // owner, whose `/etc/hosts` it shares.
    for (const h of awsEmulatorSqsHostBlocks(finalEnv, wiring)) {
      const mapping = `${h.host}:${h.ip}`;
      args.push('--add-host', mapping);
      ownerAddHosts.push(mapping);
    }
  }

  // Split the resolved env into `-e` flags plus the values that must travel
  // through the spawn env (see `partitionSensitiveEnv`): a sensitive key — the
  // AWS credential set plus each resolved secret name — becomes a value-less
  // `-e KEY` (its value carried in `sensitiveEnv`, off the argv /
  // `/proc/<pid>/cmdline`), unless it NAMES a docker-client var or is a
  // MALFORMED env name (`isMalformedEnvKey` — empty, or containing `=` / NUL;
  // the environ NAME the OS parses would differ from the key the denylist
  // checked — #2186 rounds 4-5), in which case it gets no flag at all and is
  // reported in `collisions`. Mirrors `runDetached` in `docker-runner.ts`.
  const sensitiveKeys = new Set<string>([
    ...SENSITIVE_ENV_KEYS,
    ...secrets.map((s) => s.name),
    // A declared secret that `--env-vars` overrode was never fetched
    // (go-to-k/cdkd#5756), so it is absent from `secrets`; the value the
    // override supplies for it is still treated as a secret and kept off the argv.
    ...container.secrets.map((s) => s.name),
    // Same for a declared secret the resolver dropped (intrinsic ValueFrom, no
    // state source): an `--env-vars` value for it is still a secret.
    ...(container.droppedSecretNames ?? []),
    ...(opts.plaintextEnvKeys ?? []),
  ]);
  // `subject` names the container in the win32 letter-case warning (#2190).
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

  // EntryPoint maps the same way as docker — first item to --entrypoint,
  // the rest become positional args before CMD.
  let entryPointTail: string[] = [];
  if (container.entryPoint && container.entryPoint.length > 0) {
    both('--entrypoint', container.entryPoint[0]!);
    entryPointTail = container.entryPoint.slice(1);
  }

  both(...noImplicitEcrPullArgs(image), image, ...entryPointTail, ...(container.command ?? []));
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

/**
 * An ECS `HealthCheck.Command` as `docker run --health-cmd`, which Docker runs
 * through `/bin/sh -c` (go-to-k/cdkd#8419). The ECS marker is not part of the
 * command: `["CMD-SHELL", "<cmd>"]` is the shell string itself, and
 * `["CMD", "<exe>", ...]` its arguments quoted for that shell. A command with
 * no marker is taken as `CMD`'s arguments.
 */
export function healthCmd(command: readonly string[]): string {
  const [marker, ...rest] = command;
  if (marker === 'CMD-SHELL') return rest.join(' ');
  return shellJoin(marker === 'CMD' ? rest : [...command]);
}

/**
 * Quote each arg for `docker --health-cmd`. Docker's healthcheck takes
 * a single string which is passed to `/bin/sh -c`, so multi-word commands
 * need to be space-joined. We escape single quotes / `$` characters to
 * avoid shell injection from CFn-supplied values.
 */
function shellJoin(parts: string[]): string {
  return parts
    .map((p) => {
      if (/^[A-Za-z0-9_\-./=:]+$/.test(p)) return p;
      return `'${p.replace(/'/g, "'\\''")}'`;
    })
    .join(' ');
}
