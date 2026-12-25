import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';

import { cdkdCacheHome } from '../utils/cache-home.js';
import {
  describeDockerFailure,
  dockerImageOperand,
  runDockerStreaming,
} from '../utils/docker-cmd.js';
import { safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';

export const RIE_CONTAINER_PATH = '/var/rapid/aws-lambda-rie';

export const RIE_SOURCE_IMAGE = 'public.ecr.aws/lambda/provided:al2023';

export const RIE_SOURCE_PATH = '/usr/local/bin/aws-lambda-rie';

const RIE_BASENAME = 'aws-lambda-rie';

const ELF_MACHINE_BY_PLATFORM: Readonly<Record<string, number>> = {
  'linux/amd64': 62,
  'linux/arm64': 183,
};

export interface RieMount {
  hostPath: string;
  containerPath: string;
  readOnly: true;
}

export interface RieWrap {
  mount: RieMount;
  entryPoint: string[];
  cmd: string[];
}

export interface RieWrapInput {
  image: string;
  platform: string;
  entryPoint?: readonly string[] | undefined;
  command?: readonly string[] | undefined;
  skipPull?: boolean;
}

// cdkd-local-env-identity: reads `XDG_CACHE_HOME` alone, to place a host-side
// cache file; no credential is read and nothing here reaches a container env.
export function rieCacheDirectory(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = cdkdCacheHome(env);
  return root === undefined ? undefined : join(root, 'lambda-rie');
}

const inFlight = new Map<string, Promise<string>>();
const warnedNoBinary = new Set<string>();

export async function resolveRieWrap(input: RieWrapInput): Promise<RieWrap | undefined> {
  const logger = getLogger().child('rie');
  let program: string[];
  try {
    const own =
      nonEmpty(input.entryPoint) && nonEmpty(input.command)
        ? { entrypoint: [], cmd: [] }
        : await inspectImageEntrypointCmd(input.image);
    const entryPoint = nonEmpty(input.entryPoint) ? [...input.entryPoint] : own.entrypoint;
    const cmd = nonEmpty(input.command) ? [...input.command] : own.cmd;
    program = [...entryPoint, ...cmd];
  } catch (err) {
    logger.warn(
      safeMsg`Could not read the ENTRYPOINT / CMD of image ${input.image} (${messageOf(err)}), so no Lambda Runtime Interface Emulator is mounted into it; it runs as built.`
    );
    return undefined;
  }
  // Check every word, not just the first: an init wrapper (tini) can start the image's own RIE
  // from CMD.
  const ownRie = program.find(isRieExecutable);
  if (ownRie !== undefined) {
    logger.debug(safeMsg`Image ${input.image} already starts ${ownRie}; not mounting another RIE`);
    return undefined;
  }
  let hostPath: string;
  try {
    hostPath = await ensureRieBinary(input.platform, input.skipPull === true);
  } catch (err) {
    if (!warnedNoBinary.has(input.platform)) {
      warnedNoBinary.add(input.platform);
      logger.warn(
        safeMsg`Could not mount the Lambda Runtime Interface Emulator into container-image functions (${messageOf(err)}). ` +
          'They run as built, so only images that ship their own emulator (the AWS Lambda base images do) can be invoked.'
      );
    } else {
      logger.debug(safeMsg`RIE mount skipped for ${input.image}: ${messageOf(err)}`);
    }
    return undefined;
  }
  return {
    mount: { hostPath, containerPath: RIE_CONTAINER_PATH, readOnly: true },
    entryPoint: [RIE_CONTAINER_PATH],
    cmd: program,
  };
}

function isRieExecutable(path: string): boolean {
  return basename(path).startsWith(RIE_BASENAME);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function nonEmpty(v: readonly string[] | undefined): v is readonly string[] {
  return v !== undefined && v.length > 0;
}

/**
 * `docker run --entrypoint` drops the image's default CMD, so both must be passed to the RIE
 * explicitly.
 */
export async function inspectImageEntrypointCmd(
  image: string
): Promise<{ entrypoint: string[]; cmd: string[] }> {
  const args = ['image', 'inspect', '--format', '{{json .Config}}', dockerImageOperand(image)];
  let stdout: string;
  try {
    ({ stdout } = await runDockerStreaming(args, { streamLive: false }));
  } catch (err) {
    throw new Error(`docker image inspect failed: ${describeDockerFailure(err, args)}`);
  }
  const config = JSON.parse(stdout.trim()) as { Entrypoint?: unknown; Cmd?: unknown } | null;
  return {
    entrypoint: stringArray(config?.Entrypoint),
    cmd: stringArray(config?.Cmd),
  };
}

function stringArray(v: unknown): string[] {
  return Array.isArray(v) && v.every((s) => typeof s === 'string') ? (v as string[]) : [];
}

export async function ensureRieBinary(platform: string, skipPull: boolean): Promise<string> {
  const machine = ELF_MACHINE_BY_PLATFORM[platform];
  if (machine === undefined) throw new Error(`unsupported platform '${platform}'`);
  const root = rieCacheDirectory();
  if (root === undefined) throw new Error('no cache directory (HOME is not set)');
  const target = join(root, platform.replace('/', '-'), RIE_BASENAME);
  let run = inFlight.get(target);
  if (run === undefined) {
    run = (async (): Promise<string> => {
      if ((await isRegularFile(target)) && (await isElfFor(target, machine))) return target;
      await extractRie(platform, target, machine, skipPull);
      return target;
    })();
    inFlight.set(target, run);
    run.catch(() => inFlight.delete(target));
  }
  return run;
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await fs.lstat(path)).isFile();
  } catch {
    return false;
  }
}

async function isElfFor(path: string, machine: number): Promise<boolean> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(path, 'r');
    const header = Buffer.alloc(20);
    const { bytesRead } = await handle.read(header, 0, 20, 0);
    return (
      bytesRead === 20 &&
      header.readUInt32BE(0) === 0x7f454c46 &&
      header.readUInt16LE(18) === machine
    );
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function extractRie(
  platform: string,
  target: string,
  machine: number,
  skipPull: boolean
): Promise<void> {
  const logger = getLogger().child('rie');
  logger.info(
    skipPull
      ? safeMsg`Copying the Lambda Runtime Interface Emulator for ${platform} out of the local ${RIE_SOURCE_IMAGE} image (one time)...`
      : safeMsg`Fetching the Lambda Runtime Interface Emulator for ${platform} from ${RIE_SOURCE_IMAGE} (one time)...`
  );
  const dir = join(target, '..');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!skipPull) {
    const pullArgs = ['pull', '--platform', platform, dockerImageOperand(RIE_SOURCE_IMAGE)];
    try {
      await runDockerStreaming(pullArgs, { streamLive: false });
    } catch (err) {
      throw new Error(`docker pull failed: ${describeDockerFailure(err, pullArgs)}`);
    }
  }
  // `docker create` pulls a missing image itself, which --no-pull must not allow.
  const createArgs = [
    'create',
    ...(skipPull ? ['--pull', 'never'] : []),
    '--platform',
    platform,
    dockerImageOperand(RIE_SOURCE_IMAGE),
  ];
  let containerId: string;
  try {
    containerId = (await runDockerStreaming(createArgs, { streamLive: false })).stdout.trim();
  } catch (err) {
    throw new Error(`docker create failed: ${describeDockerFailure(err, createArgs)}`);
  }
  const tmp = join(dir, `.${RIE_BASENAME}.${process.pid}.${randomBytes(4).toString('hex')}`);
  try {
    const cpArgs = ['cp', `${containerId}:${RIE_SOURCE_PATH}`, tmp];
    try {
      await runDockerStreaming(cpArgs, { streamLive: false });
    } catch (err) {
      throw new Error(`docker cp failed: ${describeDockerFailure(err, cpArgs)}`);
    }
    // `docker cp` copies an image symlink as a symlink; never follow it into a host file (ELF
    // check, chmod, mount).
    if (!(await isRegularFile(tmp)) || !(await isElfFor(tmp, machine))) {
      throw new Error(`the copied ${RIE_SOURCE_PATH} is not a ${platform} executable`);
    }
    await fs.chmod(tmp, 0o755);
    await fs.rename(tmp, target);
  } finally {
    await fs.rm(tmp, { force: true, recursive: true }).catch(() => undefined);
    await runDockerStreaming(['rm', '-f', containerId], { streamLive: false }).catch(
      () => undefined
    );
  }
}
