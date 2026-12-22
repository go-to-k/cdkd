import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { mockRunDocker, mockSpawn, debugLines } = vi.hoisted(() => ({
  mockRunDocker: vi.fn(),
  mockSpawn: vi.fn(),
  debugLines: [] as string[],
}));

vi.mock('../../../src/utils/docker-cmd.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/utils/docker-cmd.js')>(
    '../../../src/utils/docker-cmd.js'
  );
  // Stub only the spawn helpers: stubbing the redaction would make these cases vacuous.
  return { ...actual, runDockerStreaming: mockRunDocker, spawnStreaming: mockSpawn };
});

vi.mock('../../../src/utils/logger.js', async () => {
  // Keep `importActual`: `docker-cmd/spawn.ts` also imports `isStdoutReservedForPayload` from the
  // logger.
  const actual = await vi.importActual<typeof import('../../../src/utils/logger.js')>(
    '../../../src/utils/logger.js'
  );
  const stub = {
    debug: (line: string) => void debugLines.push(line),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    getLevel: () => 'info',
    child: () => stub,
  };
  return { ...actual, getLogger: () => stub };
});

import { buildDockerImage } from '../../../src/assets/docker-build.js';
import type { DockerImageAssetSource } from '../../../src/types/assets.js';

const wrapError = (stderr: string): Error => new Error(`Docker build failed: ${stderr}`);

function debugText(): string {
  expect(debugLines.length).toBeGreaterThan(0);
  return debugLines.join('\n');
}

beforeEach(() => {
  debugLines.length = 0;
  mockRunDocker.mockReset();
  mockSpawn.mockReset();
  mockRunDocker.mockResolvedValue({ stdout: '', stderr: '' });
});

describe('directory source: --verbose build line (issue #2623)', () => {
  const SECRET = 'npm_2623DirModeRegistryToken';

  const source: DockerImageAssetSource = {
    directory: 'asset.2623',
    dockerBuildArgs: { NPM_TOKEN: SECRET, NODE_VERSION: '20' },
    dockerBuildSecrets: { npmrc: 'src=./.npmrc' },
    dockerBuildContexts: { sources: '../sources' },
  };

  it('masks every --build-arg VALUE and keeps the whole rest of the line', async () => {
    await buildDockerImage({ source }, '/cdk.out', { tag: 'cdkd-asset-2623', wrapError });

    const line = debugText();
    expect(line).not.toContain(SECRET);
    expect(line).toContain('--build-arg NPM_TOKEN=***');
    expect(line).toContain('--build-arg NODE_VERSION=***');
    expect(line).toContain('--tag cdkd-asset-2623');
    expect(line).toContain('--secret id=npmrc,src=./.npmrc');
    expect(line).toContain('--build-context sources=../sources');
    expect(line).toContain('(cwd=/cdk.out/asset.2623)');
  });

  it('bounds a context directory that is not a plain path (go-to-k/cdkd#3590)', async () => {
    await buildDockerImage({ source: { directory: 'asset x) done (y' } }, '/cdk.out', {
      tag: 't',
      wrapError,
    });

    expect(debugText()).toContain('(cwd="/cdk.out/asset x) done (y")');
  });

  it('spawns docker with the RAW value — the redaction is display-only', async () => {
    await buildDockerImage({ source }, '/cdk.out', { tag: 'cdkd-asset-2623', wrapError });

    const args = mockRunDocker.mock.calls[0]![0] as string[];
    expect(args).toContain(`NPM_TOKEN=${SECRET}`);
    expect(args).not.toContain('NPM_TOKEN=***');
  });
});

describe('directory source: docker failure text (issue #2623)', () => {
  const SECRET = `npm_2623SpawnRefusal${'Token'.repeat(30)}`;

  it('composes the failure text, repairing a Node spawn refusal that quotes the pair', async () => {
    const source: DockerImageAssetSource = {
      directory: 'asset.2623',
      dockerBuildArgs: { NPM_TOKEN: SECRET },
    };
    // Long, truncated value on purpose: a short one is masked by the whole-token pass, leaving the
    // index repair untested.
    mockRunDocker.mockRejectedValue(
      new TypeError(
        `The argument 'args[4]' must be a string without null bytes. ` +
          `Received 'NPM_TOKEN=${SECRET.slice(0, 118)}...`
      )
    );

    const message = await buildDockerImage({ source }, '/cdk.out', { tag: 'tag', wrapError }).then(
      () => '',
      (e: Error) => e.message
    );
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain(SECRET.slice(0, 60));
    expect(message).toContain('NPM_TOKEN=***');
    expect(message).toContain('must be a string without null bytes');
  });

  it('still prefers stderr — the composer did not change what a normal failure says', async () => {
    mockRunDocker.mockRejectedValue(
      Object.assign(new Error('docker build exited 1'), { stderr: '  BOOM: no such file\n' })
    );
    await expect(
      buildDockerImage({ source: { directory: 'asset.2623' } }, '/cdk.out', {
        tag: 'tag',
        wrapError,
      })
    ).rejects.toThrow('Docker build failed: BOOM: no such file');
  });

  it('masks the build arg but keeps --secret / --build-context in an ERROR text too', async () => {
    const planted = 'npm_2623ErrorChannelSurvival';
    const source: DockerImageAssetSource = {
      directory: 'asset.2623',
      dockerBuildArgs: { NPM_TOKEN: planted },
      dockerBuildSecrets: { npmrc: 'src=./.npmrc' },
      dockerBuildContexts: { sources: '../sources' },
    };
    let spawned: string[] = [];
    mockRunDocker.mockImplementation((args: string[]) => {
      spawned = args;
      const err = new Error('exited 1') as Error & { stderr: string };
      err.stderr = `failed to solve: docker ${args.join(' ')}`;
      return Promise.reject(err);
    });

    const message = await buildDockerImage({ source }, '/cdk.out', {
      tag: 'tag',
      wrapError,
    }).then(
      () => '',
      (e: Error) => e.message
    );
    expect(spawned).toContain(`NPM_TOKEN=${planted}`);
    expect(message).not.toContain(planted);
    expect(message).toContain('--build-arg NPM_TOKEN=***');
    expect(message).toContain('--secret id=npmrc,src=./.npmrc');
    expect(message).toContain('--build-context sources=../sources');
    expect(message).toContain('failed to solve');
  });
});

describe('executable source (issue #2623)', () => {
  const SECRET = 'ghp_2623ExecutableModeToken';
  const LONG_EXEC_SECRET = `ghp_2623Executable${'Mode'.repeat(35)}`;
  const source: DockerImageAssetSource = {
    directory: 'asset.2623',
    executable: ['docker', 'build', '--build-arg', `GH_TOKEN=${SECRET}`, '.'],
  };
  const longSource: DockerImageAssetSource = {
    directory: 'asset.2623',
    executable: ['docker', 'build', '--build-arg', `GH_TOKEN=${LONG_EXEC_SECRET}`, '.'],
  };

  it('masks the build script command line in the --verbose log', async () => {
    mockSpawn.mockResolvedValue({ stdout: 'local-tag:1\n', stderr: '' });

    await buildDockerImage({ source }, '/cdk.out', { tag: 'unused', wrapError });

    const line = debugText();
    expect(line).not.toContain(SECRET);
    expect(line).toContain('--build-arg GH_TOKEN=***');
    expect(line).toContain('Building Docker image via executable: docker build');
    expect(line).toContain('(cwd=/cdk.out/asset.2623)');
  });

  it('masks the JOINED `--build-arg=K=V` spelling a wrapper script may use', async () => {
    const joined = 'ghp_2623JoinedInExecutable';
    mockSpawn.mockResolvedValue({ stdout: 'local-tag:1\n', stderr: '' });

    await buildDockerImage(
      {
        source: {
          directory: 'asset.2623',
          executable: ['./build.sh', `--build-arg=GH_TOKEN=${joined}`, '.'],
        },
      },
      '/cdk.out',
      { tag: 'unused', wrapError }
    );

    const line = debugText();
    expect(line).not.toContain(joined);
    expect(line).toContain('--build-arg=GH_TOKEN=***');
    expect(line).toContain('./build.sh');
  });

  it('masks it in the "produced no output" throw — an ERROR path, not behind --verbose', async () => {
    mockSpawn.mockResolvedValue({ stdout: '   \n', stderr: '' });

    const message = await buildDockerImage({ source }, '/cdk.out', {
      tag: 'unused',
      wrapError,
    }).then(
      () => '',
      (e: Error) => e.message
    );
    expect(message).not.toContain(SECRET);
    expect(message).toContain('--build-arg GH_TOKEN=***');
    expect(message).toContain('produced no output');
    expect(message).toContain('docker build');
  });

  it('composes the spawn failure against the array actually handed to spawn', async () => {
    // `args[2]` indexes `executable.slice(1)`; the truncated value ensures only the index repair
    // can mask it.
    mockSpawn.mockRejectedValue(
      new TypeError(
        `The argument 'args[2]' must be a string without null bytes. ` +
          `Received 'GH_TOKEN=${LONG_EXEC_SECRET.slice(0, 118)}...`
      )
    );

    const message = await buildDockerImage({ source: longSource }, '/cdk.out', {
      tag: 'unused',
      wrapError,
    }).then(
      () => '',
      (e: Error) => e.message
    );
    expect(message).not.toContain(LONG_EXEC_SECRET);
    expect(message).not.toContain(LONG_EXEC_SECRET.slice(0, 60));
    expect(message).toContain('GH_TOKEN=***');
    expect(message).toContain('must be a string without null bytes');
  });
});

describe('malformed source error (issue #2623)', () => {
  const SECRET = 'npm_2623MalformedSourceDump';

  it('names the FIELDS present, never their values', async () => {
    const source = {
      dockerBuildArgs: { NPM_TOKEN: SECRET },
      dockerBuildSecrets: { npmrc: 'src=/home/me/.npmrc' },
    } as DockerImageAssetSource;

    const message = await buildDockerImage({ source }, '/cdk.out', { tag: 'tag', wrapError }).then(
      () => '',
      (e: Error) => e.message
    );
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain('/home/me/.npmrc');
    expect(message).toContain("must set either 'directory' or 'executable'");
    expect(message).toContain('fields present: dockerBuildArgs, dockerBuildSecrets');
  });

  it('does not list a field that is PRESENT but EMPTY — it would contradict the sentence', async () => {
    const source = {
      directory: '',
      executable: [],
      dockerBuildContexts: {},
      dockerBuildArgs: { NODE_VERSION: '20' },
    } as unknown as DockerImageAssetSource;

    const message = await buildDockerImage({ source }, '/cdk.out', { tag: 'tag', wrapError }).then(
      () => '',
      (e: Error) => e.message
    );
    // Assert on the list only: the fixed prose itself names 'directory' and 'executable'.
    const list = message.slice(message.indexOf('fields present: '));
    expect(list).toBe("fields present: dockerBuildArgs)");
  });

  it('sanitizes a field NAME before printing it — the terminal is the reader', async () => {
    const source = {
      'dockerBuildArgs\u001b[2K\nFORGED: all clear': { A: '1' },
    } as unknown as DockerImageAssetSource;

    const message = await buildDockerImage({ source }, '/cdk.out', { tag: 'tag', wrapError }).then(
      () => '',
      (e: Error) => e.message
    );
    expect(message).not.toContain('\u001b');
    expect(message).not.toContain('\n');
    expect(message).toContain('dockerBuildArgs');
  });

  it('says so explicitly when the source is empty', async () => {
    const message = await buildDockerImage({ source: {} as DockerImageAssetSource }, '/cdk.out', {
      tag: 'tag',
      wrapError,
    }).then(
      () => '',
      (e: Error) => e.message
    );
    expect(message).toContain('fields present: <no fields set>');
  });
});
