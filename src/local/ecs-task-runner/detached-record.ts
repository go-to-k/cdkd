import { randomBytes } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
  rmdirSync,
  linkSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { removeKeptWorkloadTempDir } from 'cdk-local/internal';
import type { EcsRunState } from './types.js';

export const TASK_LABEL = 'io.cdkd.task-id';

export function taskLabels(taskId?: string): string[] {
  return taskId ? ['--label', `${TASK_LABEL}=${taskId}`] : [];
}

export interface TaskIdentity {
  taskId: string;
  target: string;
  mode: 'detach' | 'keep-running';
  createdAt: string;
  engine: string;
}

export interface TaskRecord extends TaskIdentity {
  version: 1;
  containers: string[];
  forwarders: string[];
  sidecar: string;
  network: string;
  volumes: string[];
  profileDir?: string;
  wiringDirs?: string[];
}

export function newTaskIdentity(
  target: string,
  mode: TaskIdentity['mode'],
  engine: string
): TaskIdentity {
  return {
    taskId: randomBytes(16).toString('hex'),
    target,
    mode,
    createdAt: new Date().toISOString(),
    engine,
  };
}

const taskPattern = /^[a-f0-9]{32}$/;

export function isTaskId(value: string): boolean {
  return taskPattern.test(value);
}
const dockerId = /^[a-f0-9]{64}$/;
const volumeName = /^cdkd-local-[a-zA-Z0-9_.-]+-[a-f0-9]{8}$/;
const wiringDirName = /^[a-z0-9-]+-(?:ca|truststore|resign)-[a-zA-Z0-9]{6}$/;

function directory(): string {
  return join(homedir(), '.cdkd', 'local', 'tasks');
}

function file(taskId: string): string {
  if (!taskPattern.test(taskId)) {
    throw new Error('Invalid task ID. Use the full ID from cdkd local list-tasks.');
  }
  return join(directory(), taskId + '.json');
}

function missing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT';
}

function isList(value: unknown, pattern: RegExp): value is string[] {
  return Array.isArray(value) && value.every((s) => typeof s === 'string' && pattern.test(s));
}

function validate(value: unknown, id: string): TaskRecord {
  const r = value as TaskRecord | null;
  if (
    !r ||
    r.version !== 1 ||
    r.taskId !== id ||
    typeof r.engine !== 'string' ||
    !r.engine ||
    typeof r.target !== 'string' ||
    typeof r.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(r.createdAt)) ||
    (r.mode !== 'detach' && r.mode !== 'keep-running') ||
    !isList(r.containers, dockerId) ||
    !r.containers.length ||
    !isList(r.forwarders, dockerId) ||
    !isList([r.network, r.sidecar], dockerId) ||
    !isList(r.volumes, volumeName) ||
    (r.profileDir !== undefined &&
      (typeof r.profileDir !== 'string' ||
        !new RegExp(`^cdkd-profile-creds-${id}-[a-zA-Z0-9]{6}$`).test(basename(r.profileDir)) ||
        resolve(r.profileDir) !== r.profileDir)) ||
    (r.wiringDirs !== undefined &&
      (!isList(r.wiringDirs, /./) ||
        r.wiringDirs.some((d) => !wiringDirName.test(basename(d)) || resolve(d) !== d)))
  ) {
    throw new Error(`Invalid local task record for ${id}. Check ${file(id)} before retrying.`);
  }
  return r;
}

/** No await between the state snapshot and the record handoff. */
export function recordTask(
  identity: TaskIdentity,
  state: EcsRunState,
  profilePath?: string,
  wiringDirs: readonly string[] = []
): void {
  const net = state.network;
  if (!net?.networkId || net.ownedByCaller)
    throw new Error('Missing dedicated Docker network ID. Cannot retain task.');
  const record = validate(
    {
      ...identity,
      version: 1,
      containers: state.startedContainers.map((c) => c.id),
      forwarders: state.forwarders.filter((f) => f.joined).map((f) => f.id),
      sidecar: net.sidecarContainerId,
      network: net.networkId,
      volumes: state.dockerVolumeNames,
      ...(profilePath && { profileDir: resolve(dirname(profilePath)) }),
      ...(wiringDirs.length > 0 && { wiringDirs: [...wiringDirs] }),
    },
    identity.taskId
  );
  const path = file(identity.taskId);
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  const temp = path + '.tmp';
  writeFileSync(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  try {
    linkSync(temp, path);
  } finally {
    unlinkSync(temp);
  }
}

export function readTask(id: string): TaskRecord | undefined {
  const path = file(id);
  let bytes: string;
  try {
    bytes = readFileSync(path, 'utf8');
  } catch (err) {
    if (missing(err)) return undefined;
    throw err;
  }
  let record: unknown;
  try {
    record = JSON.parse(bytes);
  } catch {
    throw new Error(`Cannot parse task record ${path}. Check the file before retrying.`);
  }
  return validate(record, id);
}

export function taskIds(): string[] {
  try {
    return readdirSync(directory())
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -5))
      .filter((id) => taskPattern.test(id));
  } catch (err) {
    if (missing(err)) return [];
    throw err;
  }
}

export function forgetTask(id: string): void {
  try {
    unlinkSync(file(id));
  } catch (err) {
    if (!missing(err)) throw err;
  }
}

/** Delete only the generated file; never recurse on a path read from disk. */
export function removeProfile(record: TaskRecord): void {
  const dir = record.profileDir;
  if (!dir) return;
  try {
    if (!lstatSync(dir).isDirectory())
      throw new Error('Unexpected credentials directory. Refusing to follow a link.');
    if (dirname(dir) !== resolve(tmpdir())) {
      throw new Error('Temporary directory changed. Retry with the original TMPDIR.');
    }
    try {
      unlinkSync(join(dir, 'credentials'));
    } catch (err) {
      if (!missing(err)) throw err;
    }
    rmdirSync(dir);
  } catch (err) {
    if (!missing(err)) throw err;
  }
}

export function removeWiringDirs(record: TaskRecord): void {
  const failures: string[] = [];
  for (const dir of record.wiringDirs ?? []) {
    try {
      lstatSync(dir);
    } catch (err) {
      if (missing(err)) continue;
    }
    try {
      removeKeptWorkloadTempDir(dir);
    } catch (err) {
      failures.push((err as Error).message);
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
}
