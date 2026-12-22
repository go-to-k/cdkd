import { dockerRegistryEnv, type AwsEmulatorWorkload } from 'cdk-local/internal';
import { injectedAwsRegionOverride } from '../utils/injected-aws-region.js';
import type { DockerImageAssetSource } from '../types/assets.js';
import {
  describeDockerFailure,
  getDockerCmd,
  redactDockerArgvValues,
  runDockerStreaming,
  spawnStreaming,
} from '../utils/docker-cmd.js';
import { isAbsolute, resolve } from 'path';
import { displayIdent, displaySafe } from '../utils/display-safe.js';
import {
  absoluteAssemblyPathEscape,
  displayAssemblyPath,
  namesTheSameDirectory,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../utils/assembly-path.js';
import {
  warnEscapingBuildKitPaths,
  warnManifestExecutable,
} from './manifest-passthrough-warnings.js';
import { warnAbsoluteAssetPath, warnWholeAssemblyAsSource } from './absolute-asset-path-warning.js';
import { cacheOptionToFlag } from './docker-cache-option.js';
import { getLogger } from '../utils/logger.js';

/** Bagged so no two adjacent same-typed parameters can be transposed; keep it that way. */
export interface DockerContextResolveOptions {
  manifestDir: string;
  /** Attacker-chosen under `cdkd deploy -a <dir>`; never confuse with `manifestDir`. */
  directory: string;
  wrapError: (message: string) => Error;
  assetOutdir: string;
  sink: string;
  assetId?: string;
}

export interface BuildDockerImageOptions {
  /**
   * Under `--aws-emulator` the build's docker config holds no ECR credential unless a "real-aws"
   * exception names ECR.
   */
  workload?: AwsEmulatorWorkload;
  tag?: string;
  platform?: string;
  wrapError: (stderr: string) => Error;
  /** A Stage's Docker asset needs the app root as the containment base. */
  assetOutdir?: string;
}

export function resolveDockerContextDirectory(opts: DockerContextResolveOptions): string {
  const { manifestDir, directory, wrapError, assetOutdir, sink, assetId } = opts;
  if (isAbsolute(directory)) {
    const absolute = resolve(directory);
    const escape = absoluteAssemblyPathEscape(assetOutdir, absolute);
    if (escape !== undefined) {
      warnAbsoluteAssetPath({
        subject: dockerSubject(assetId),
        field: 'source.directory',
        absolute,
        escape,
        sink,
      });
    } else if (namesTheSameDirectory(assetOutdir, absolute)) {
      warnWholeAssemblyAsSource({
        subject: dockerSubject(assetId),
        field: 'source.directory',
        outdir: absolute,
        sink,
      });
    }
    return absolute;
  }
  const resolved = resolveAssemblyPath(manifestDir, directory, {
    containWithin: assetOutdir,
  });
  // The test is "IS the bound", not "lands inside it": fail-closed, do not widen.
  if (!resolved.contained && namesTheSameDirectory(assetOutdir, resolved.path)) {
    warnWholeAssemblyAsSource({
      subject: dockerSubject(assetId),
      field: 'source.directory',
      outdir: resolved.path,
      sink,
    });
    return resolved.path;
  }
  if (!resolved.contained) {
    throw wrapError(
      `asset source.directory=${displayAssemblyPath(directory)} which ` +
        `${renderAssemblyPathEscape(resolved, assetOutdir, 'build it')}`
    );
  }
  return resolved.path;
}

function dockerSubject(assetId: string | undefined): string {
  return assetId === undefined ? 'A Docker asset' : `Docker asset ${displayIdent(assetId)}`;
}

export async function buildDockerImage(
  asset: { source: DockerImageAssetSource },
  cdkOutDir: string,
  options: BuildDockerImageOptions
): Promise<string> {
  const source = asset.source;
  const logger = getLogger().child('docker-build');

  // `?? cdkOutDir` narrows the bound (stricter); it never opens it.
  const contextDirectory = (args: { directory: string; sink: string }): string =>
    resolveDockerContextDirectory({
      manifestDir: cdkOutDir,
      directory: args.directory,
      wrapError: options.wrapError,
      assetOutdir: options.assetOutdir ?? cdkOutDir,
      sink: args.sink,
      ...(options.tag !== undefined && { assetId: options.tag }),
    });

  // Do not inject `BUILDX_NO_DEFAULT_ATTESTATIONS` into the executable's env (CDK CLI parity).
  if (source.executable && source.executable.length > 0) {
    const [cmd, ...args] = source.executable;
    if (!cmd) {
      throw options.wrapError('asset source.executable[] is empty');
    }
    warnManifestExecutable(source.executable);
    const cwd = source.directory
      ? contextDirectory({
          directory: source.directory,
          sink: "run this asset's source.executable with that directory as its working directory",
        })
      : cdkOutDir;

    // Display only is redacted (args may carry `--build-arg` secrets); spawn gets the raw args.
    const shownExecutable = redactDockerArgvValues(source.executable).join(' ');
    logger.debug(`Building Docker image via executable: ${shownExecutable} (cwd=${cwd})`);

    let result;
    try {
      // Drop the AWS_REGION cdkd copied in for its own clients, as for the CDK app.
      const regionOverride = injectedAwsRegionOverride();
      result = await spawnStreaming(cmd, args, {
        cwd,
        env: { ...dockerRegistryEnv(options.workload), ...regionOverride },
      });
    } catch (err) {
      // Pass `args`, not `source.executable`: Node's `args[N]` spawn-error index must resolve
      // against the array spawned.
      throw options.wrapError(describeDockerFailure(err, args));
    }
    const tag = result.stdout.trim();
    if (!tag) {
      throw options.wrapError(
        `docker build executable produced no output (expected the local image tag on stdout): ${shownExecutable}`
      );
    }
    return tag;
  }

  if (!source.directory) {
    // Name fields only, never values: build args and secrets must not reach the error.
    const carriesAValue = (v: unknown): boolean => {
      if (v === undefined || v === null || v === '') return false;
      if (typeof v !== 'object') return true;
      return (Array.isArray(v) ? v.length : Object.keys(v).length) > 0;
    };
    const present =
      Object.keys(source)
        .filter((k) => carriesAValue((source as Record<string, unknown>)[k]))
        .map((k) => displaySafe(k, { asciiOnly: true }))
        .filter((k) => k !== '')
        .sort()
        .join(', ') || '<no fields set>';
    throw options.wrapError(
      `DockerImageAssetSource must set either 'directory' or 'executable' (fields present: ${present})`
    );
  }
  if (!options.tag) {
    throw options.wrapError('buildDockerImage(directory mode) requires options.tag');
  }

  const buildArgs = buildDockerBuildCommand(source, options.tag, options.platform);
  // cwd must be the context dir: BuildKit resolves relative `--secret src=` / `--build-context`
  // paths against cwd.
  const contextDir = contextDirectory({
    directory: source.directory,
    sink:
      'send that directory to BuildKit as the build context and bake it into the ' +
      'image pushed to the repository this manifest names',
  });
  buildArgs.push('.');

  warnEscapingBuildKitPaths(source, contextDir, options.assetOutdir ?? cdkOutDir);

  logger.debug(
    `${getDockerCmd()} ${redactDockerArgvValues(buildArgs).join(' ')} (cwd=${displayAssemblyPath(contextDir)})`
  );

  try {
    await runDockerStreaming(buildArgs, {
      cwd: contextDir,
      // Without BUILDX_NO_DEFAULT_ATTESTATIONS=1, Buildx adds attestation manifests that ECR's
      // single-arch pull rejects.
      env: { ...dockerRegistryEnv(options.workload), BUILDX_NO_DEFAULT_ATTESTATIONS: '1' },
    });
  } catch (err) {
    throw options.wrapError(describeDockerFailure(err, buildArgs));
  }

  return options.tag;
}

export function buildDockerBuildCommand(
  source: DockerImageAssetSource,
  tag: string,
  platformOverride?: string
): string[] {
  const args: string[] = ['build', '--tag', tag];

  // Keep Object.entries order for layer-cache stability.
  if (source.dockerBuildArgs) {
    for (const [k, v] of Object.entries(source.dockerBuildArgs)) {
      args.push('--build-arg', `${k}=${v}`);
    }
  }

  if (source.dockerBuildContexts) {
    for (const [k, v] of Object.entries(source.dockerBuildContexts)) {
      args.push('--build-context', `${k}=${v}`);
    }
  }

  if (source.dockerBuildSecrets) {
    for (const [k, v] of Object.entries(source.dockerBuildSecrets)) {
      args.push('--secret', `id=${k},${v}`);
    }
  }

  if (source.dockerBuildSsh) {
    args.push('--ssh', source.dockerBuildSsh);
  }

  if (source.dockerBuildTarget) {
    args.push('--target', source.dockerBuildTarget);
  }

  if (source.dockerFile) {
    args.push('--file', source.dockerFile);
  }

  if (source.networkMode) {
    args.push('--network', source.networkMode);
  }

  const platform = platformOverride ?? source.platform;
  if (platform) {
    args.push('--platform', platform);
  }

  if (source.dockerOutputs) {
    for (const output of source.dockerOutputs) {
      args.push(`--output=${output}`);
    }
  }

  if (source.cacheFrom) {
    for (const c of source.cacheFrom) {
      args.push('--cache-from', cacheOptionToFlag(c));
    }
  }
  if (source.cacheTo) {
    args.push('--cache-to', cacheOptionToFlag(source.cacheTo));
  }
  if (source.cacheDisabled) {
    args.push('--no-cache');
  }

  return args;
}
