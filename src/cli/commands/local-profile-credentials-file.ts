import { rmSync, writeSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { displayIdent } from '../../utils/display-safe.js';

export const CONTAINER_AWS_CREDENTIALS_PATH = '/cdkd-aws/credentials';

export interface ProfileCredentialsFile {
  hostPath: string;
  containerPath: string;
  profileName: string;
  dispose: () => Promise<void>;
  /** Hands the file to an owner that outlives this process: exit and signals no longer remove it. */
  release: () => void;
}

/** 128 + the signal number: what a shell reports for Node's default signal death. */
const GUARDED_SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
const guardSignalListeners = new Set<unknown>();

/**
 * Armed from `mkdtemp` until dispose or release. Node's default SIGINT / SIGTERM exit runs no
 * `finally`, and a signal listener suppresses that default, so a guard that is the only listener
 * removes the file and exits itself. Any other listener is assumed to end the process: its
 * teardown disposes the file once the containers stop, and the exit listener is the backstop.
 */
function armRemovalGuard(dir: string, hostPath: string): { disarm: () => void } {
  let armed = true;
  const removeNow = (): void => {
    if (!armed) return;
    try {
      rmSync(dir, { recursive: true, force: true });
      disarm();
    } catch {
      /** stays armed: the exit listener retries and reports */
    }
  };
  const onExit = (): void => {
    removeNow();
    if (!armed) return;
    disarm();
    try {
      writeSync(
        2,
        `The AWS credentials file cdkd wrote is NOT removed: delete ${displayIdent(hostPath)}.\n`
      );
    } catch {
      /** nothing left to report through */
    }
  };
  const onSignal = (signal: keyof typeof GUARDED_SIGNALS): void => {
    if (process.listeners(signal).some((l) => !guardSignalListeners.has(l))) return;
    removeNow();
    process.exit(GUARDED_SIGNALS[signal]);
  };
  const signalListeners = (Object.keys(GUARDED_SIGNALS) as (keyof typeof GUARDED_SIGNALS)[]).map(
    (signal) => {
      const listener = function cdkdProfileCredentialsGuard(): void {
        onSignal(signal);
      };
      guardSignalListeners.add(listener);
      process.on(signal, listener);
      return { signal, listener };
    }
  );
  process.on('exit', onExit);
  function disarm(): void {
    armed = false;
    process.removeListener('exit', onExit);
    for (const { signal, listener } of signalListeners) {
      process.removeListener(signal, listener);
      guardSignalListeners.delete(listener);
    }
  }
  return { disarm };
}

export async function writeProfileCredentialsFile(
  profileName: string,
  creds: { accessKeyId: string; secretAccessKey: string; sessionToken?: string },
  opts?: {
    taskId?: string;
    // Fires right after `mkdtemp`, before the write, so a signal handler knows the path; it must
    // only assign, never throw.
    onDirCreated?: (hostPath: string) => void;
    /**
     * Fires after a failed write removed the directory; not called if that `rm` failed and the
     * directory remains.
     */
    onDirRemoved?: (hostPath: string) => void;
  }
): Promise<ProfileCredentialsFile> {
  if (profileName === '') {
    throw new Error('writeProfileCredentialsFile: profile name must not be empty.');
  }
  if (/[\r\n[\]]/.test(profileName)) {
    throw new Error(
      `writeProfileCredentialsFile: profile name ${displayIdent(profileName)} contains a ` +
        `forbidden character (any of CR, LF, '[', ']' would corrupt the INI file or the ` +
        `docker -e env var).`
    );
  }
  const prefix = opts?.taskId ? `cdkd-profile-creds-${opts.taskId}-` : 'cdkd-profile-creds-';
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const hostPath = path.join(dir, 'credentials');
  const guard = armRemovalGuard(dir, hostPath);
  opts?.onDirCreated?.(hostPath);
  // cdkd-local-env-identity: this writer chooses NO identity — it renders the
  // credential set its caller hands it, so the verdict belongs at the four call
  // sites and each carries one. It is a site anyway because the file below is
  // bind-mounted into the container: whatever reaches here reaches the user's
  // code, through a LOWERCASE INI key that neither fence saw until issue #3250
  // item 7. A future call site passing the raw `process.env` triple — which
  // `--role-arn` has already overwritten — now fails this fence instead of
  // being silent.
  // cdkd-profile-display: FILE BYTES, not a terminal. This is the INI section
  // header the container's `fromIni({ profile: '<name>' })` matches on, so it
  // must be the name the user passed, byte for byte -- a `displayIdent` pass
  // here would make a legitimate non-ASCII profile unfindable inside the
  // container. What corrupts THIS artifact is `[` / `]` / CR / LF, and the
  // predicate above rejects all four before reaching this line (issue
  // go-to-k/cdkd#3377 draws the line between the two questions).
  const lines: string[] = [
    `[${profileName}]`,
    `aws_access_key_id = ${creds.accessKeyId}`,
    `aws_secret_access_key = ${creds.secretAccessKey}`,
  ];
  if (creds.sessionToken) {
    lines.push(`aws_session_token = ${creds.sessionToken}`);
  }
  try {
    await writeFile(hostPath, lines.join('\n') + '\n', { mode: 0o600 });
  } catch (err) {
    let removed = true;
    await rm(dir, { recursive: true, force: true }).catch(() => {
      removed = false;
    });
    if (removed) {
      guard.disarm();
      try {
        opts?.onDirRemoved?.(hostPath);
      } catch {
        /** the original error is what the caller needs */
      }
    }
    throw err;
  }
  return {
    hostPath,
    containerPath: CONTAINER_AWS_CREDENTIALS_PATH,
    profileName,
    dispose: async () => {
      await rm(dir, { recursive: true, force: true });
      guard.disarm();
    },
    release: guard.disarm,
  };
}

export function strandedProfileCredentialsNotice(hostPath: string | undefined): string | undefined {
  if (hostPath === undefined) return undefined;
  return (
    `The AWS credentials file mounted into the containers is NOT removed: ` +
    `delete ${displayIdent(hostPath)} once you tear them down.`
  );
}

/** `:ro` is required: a compromised handler must not tamper with the host-side credentials file. */
export function buildProfileCredentialsDockerArgs(
  file: ProfileCredentialsFile | undefined
): string[] {
  if (!file) return [];
  return [
    '-v',
    `${file.hostPath}:${file.containerPath}:ro`,
    '-e',
    `AWS_SHARED_CREDENTIALS_FILE=${file.containerPath}`,
    '-e',
    // cdkd-profile-display: a `docker run` ARGUMENT, not a terminal line. It
    // must agree byte-for-byte with the INI section header written above, or
    // the SDK inside the container looks up a profile the file does not carry.
    // The CR / LF half of `writeProfileCredentialsFile`'s validator exists for
    // exactly this argument. Should this value ever be RENDERED in a failure
    // message, that render is its own site and takes `displayIdent` --
    // `docker-argv-redaction.ts` owns the display side of a docker argv.
    `AWS_PROFILE=${file.profileName}`,
  ];
}
