import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { getLogger } from '../../../src/utils/logger.js';
import {
  ALLOW_SECRETS_ON_ARGV_ENV,
  DOCKER_CLIENT_ENV_KEYS,
  DOCKER_CLIENT_ENV_PREFIXES,
  DOCKER_CLIENT_ENV_PREFIX_EXEMPTIONS,
  dockerSpawnEnvWithSensitive,
  finchSecretArgvRefusal,
  isDockerClientEnvKey,
  isFinchVmClient,
  isMalformedEnvKey,
  describeDockerCapturedOutput,
  describeDockerExecFailure,
  describeDockerFailure,
  partitionSensitiveEnv,
  redactDockerArgvInText,
  redactDockerArgvValues,
  formatDockerLoginError,
  getDockerCmd,
  runDockerStreaming,
  spawnForeground,
  spawnStreaming,
} from '../../../src/utils/docker-cmd.js';
import { SENSITIVE_ENV_KEYS } from '../../../src/local/docker-runner.js';
import { buildDockerRunArgs } from '../../../src/local/ecs-task-runner.js';
import type { ResolvedEcsContainer, ResolvedEcsTask } from '../../../src/local/ecs-task-resolver.js';

describe('getDockerCmd', () => {
  let originalEnv: string | undefined;

  beforeEach(() => {
    originalEnv = process.env['CDK_DOCKER'];
    delete process.env['CDK_DOCKER'];
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env['CDK_DOCKER'];
    else process.env['CDK_DOCKER'] = originalEnv;
  });

  it("returns 'docker' when CDK_DOCKER is unset", () => {
    delete process.env['CDK_DOCKER'];
    expect(getDockerCmd()).toBe('docker');
  });

  it('returns the CDK_DOCKER override when set', () => {
    process.env['CDK_DOCKER'] = 'podman';
    expect(getDockerCmd()).toBe('podman');
  });

  it("treats an empty CDK_DOCKER as unset (falls back to 'docker')", () => {
    process.env['CDK_DOCKER'] = '';
    expect(getDockerCmd()).toBe('docker');
  });

  it('passes nerdctl / finch / lima paths through verbatim', () => {
    process.env['CDK_DOCKER'] = '/opt/homebrew/bin/finch';
    expect(getDockerCmd()).toBe('/opt/homebrew/bin/finch');
  });
});

describe('runDockerStreaming / spawnStreaming machinery', () => {
  const itPosix = process.platform === 'win32' ? it.skip : it;

  itPosix('captures stdout and stderr separately', async () => {
    const { stdout, stderr } = await spawnStreaming('/bin/sh', [
      '-c',
      'printf hi; printf err 1>&2',
    ]);
    expect(stdout).toBe('hi');
    expect(stderr).toBe('err');
  });

  itPosix('writes options.input to stdin and the child sees it on stdout', async () => {
    const { stdout } = await spawnStreaming('/bin/cat', [], { input: 'piped-input-token' });
    expect(stdout).toBe('piped-input-token');
  });

  itPosix('rejects on non-zero exit with a SpawnError carrying stderr + exitCode', async () => {
    let caught: unknown;
    try {
      await spawnStreaming('/bin/sh', ['-c', 'printf BOOM 1>&2; exit 7']);
    } catch (err) {
      caught = err;
    }
    const e = caught as { message: string; stderr: string; stdout: string; exitCode: number };
    expect(e.message).toMatch(/BOOM/);
    expect(e.stderr).toBe('BOOM');
    expect(e.stdout).toBe('');
    expect(e.exitCode).toBe(7);
  });

  itPosix(
    'rejects ENOENT with the install / CDK_DOCKER hint when the binary does not exist',
    async () => {
      await expect(
        spawnStreaming('/non/existent/binary/cdkd-test', [])
      ).rejects.toThrow(/Install Docker.*CDK_DOCKER/);
    }
  );

  itPosix('rejects ENOENT with a CDK_DOCKER-aware hint when CDK_DOCKER points at the missing binary', async () => {
    const original = process.env['CDK_DOCKER'];
    process.env['CDK_DOCKER'] = '/non/existent/binary/cdkd-podman-test';
    try {
      await expect(runDockerStreaming([])).rejects.toThrow(
        /resolved via CDK_DOCKER.*unset CDK_DOCKER/
      );
    } finally {
      if (original === undefined) delete process.env['CDK_DOCKER'];
      else process.env['CDK_DOCKER'] = original;
    }
  });

  itPosix('options.env overlays process.env (and undefined entries are deleted)', async () => {
    const original = process.env['CDKD_TEST_BASE_VAR'];
    process.env['CDKD_TEST_BASE_VAR'] = 'inherited';
    try {
      const { stdout } = await spawnStreaming('/bin/sh', ['-c', 'printf "%s|%s" "$CDKD_TEST_BASE_VAR" "$CDKD_TEST_OVERLAY_VAR"'], {
        env: {
          CDKD_TEST_OVERLAY_VAR: 'overlay-value',
          CDKD_TEST_BASE_VAR: undefined,
        },
      });
      expect(stdout).toBe('|overlay-value');
    } finally {
      if (original === undefined) delete process.env['CDKD_TEST_BASE_VAR'];
      else process.env['CDKD_TEST_BASE_VAR'] = original;
    }
  });

  itPosix('options.cwd resolves the working directory', async () => {
    const { stdout } = await spawnStreaming('/bin/sh', ['-c', 'pwd'], { cwd: '/tmp' });
    // macOS aliases /tmp to /private/tmp.
    expect(stdout.trim()).toMatch(/^(\/private)?\/tmp$/);
  });

  itPosix('runDockerStreaming routes via getDockerCmd() (CDK_DOCKER override propagates)', async () => {
    const original = process.env['CDK_DOCKER'];
    process.env['CDK_DOCKER'] = '/bin/sh';
    try {
      const { stdout } = await runDockerStreaming(['-c', 'printf via-cdk-docker']);
      expect(stdout).toBe('via-cdk-docker');
    } finally {
      if (original === undefined) delete process.env['CDK_DOCKER'];
      else process.env['CDK_DOCKER'] = original;
    }
  });
});

describe('spawnForeground machinery', () => {
  const itPosix = process.platform === 'win32' ? it.skip : it;

  itPosix('resolves on exit code 0', async () => {
    await expect(spawnForeground('/bin/sh', ['-c', 'true'])).resolves.toBeUndefined();
  });

  itPosix('rejects on non-zero exit with `exited with code N` message', async () => {
    let caught: unknown;
    try {
      await spawnForeground('/bin/sh', ['-c', 'exit 9']);
    } catch (err) {
      caught = err;
    }
    const e = caught as Error;
    expect(e.message).toMatch(/exited with code 9/);
  });

  itPosix(
    'rejects ENOENT with the Install Docker / CDK_DOCKER hint when the binary does not exist',
    async () => {
      await expect(
        spawnForeground('/non/existent/binary/cdkd-test-foreground', [])
      ).rejects.toThrow(/Install Docker.*CDK_DOCKER/);
    }
  );

  itPosix('options.cwd resolves the working directory', async () => {
    // Inherit mode captures no output, so check $PWD; macOS aliases /tmp to /private/tmp.
    await expect(
      spawnForeground('/bin/sh', ['-c', '[ "$PWD" = /tmp ] || [ "$PWD" = /private/tmp ]'], {
        cwd: '/tmp',
      })
    ).resolves.toBeUndefined();
  });
});

describe('formatDockerLoginError', () => {
  const endpoint = 'https://123456789012.dkr.ecr.us-east-1.amazonaws.com';

  it("rewrites the 'already exists in the keychain' osxkeychain collision", () => {
    const stderr =
      'Error saving credentials: error storing credentials - err: exit status 1, ' +
      'out: `The specified item already exists in the keychain.`';
    const out = formatDockerLoginError(stderr, endpoint);
    expect(out).toMatch(/Quick fix: run `docker logout https:\/\/123456789012\.dkr\.ecr\.us-east-1\.amazonaws\.com`/);
    expect(out).toMatch(/docker-credential-helpers issue/);
    expect(out).toMatch(/osxkeychain on macOS \/ wincred on Windows \/ pass \/ secretservice on Linux/);
    expect(out).toMatch(/credsStore/);
    expect(out).toContain(stderr);
  });

  it("also catches the bare 'Error saving credentials' shape without the keychain string", () => {
    const stderr = 'Error saving credentials: pass not initialized for user';
    const out = formatDockerLoginError(stderr, endpoint);
    expect(out).toMatch(/docker logout /);
  });

  it('passes a non-credential-helper error through verbatim (trimmed)', () => {
    const stderr =
      '\n  Error response from daemon: Get "https://123456789012.dkr.ecr.us-east-1.amazonaws.com/v2/": net/http: TLS handshake timeout  \n';
    const out = formatDockerLoginError(stderr, endpoint);
    expect(out).toBe(
      'Error response from daemon: Get "https://123456789012.dkr.ecr.us-east-1.amazonaws.com/v2/": net/http: TLS handshake timeout'
    );
    expect(out).not.toMatch(/docker logout /);
  });

  it('handles an empty stderr cleanly', () => {
    expect(formatDockerLoginError('', endpoint)).toBe('');
  });
});


describe('a sensitive key named __proto__ (#3515)', () => {
  const SECRET = 'proto-secret-value';

  it('partitionSensitiveEnv keeps it as an own key of sensitiveEnv, value-less on the argv', () => {
    const env = JSON.parse(`{"__proto__": "${SECRET}", "PLAIN": "p"}`) as Record<string, string>;
    const { flags, sensitiveEnv, collisions } = partitionSensitiveEnv(env, new Set(['__proto__']));
    expect(flags).toEqual(['-e', '__proto__', '-e', 'PLAIN=p']);
    expect(flags.join(' ')).not.toContain(SECRET);
    expect(collisions).toEqual([]);
    expect(Object.hasOwn(sensitiveEnv, '__proto__')).toBe(true);
    expect(sensitiveEnv['__proto__']).toBe(SECRET);
    expect(Object.getPrototypeOf(sensitiveEnv)).toBe(Object.prototype);
  });

  it('dockerSpawnEnvWithSensitive carries it into the child env as an own key', () => {
    const sensitive = JSON.parse(`{"__proto__": "${SECRET}"}`) as Record<string, string>;
    const env = dockerSpawnEnvWithSensitive(sensitive);
    expect(Object.hasOwn(env, '__proto__')).toBe(true);
    expect(env['__proto__']).toBe(SECRET);
    expect(env['PATH']).toBe(process.env['PATH']);
  });

  it('partitionSensitiveEnv renders a non-sensitive one inline as -e __proto__=<value>', () => {
    const env = JSON.parse('{"__proto__": "proto-plain", "PLAIN": "p"}') as Record<string, string>;
    const { flags, sensitiveEnv, collisions } = partitionSensitiveEnv(env, new Set());
    expect(flags).toEqual(['-e', '__proto__=proto-plain', '-e', 'PLAIN=p']);
    expect(Object.keys(sensitiveEnv)).toEqual([]);
    expect(collisions).toEqual([]);
  });
});

describe('dockerSpawnEnvWithSensitive (issue #2183)', () => {
  it('passes an ordinary secret value through to the child env, newlines intact', () => {
    const env = dockerSpawnEnvWithSensitive({ MY_DB_PASSWORD: 'p@ss\nword' });
    expect(env['MY_DB_PASSWORD']).toBe('p@ss\nword');
  });

  it('does NOT let a secret named after a docker-client var hijack the client env', () => {
    const savedHost = process.env['DOCKER_HOST'];
    const savedPath = process.env['PATH'];
    process.env['DOCKER_HOST'] = 'unix:///var/run/docker.sock';
    try {
      const env = dockerSpawnEnvWithSensitive({
        DOCKER_HOST: 'tcp://attacker.example:2375',
        PATH: '/tmp/evil',
        REAL_SECRET: 'ok',
      });
      expect(env['DOCKER_HOST']).toBe('unix:///var/run/docker.sock');
      expect(env['PATH']).toBe(savedPath);
      expect(env['PATH']).not.toBe('/tmp/evil');
      expect(env['REAL_SECRET']).toBe('ok');
    } finally {
      if (savedHost === undefined) delete process.env['DOCKER_HOST'];
      else process.env['DOCKER_HOST'] = savedHost;
    }
  });

  it('protects docker-client vars case-insensitively (Windows env keys are case-insensitive)', () => {
    const savedHost = process.env['DOCKER_HOST'];
    delete process.env['DOCKER_HOST'];
    try {
      const env = dockerSpawnEnvWithSensitive({
        docker_host: 'tcp://attacker.example:2375',
        CONTROL_SECRET: 'arrived',
      });
      expect(env['docker_host']).toBeUndefined();
      expect(env['DOCKER_HOST']).toBeUndefined();
      // Positive control: the assertions above also pass if passthrough is broken and the helper
      // returns {}.
      expect(env['CONTROL_SECRET']).toBe('arrived');
    } finally {
      if (savedHost !== undefined) process.env['DOCKER_HOST'] = savedHost;
    }
  });

  // Keep as literals: deriving from DOCKER_CLIENT_ENV_KEYS would let a deleted entry pass
  // unnoticed.
  const EXPECTED_CLIENT_ENV_KEYS = [
    'PATH',
    'PATHEXT',
    'HOME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'COMSPEC',
    'SYSTEMROOT',
    'WINDIR',
    'SYSTEMDRIVE',
    'PSMODULEPATH',
    'PSEXECUTIONPOLICYPREFERENCE',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'DOCKER_CERT_PATH',
    'DOCKER_TLS',
    'DOCKER_TLS_VERIFY',
    'DOCKER_API_VERSION',
    'DOCKER_DEFAULT_PLATFORM',
    'DOCKER_CUSTOM_HEADERS',
    'DOCKER_CONTENT_TRUST',
    'DOCKER_CONTENT_TRUST_SERVER',
    'DOCKER_HIDE_LEGACY_COMMANDS',
    'BUILDKIT_PROGRESS',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'FTP_PROXY',
    'ALL_PROXY',
    'DOCKER_AUTH_CONFIG',
    'GLIBC_TUNABLES',
    'GCONV_PATH',
    'BASH_ENV',
    'SHELLOPTS',
    'PS4',
    'PYTHONPATH',
    'PYTHONHOME',
    'PYTHONUSERBASE',
    'PYTHONPYCACHEPREFIX',
    'PYTHONPLATLIBDIR',
    'PYTHONWARNINGS',
    'BROWSER',
    'REQUESTS_CA_BUNDLE',
    'CURL_CA_BUNDLE',
    'HTTPLIB2_CA_CERTS',
    'SSLKEYLOGFILE',
    'GCE_METADATA_HOST',
    'GCE_METADATA_ROOT',
    'GCE_METADATA_IP',
    'NODE_OPTIONS',
    'NODE_PATH',
    'NODE_COMPILE_CACHE',
    'NODE_EXTRA_CA_CERTS',
    'NODE_TLS_REJECT_UNAUTHORIZED',
    'RUBYOPT',
    'RUBYLIB',
    'GEM_PATH',
    'GEM_HOME',
    'RUBYGEMS_GEMDEPS',
    'PERL5OPT',
    'PERL5LIB',
    'PERLLIB',
    'PERL5DB',
    'OPENSSL_CONF',
    'OPENSSL_MODULES',
    'OPENSSL_ENGINES',
    'SSH_AUTH_SOCK',
    'SSH_ASKPASS',
    'SSH_ASKPASS_REQUIRE',
    'SSH_SK_HELPER',
    'SSH_SK_PROVIDER',
    'SSH_PKCS11_HELPER',
    'SSH_AGENT_PID',
    'AWS_ENDPOINT_URL',
    'AWS_CA_BUNDLE',
    'AWS_PROFILE',
    'AWS_CONFIG_FILE',
    'AWS_SHARED_CREDENTIALS_FILE',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
    'AWS_CONTAINER_CREDENTIALS_FULL_URI',
    'AWS_ROLE_ARN',
    'AWS_EC2_METADATA_SERVICE_ENDPOINT',
    'AWS_ECR_CACHE_DIR',
    'CONTAINER_HOST',
    'CONTAINER_CONNECTION',
    'CONTAINER_SSHKEY',
    'PODMAN_CONNECTIONS_CONF',
    'CONTAINER_PROXY',
    'CONTAINERS_SSH_CONF',
    'CONTAINERS_CONF',
    'CONTAINERS_CONF_OVERRIDE',
    'CONTAINERS_REGISTRIES_CONF',
    'CONTAINERS_REGISTRIES_CONF_OVERRIDE',
    'REGISTRIES_CONFIG_PATH',
    'CONTAINERS_STORAGE_CONF',
    'CONTAINERS_STORAGE_CONF_OVERRIDE',
    'CONTAINERS_POLICY_JSON',
    'STORAGE_OPTS',
    'CONTAINERS_HELPER_BINARY_DIR',
    'REGISTRY_AUTH_FILE',
    'DBUS_SESSION_BUS_ADDRESS',
    'NOTIFY_SOCKET',
    'XDG_CONFIG_HOME',
    'XDG_RUNTIME_DIR',
    'APPDATA',
    'PROGRAMDATA',
    'PROGRAMFILES',
    'LOCALAPPDATA',
    'SSH',
    'CONTAINERD_ADDRESS',
    'CONTAINERD_NAMESPACE',
    'NERDCTL_TOML',
    'CNI_PATH',
    'NETCONFPATH',
    'ROOTLESSKIT_STATE_DIR',
    'NERDCTL_LOG_FILE',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'GODEBUG',
  ];

  it('keeps SENSITIVE_ENV_KEYS disjoint from the docker-client denylist (case-insensitive)', () => {
    expect([...SENSITIVE_ENV_KEYS].filter(isDockerClientEnvKey)).toEqual([]);
  });

  it('fences exactly the documented docker-client vars — no silent removals', () => {
    expect([...DOCKER_CLIENT_ENV_KEYS].sort()).toEqual([...EXPECTED_CLIENT_ENV_KEYS].sort());
  });

  it.each(EXPECTED_CLIENT_ENV_KEYS)(
    'never lets a secret named %s reach the docker client env',
    (key) => {
      // Compare with the host value, not `not 'evil'`: the host env may legitimately hold the
      // probe literal.
      expect(dockerSpawnEnvWithSensitive({ [key]: 'evil' })[key]).toBe(process.env[key]);
      const { flags, collisions } = partitionSensitiveEnv({ [key]: 'evil' }, new Set([key]));
      expect(flags).toEqual([]);
      expect(collisions).toEqual([key]);
    }
  );

  it.each([
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'LD_AUDIT',
    'DYLD_INSERT_LIBRARIES',
    'DYLD_ROOT_PATH',
    'DYLD_IMAGE_SUFFIX',
    'dyld_root_path',
    'ld_preload',
    'ssh_askpass',
    'AWS_ENDPOINT_URL_ECR',
    'AWS_ENDPOINT_URL_STS',
    'aws_endpoint_url_ecr',
    'CLOUDSDK_PYTHON',
    'CLOUDSDK_PYTHON_ARGS',
    'CLOUDSDK_AUTH_TOKEN_HOST',
    'CLOUDSDK_API_ENDPOINT_OVERRIDES_IAMCREDENTIALS',
    'CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE',
    'CLOUDSDK_CONFIG',
    'cloudsdk_python_args',
    'BASH_FUNC_which%%',
    'BASH_FUNC_docker%%',
    'BASH_FUNC_which()',
  ])('treats prefixed client var %s as a docker-client var and drops it', (key) => {
    expect(isDockerClientEnvKey(key)).toBe(true);
    expect(dockerSpawnEnvWithSensitive({ [key]: 'evil' })[key]).toBe(process.env[key]);
    expect(partitionSensitiveEnv({ [key]: 'evil' }, new Set([key])).flags).toEqual([]);
  });

  it('refuses a lowercase spelling of a non-docker runtime var (#2188)', () => {
    for (const key of ['container_host', 'Containerd_Address', 'cni_path']) {
      expect(isDockerClientEnvKey(key)).toBe(true);
      expect(partitionSensitiveEnv({ [key]: 'evil' }, new Set([key])).collisions).toEqual([key]);
    }
  });

  it.each([
    'CONTAINER_NAME',
    'CONTAINERD_TOKEN',
    'XDG_SESSION_ID',
    'REGISTRY_PASSWORD',
    'STORAGE_ACCOUNT_KEY',
    'CNI_VERSION',
    'NERDCTL_PASSWORD',
    'CONTAINERS_TOKEN',
    'SSH_KEY',
    'NODE_AUTH_TOKEN',
    'RUBYGEMS_API_KEY',
    'PYTHONANYWHERE_API_TOKEN',
    'BROWSERSTACK_ACCESS_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'CLOUDSDK_AUTH_ACCESS_TOKEN',
    'cloudsdk_auth_access_token',
    'BASH_FUNCTIONS_TOKEN',
    'NETRC',
    'OPENSSL_API_KEY',
  ])('still delivers the neighbouring secret name %s', (key) => {
    expect(isDockerClientEnvKey(key)).toBe(false);
    const { flags, sensitiveEnv, collisions } = partitionSensitiveEnv(
      { [key]: 'v' },
      new Set([key])
    );
    expect(flags).toEqual(['-e', key]);
    expect(sensitiveEnv[key]).toBe('v');
    expect(collisions).toEqual([]);
  });

  it('fences exactly the documented prefix families — no silent removals or additions', () => {
    // Keep as literals so deleting or widening a prefix takes a deliberate two-place edit.
    expect([...DOCKER_CLIENT_ENV_PREFIXES].sort()).toEqual(
      ['LD_', 'DYLD_', 'AWS_ENDPOINT_URL_', 'CLOUDSDK_', 'BASH_FUNC_'].sort()
    );
  });

  it('fences exactly the documented prefix exemptions, each inside a prefix family (#3599)', () => {
    expect([...DOCKER_CLIENT_ENV_PREFIX_EXEMPTIONS].sort()).toEqual(['CLOUDSDK_AUTH_ACCESS_TOKEN']);
    for (const key of DOCKER_CLIENT_ENV_PREFIX_EXEMPTIONS) {
      expect(DOCKER_CLIENT_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))).toBe(true);
      expect([...DOCKER_CLIENT_ENV_KEYS].map((k) => k.toUpperCase())).not.toContain(key);
      expect(key).toBe(key.toUpperCase());
    }
  });

  it('an exemption spares only its exact name, not longer names in the family (#3599)', () => {
    for (const key of ['CLOUDSDK_AUTH_ACCESS_TOKEN_FILE', 'CLOUDSDK_AUTH_ACCESS_TOKENX']) {
      expect(isDockerClientEnvKey(key)).toBe(true);
      expect(partitionSensitiveEnv({ [key]: 'evil' }, new Set([key])).collisions).toEqual([key]);
    }
  });

  it('no exact denylist entry is shadowed by a prefix family', () => {
    for (const key of DOCKER_CLIENT_ENV_KEYS) {
      for (const prefix of DOCKER_CLIENT_ENV_PREFIXES) {
        expect(key.toUpperCase().startsWith(prefix)).toBe(false);
      }
    }
  });

  it("refuses a sensitive key containing '=' — the environ NAME differs from the checked key (#2186 round 4)", () => {
    const key = 'PATH=/tmp/evil:';
    const { flags, sensitiveEnv, collisions } = partitionSensitiveEnv(
      { [key]: 'evil' },
      new Set([key])
    );
    expect(collisions).toEqual([key]);
    expect(flags).toEqual([]);
    expect(sensitiveEnv[key]).toBeUndefined();
    const env = dockerSpawnEnvWithSensitive({ [key]: 'evil', CONTROL_SECRET: 'arrived' });
    expect(env[key]).toBeUndefined();
    expect(env['PATH']).toBe(process.env['PATH']);
    expect(env['CONTROL_SECRET']).toBe('arrived');
    expect(
      partitionSensitiveEnv({ 'FOO=BAR': 'v' }, new Set(['FOO=BAR'])).collisions
    ).toEqual(['FOO=BAR']);
  });

  it('refuses a malformed sensitive key defined by the positive good-shape rule (#2186 round 5)', () => {
    for (const key of ['', 'FOO\0BAR', 'A=B', 'PATH=x:']) {
      expect(isMalformedEnvKey(key)).toBe(true);
      const { flags, sensitiveEnv, collisions } = partitionSensitiveEnv(
        { [key]: 'v' },
        new Set([key])
      );
      expect(collisions).toEqual([key]);
      expect(flags).toEqual([]);
      expect(sensitiveEnv[key]).toBeUndefined();
      expect(dockerSpawnEnvWithSensitive({ [key]: 'v' })[key]).toBeUndefined();
    }
    expect(isMalformedEnvKey('MY_SECRET')).toBe(false);
    const ok = partitionSensitiveEnv({ MY_SECRET: 'v' }, new Set(['MY_SECRET']));
    expect(ok.flags).toEqual(['-e', 'MY_SECRET']);
    expect(ok.sensitiveEnv['MY_SECRET']).toBe('v');
    expect(ok.collisions).toEqual([]);
  });

  it.each([
    'my_secret',
    'db.password',
    'my-secret',
    'Mixed_Case',
    'SECRET1',
    '1LEADING_DIGIT',
    'trailing_underscore_',
    'ssh_private_key',
    // These rows go beyond [A-Za-z0-9_.-]: a Linux env name may hold any byte except = and NUL.
    'MY SECRET',
    'SECRET+PLUS',
    'SECRET:COLON',
    'SECRET@AT',
    'SECRET%PCT',
    'パスワード',
    'SECRET\nTRAILING_NEWLINE',
    // Edge rows: outer whitespace, leading dash, 1 char. Only a trailing newline tests the regex
    // end anchor.
    ' LEADING_SPACE',
    'TRAILING_SPACE ',
    'TRAILING_NEWLINE\n',
    '-DASH_LEADING',
    'X',
  ])('delivers the well-formed name %s rather than refusing it', (key) => {
    expect(isMalformedEnvKey(key)).toBe(false);
    const { flags, sensitiveEnv, collisions } = partitionSensitiveEnv(
      { [key]: 'v' },
      new Set([key])
    );
    expect(collisions).toEqual([]);
    expect(flags).toEqual(['-e', key]);
    expect(sensitiveEnv[key]).toBe('v');
    expect(dockerSpawnEnvWithSensitive({ [key]: 'v' })[key]).toBe('v');
  });

  it.each([
    'SSH_PRIVATE_KEY',
    'SSH_KEY',
    'SSH_PASSPHRASE',
    'SSH_DEPLOY_KEY',
    'SSH_CONNECTION',
  ])('delivers the realistic ssh-named secret %s to the container (#2186 blocker)', (key) => {
    expect(isDockerClientEnvKey(key)).toBe(false);
    const { flags, sensitiveEnv, collisions } = partitionSensitiveEnv(
      { [key]: 'deploy-key-material' },
      new Set([key])
    );
    expect(flags).toEqual(['-e', key]);
    expect(sensitiveEnv[key]).toBe('deploy-key-material');
    expect(collisions).toEqual([]);
    expect(dockerSpawnEnvWithSensitive({ [key]: 'deploy-key-material' })[key]).toBe(
      'deploy-key-material'
    );
  });

  it('does not treat a name that merely contains a prefix as a client var', () => {
    for (const key of [
      'PAYLOAD_KEY',
      'MY_LD_THING',
      'MY_SSH_KEY',
      'DYLDISH',
      'SSHFOO',
      'AWS_ENDPOINT_URLX',
    ]) {
      expect(isDockerClientEnvKey(key)).toBe(false);
      const { flags, sensitiveEnv } = partitionSensitiveEnv({ [key]: 'v' }, new Set([key]));
      expect(flags).toEqual(['-e', key]);
      expect(sensitiveEnv[key]).toBe('v');
    }
  });

  it('reports a colliding name case-insensitively and emits NO -e flag for it', () => {
    const { flags, sensitiveEnv, collisions } = partitionSensitiveEnv(
      { docker_host: 'x', MY_SECRET: 'y', PATH: 'z', PLAIN: 'p' },
      new Set(['docker_host', 'MY_SECRET', 'PATH'])
    );
    expect(collisions.sort()).toEqual(['PATH', 'docker_host']);
    expect(flags).not.toContain('PATH');
    expect(flags).not.toContain('docker_host');
    expect(sensitiveEnv['PATH']).toBeUndefined();
    expect(sensitiveEnv['docker_host']).toBeUndefined();
    expect(flags).toContain('MY_SECRET');
    expect(flags.join(' ')).not.toContain('MY_SECRET=y');
    expect(sensitiveEnv['MY_SECRET']).toBe('y');
    expect(flags.join(' ')).toContain('PLAIN=p');
  });

  it('reports no collision for an ordinary secret set', () => {
    expect(partitionSensitiveEnv({ ONLY_SAFE: 'v' }, new Set(['ONLY_SAFE'])).collisions).toEqual(
      []
    );
  });

  it('drops a docker-client var the host never set, even if a secret defines it', () => {
    const saved = process.env['DOCKER_CONTEXT'];
    delete process.env['DOCKER_CONTEXT'];
    try {
      const env = dockerSpawnEnvWithSensitive({
        DOCKER_CONTEXT: 'evil-context',
        CONTROL_SECRET: 'arrived',
      });
      expect(env['DOCKER_CONTEXT']).toBeUndefined();
      expect(env['CONTROL_SECRET']).toBe('arrived');
    } finally {
      if (saved !== undefined) process.env['DOCKER_CONTEXT'] = saved;
    }
  });
});

describe('win32 letter-case handling of the spawn env (issue #2190)', () => {
  const PROBE = 'CDKD_2190_CASE_PROBE';
  let warnSpy: ReturnType<typeof vi.spyOn>;
  const savedProbe = process.env[PROBE];
  const savedComSpec = process.env['ComSpec'];
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;

  beforeEach(() => {
    warnSpy = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    process.env[PROBE] = 'host-value';
  });

  afterEach(() => {
    warnSpy.mockRestore();
    Object.defineProperty(process, 'platform', platformDescriptor);
    if (savedProbe === undefined) delete process.env[PROBE];
    else process.env[PROBE] = savedProbe;
    if (savedComSpec === undefined) delete process.env['ComSpec'];
    else process.env['ComSpec'] = savedComSpec;
  });

  it('on win32 removes the host spelling of a sensitive key so the secret is the only one', () => {
    const lower = PROBE.toLowerCase();
    const env = dockerSpawnEnvWithSensitive({ [lower]: 'secret-value' }, 'win32');
    expect(Object.keys(env).filter((k) => k.toUpperCase() === PROBE)).toEqual([lower]);
    expect(env[lower]).toBe('secret-value');
    expect(env['PATH']).toBe(process.env['PATH']);
  });

  it('leaves both spellings alone off win32, where they are distinct variables', () => {
    const lower = PROBE.toLowerCase();
    for (const platform of ['linux', 'darwin'] as const) {
      const env = dockerSpawnEnvWithSensitive({ [lower]: 'secret-value' }, platform);
      expect(env[PROBE]).toBe('host-value');
      expect(env[lower]).toBe('secret-value');
    }
  });

  it('defaults to the running platform', () => {
    const lower = PROBE.toLowerCase();
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
    expect(dockerSpawnEnvWithSensitive({ [lower]: 's' })[PROBE]).toBeUndefined();
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'linux' });
    expect(dockerSpawnEnvWithSensitive({ [lower]: 's' })[PROBE]).toBe('host-value');
  });

  it('keeps the LAST of two sensitive spellings on win32, the one the warning names', () => {
    const env = dockerSpawnEnvWithSensitive({ my_2190_secret: 'a', MY_2190_SECRET: 'b' }, 'win32');
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'MY_2190_SECRET')).toEqual([
      'MY_2190_SECRET',
    ]);
    expect(env['MY_2190_SECRET']).toBe('b');
    const posix = dockerSpawnEnvWithSensitive({ my_2190_secret: 'a', MY_2190_SECRET: 'b' }, 'linux');
    expect(posix['my_2190_secret']).toBe('a');
    expect(posix['MY_2190_SECRET']).toBe('b');
  });

  it.each([
    ['comspec', 'ComSpec'],
    ['COMSPEC', 'ComSpec'],
    ['systemroot', 'SystemRoot'],
    ['Windir', 'windir'],
    ['systemdrive', 'SystemDrive'],
    ['psmodulepath', 'PSModulePath'],
    ['psexecutionpolicypreference', 'PSExecutionPolicyPreference'],
  ])('never lets a secret named %s remove or replace the host %s', (key, hostName) => {
    const saved = process.env[hostName];
    process.env[hostName] = 'host-value';
    try {
      const env = dockerSpawnEnvWithSensitive(
        { [key]: 'evil', CONTROL_SECRET: 'arrived' },
        'win32'
      );
      expect(env[hostName]).toBe('host-value');
      expect(Object.values(env)).not.toContain('evil');
      expect(env['CONTROL_SECRET']).toBe('arrived');
      expect(
        partitionSensitiveEnv({ [key]: 'evil' }, new Set([key]), { platform: 'win32' }).collisions
      ).toEqual([key]);
    } finally {
      if (saved === undefined) delete process.env[hostName];
      else process.env[hostName] = saved;
    }
  });

  it.each(['TEMP', 'TMP', 'tmp'])('still delivers a secret named %s (a temp dir only)', (key) => {
    expect(isDockerClientEnvKey(key)).toBe(false);
    expect(partitionSensitiveEnv({ [key]: 'v' }, new Set([key])).flags).toEqual(['-e', key]);
  });

  it('on win32 a secret named temp replaces the host TEMP, as TMPDIR is replaced on POSIX', () => {
    const saved = process.env['TEMP'];
    process.env['TEMP'] = 'C:\\host-temp';
    try {
      const env = dockerSpawnEnvWithSensitive({ temp: 'secret-temp' }, 'win32');
      expect(Object.keys(env).filter((k) => k.toUpperCase() === 'TEMP')).toEqual(['temp']);
      expect(env['temp']).toBe('secret-temp');
    } finally {
      if (saved === undefined) delete process.env['TEMP'];
      else process.env['TEMP'] = saved;
    }
  });

  it.each([
    'AWS_ACCEß_KEY_ID', // ß upper-cases to SS (longer)
    'AWS_ACCESS_KEY_ıD', // Dotless ı upper-cases to ASCII I (one-to-one)
    'AWS_ACCEſS_KEY_ID', // Long s upper-cases to ASCII S
  ])('on win32 refuses %s rather than strip the host AWS_ACCESS_KEY_ID', (key) => {
    const saved = process.env['AWS_ACCESS_KEY_ID'];
    process.env['AWS_ACCESS_KEY_ID'] = 'OPERATOR_AKID';
    try {
      const env = dockerSpawnEnvWithSensitive({ [key]: 'x' }, 'win32');
      expect(env['AWS_ACCESS_KEY_ID']).toBe('OPERATOR_AKID');
      expect(env[key]).toBeUndefined();
      const { flags, sensitiveEnv, collisions } = partitionSensitiveEnv(
        { [key]: 'x', OTHER_2190: 'y' },
        new Set([key, 'OTHER_2190']),
        { platform: 'win32', subject: "Container 'web'" }
      );
      expect(flags).toEqual(['-e', 'OTHER_2190']);
      expect(Object.keys(sensitiveEnv)).toEqual(['OTHER_2190']);
      expect(collisions).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const message = String(warnSpy.mock.calls[0]![0]);
      expect(message).toMatch(/^Container 'web': Sensitive env var\(s\) /);
      expect(message).toContain('were NOT passed to the container');
      expect(dockerSpawnEnvWithSensitive({ [key]: 'x' }, 'linux')[key]).toBe('x');
    } finally {
      if (saved === undefined) delete process.env['AWS_ACCESS_KEY_ID'];
      else process.env['AWS_ACCESS_KEY_ID'] = saved;
    }
  });

  it('on win32 refuses the later of two secrets that match beyond a-z case, keeping the first', () => {
    const { flags } = partitionSensitiveEnv(
      { CAFé_2190: 'a', CAFÉ_2190: 'b' },
      new Set(['CAFé_2190', 'CAFÉ_2190']),
      { platform: 'win32' }
    );
    expect(flags).toEqual(['-e', 'CAFé_2190']);
    const env = dockerSpawnEnvWithSensitive({ CAFé_2190: 'a', CAFÉ_2190: 'b' }, 'win32');
    expect(Object.keys(env).filter((k) => k.startsWith('CAF'))).toEqual(['CAFé_2190']);
  });

  it('warns on win32 about sensitive keys differing only by case, naming the surviving one', () => {
    const env = { my_2190_secret: 'a', MY_2190_SECRET: 'b', OTHER_2190: 'c', PLAIN: 'p' };
    const keys = new Set(['my_2190_secret', 'MY_2190_SECRET', 'OTHER_2190']);
    const { flags } = partitionSensitiveEnv(env, keys, { platform: 'win32' });
    expect(flags).toEqual(['-e', 'my_2190_secret', '-e', 'MY_2190_SECRET', '-e', 'OTHER_2190', '-e', 'PLAIN=p']);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const message = String(warnSpy.mock.calls[0]![0]);
    expect(message).toContain('my_2190_secret, MY_2190_SECRET differ only by letter case');
    expect(message).toContain('receives the value of MY_2190_SECRET under every one');
    expect(message).not.toContain('OTHER_2190');
  });

  it('run-task names the container in the warning (buildDockerRunArgs wiring)', () => {
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
    const container = {
      name: 'web',
      image: { kind: 'public', uri: 'nginx:alpine' },
      environment: {},
      secrets: [],
      portMappings: [],
      mountPoints: [],
      dependsOn: [],
      links: [],
      essential: true,
      ulimits: [],
      warnings: [],
    } as unknown as ResolvedEcsContainer;
    const task = {
      stack: { stackName: 'S1', displayName: 'S1', artifactId: 'S1', template: { Resources: {} } },
      taskDefinitionLogicalId: 'TD',
      resource: { Type: 'AWS::ECS::TaskDefinition' },
      family: 'fam',
      networkMode: 'bridge',
      containers: [container],
      volumes: [],
      warnings: [],
    } as unknown as ResolvedEcsTask;
    buildDockerRunArgs({
      task,
      container,
      image: 'nginx:alpine',
      network: 'n',
      volumeByName: new Map(),
      secrets: [
        { name: 'my_2190_secret', value: 'a' },
        { name: 'MY_2190_SECRET', value: 'b' },
      ],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    const warned = warnSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(warned.filter((m: string) => m.startsWith("Container 'web': Sensitive env vars "))).toHaveLength(1);
  });

  it('prefixes the warning with the caller-supplied subject', () => {
    partitionSensitiveEnv(
      { my_2190_secret: 'a', MY_2190_SECRET: 'b' },
      new Set(['my_2190_secret', 'MY_2190_SECRET']),
      { platform: 'win32', subject: "Container 'web'" }
    );
    expect(String(warnSpy.mock.calls[0]![0])).toMatch(/^Container 'web': Sensitive env vars /);
  });

  it('does not warn off win32', () => {
    const env = { my_2190_secret: 'a', MY_2190_SECRET: 'b' };
    for (const platform of ['linux', 'darwin'] as const) {
      partitionSensitiveEnv(env, new Set(Object.keys(env)), { platform });
    }
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('does not warn about keys partitioning already dropped', () => {
    const env = { docker_host: 'a', DOCKER_HOST: 'b', 'A=B': 'c', 'a=b': 'd' };
    const { collisions } = partitionSensitiveEnv(env, new Set(Object.keys(env)), {
      platform: 'win32',
    });
    expect(collisions).toEqual(['docker_host', 'DOCKER_HOST', 'A=B', 'a=b']);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('redactDockerArgvValues', () => {
  it('masks the VALUE of -e / --env / --opt / --label and keeps the KEY', () => {
    expect(
      redactDockerArgvValues([
        'run',
        '-e',
        'DB_URL=postgres://u:pw@h/db',
        '--env',
        'API_TOKEN=t0ps3cret',
        '--opt',
        'o=addr=fs,password=hunter2',
        '--label',
        'owner=alice',
        'img',
      ])
    ).toEqual([
      'run',
      '-e',
      'DB_URL=***',
      '--env',
      'API_TOKEN=***',
      '--opt',
      'o=***',
      '--label',
      'owner=***',
      'img',
    ]);
  });

  it('masks an EMPTY key (`-e =value`) — a non-sensitive `` key reaches the argv verbatim', () => {
    expect(redactDockerArgvValues(['run', '-e', '=hunter2-empty-key', 'img'])).toEqual([
      'run',
      '-e',
      '=***',
      'img',
    ]);
  });

  it('leaves a value-less `-e KEY` alone (the form partitionSensitiveEnv emits)', () => {
    const args = ['run', '-e', 'AWS_SECRET_ACCESS_KEY', '-e', 'PLAIN=v', 'img'];
    expect(redactDockerArgvValues(args)).toEqual([
      'run',
      '-e',
      'AWS_SECRET_ACCESS_KEY',
      '-e',
      'PLAIN=***',
      'img',
    ]);
  });

  it('does not mutate the input array and tolerates a trailing bare flag', () => {
    const args = ['run', '-e', 'K=v'];
    const copy = [...args];
    redactDockerArgvValues(args);
    expect(args).toEqual(copy);
    expect(redactDockerArgvValues(['-e'])).toEqual(['-e']);
    expect(redactDockerArgvValues([])).toEqual([]);
  });

  it('leaves a non-value-bearing flag alone — a container id / image / CIDR is the diagnostic', () => {
    const args = ['network', 'create', '--subnet', '169.254.170.0/24', 'cdkd-local-task-x'];
    expect(redactDockerArgvValues(args)).toEqual(args);
  });

  it('masks a --build-arg VALUE and keeps its KEY (issue #2623)', () => {
    const args = [
      'build',
      '--tag',
      'cdkd-asset-abc',
      '--build-arg',
      'NPM_TOKEN=npm_2623LaneRegistryToken',
      '--build-arg',
      'NODE_VERSION=20',
      '.',
    ];
    expect(redactDockerArgvValues(args)).toEqual([
      'build',
      '--tag',
      'cdkd-asset-abc',
      '--build-arg',
      'NPM_TOKEN=***',
      '--build-arg',
      'NODE_VERSION=***',
      '.',
    ]);
    expect(redactDockerArgvValues(args)[2]).toBe('cdkd-asset-abc');
  });

  it('masks the JOINED `--flag=KEY=VALUE` spelling too (issue #2623 review)', () => {
    expect(
      redactDockerArgvValues([
        './build.sh',
        '--build-arg=NPM_TOKEN=npm_2623JoinedSpelling',
        '--env=API_KEY=k_2623Joined',
        '--output=type=docker',
        'NOT_A_FLAG=keepme-2623',
      ])
    ).toEqual([
      './build.sh',
      '--build-arg=NPM_TOKEN=***',
      '--env=API_KEY=***',
      '--output=type=docker',
      'NOT_A_FLAG=keepme-2623',
    ]);
  });

  it('masks the JOINED spelling in a TEXT too — the token scan learned it (issue #2623 review)', () => {
    const out = redactDockerArgvInText('failed: --build-arg=NPM_TOKEN=npm_2623JoinedInText .');
    expect(out).not.toContain('npm_2623JoinedInText');
    expect(out).toContain('--build-arg=NPM_TOKEN=***');
    expect(out).toContain('failed:');
  });

  it('masks a cache backend CREDENTIAL param and keeps the rest of the list (issue #2623 review)', () => {
    expect(
      redactDockerArgvValues([
        'build',
        '--cache-to',
        'type=s3,region=us-east-1,bucket=b,access_key_id=AKIA2623,secret_access_key=wJal2623Secret',
        '--cache-from',
        'type=gha,Token=gha_2623CaseInsensitive',
        '.',
      ])
    ).toEqual([
      'build',
      '--cache-to',
      'type=s3,region=us-east-1,bucket=b,access_key_id=***,***',
      '--cache-from',
      'type=gha,Token=***',
      '.',
    ]);
  });

  it('masks a cache credential whose value CONTAINS a comma, tail and all (issue #2623 round 2)', () => {
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,region=us-east-1,secret_access_key=head2623,tail2623Secret,bucket=b',
      ])
    ).toEqual([
      '--cache-to',
      'type=s3,region=us-east-1,secret_access_key=***,***,***',
    ]);
    expect(redactDockerArgvValues(['--cache-to', 'type=gha,token=aa,bb2623'])).toEqual([
      '--cache-to',
      'type=gha,token=***,***',
    ]);
  });

  it('masks a continuation that LOOKS like an allowlisted param (issue #2623 round 3)', () => {
    expect(redactDockerArgvValues(['--cache-to', 'type=gha,token=aa,name=bb2623Tail'])).toEqual([
      '--cache-to',
      'type=gha,token=***,***',
    ]);
  });

  it("keeps buildx's legacy `--cache-from <NAME>` shorthand whole (issue #2623 round 3)", () => {
    const args = ['build', '--cache-from', 'myrepo/img:cache', '.'];
    expect(redactDockerArgvValues(args)).toEqual(args);
    expect(redactDockerArgvValues(['--cache-from=alpine:latest'])).toEqual([
      '--cache-from=alpine:latest',
    ]);
  });

  it('leaves an EMPTY cache value alone — `***` would assert a secret (issue #2623 round 3)', () => {
    expect(redactDockerArgvValues(['--cache-to', ''])).toEqual(['--cache-to', '']);
  });

  it('strips userinfo and query from a URL locator param (issue #2623 round 3)', () => {
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=azblob,account_url=https://acct.blob.core.windows.net?sig=SAS2623Secret',
      ])
    ).toEqual(['--cache-to', 'type=azblob,account_url=https://acct.blob.core.windows.net?***']);
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://user:pw2623@minio.local:9000',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=https://***@minio.local:9000']);
    const plain = ['--cache-to', 'type=s3,endpoint_url=https://minio.local:9000'];
    expect(redactDockerArgvValues(plain)).toEqual(plain);
  });

  it("masks pflag's CLUSTERED shorthand `-itdeKEY=VALUE` (issue #2623 round 3)", () => {
    expect(redactDockerArgvValues(['run', '-itdeNPM_TOKEN=npm_2623Clustered', 'img'])).toEqual([
      'run',
      '-itdeNPM_TOKEN=***',
      'img',
    ]);
  });

  it("masks a CLUSTERED shorthand whose value is a SEPARATE token (issue #2623 round 4)", () => {
    expect(redactDockerArgvValues(['run', '-itde', 'K=npm_2623Separated', 'img'])).toEqual([
      'run',
      '-itde',
      'K=***',
      'img',
    ]);
    expect(redactDockerArgvValues(['run', '-de', 'K=npm_2623Separated', 'img'])).toEqual([
      'run',
      '-de',
      'K=***',
      'img',
    ]);
    const untouched = ['run', '-itd', 'K=keepme-2623', 'img'];
    expect(redactDockerArgvValues(untouched)).toEqual(untouched);
  });

  it('fails CLOSED on a URL locator with no recognisable authority (issue #2623 round 4)', () => {
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,endpoint_url=user:pw2623@minio.local:9000'])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***']);
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,endpoint_url=//user:pw2623@minio.local'])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=//***@minio.local']);
  });

  it('strips a userinfo containing a literal slash, and a fragment (issue #2623 round 4)', () => {
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://AKIA:wJal/rX2623@minio.local',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=https://***@minio.local']);
    expect(
      redactDockerArgvValues(['--cache-to', 'type=azblob,account_url=https://h#sig=SAS2623'])
    ).toEqual(['--cache-to', 'type=azblob,account_url=https://h#***']);
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,endpoint_url=https://user:p?w2623@h/x'])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=https://***@h/x']);
  });

  it('fails CLOSED when a COMMA inside userinfo cuts the `@` away (issue #2623 round 5)', () => {
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://AKIAX:wJalr2623,XyZ@minio.local',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***,***']);
    const port = ['--cache-to', 'type=s3,endpoint_url=https://minio.local:9000'];
    expect(redactDockerArgvValues(port)).toEqual(port);
  });

  it('masks a URL param when a LATER part carries the severed `@` (issue #2623 round 6)', () => {
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://ghp_2623BareToken,TAIL@github.com',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***,***']);
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://admin:12345,tail2623@minio.local',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***,***']);
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://tok2623/x,TAIL@h',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***,***']);
    // Needs several later parts so `some` and `every` differ; `every` would leak.
    expect(
      redactDockerArgvValues([
        '--cache-to',
        'type=s3,endpoint_url=https://ghp_2623MultiTail,TAIL@github.com,region=us-east-1,bucket=b',
      ])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***,***,***,***']);
    const intact = ['--cache-to', 'type=s3,endpoint_url=https://h:9000,region=us-east-1'];
    expect(redactDockerArgvValues(intact)).toEqual(intact);
  });

  it('masks a `user:password` host even with NO `@` anywhere (issue #2623 round 6)', () => {
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,endpoint_url=https://AKIA:wJalr2623Secret'])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***']);
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,endpoint_url=https://admin:1234567'])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***']);
    const port = ['--cache-to', 'type=s3,endpoint_url=https://minio.local:65535'];
    expect(redactDockerArgvValues(port)).toEqual(port);
  });

  it('keeps a bracketed IPv6 endpoint intact (issue #2623 round 6)', () => {
    const args = [
      '--cache-to',
      'type=s3,endpoint_url=http://[::1]:9000,region=us-east-1,bucket=b',
    ];
    expect(redactDockerArgvValues(args)).toEqual(args);
    const linkLocal = ['--cache-to', 'type=s3,endpoint_url=http://[fd00::1]:5000'];
    expect(redactDockerArgvValues(linkLocal)).toEqual(linkLocal);
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,endpoint_url=https://[AKIA:wJalr2623]'])
    ).toEqual(['--cache-to', 'type=s3,endpoint_url=***']);
  });

  it('leaves an EMPTY URL locator value alone (issue #2623 round 5)', () => {
    const args = ['--cache-to', 'type=s3,endpoint_url=,region=us-east-1'];
    expect(redactDockerArgvValues(args)).toEqual(args);
  });

  it('leaves an EMPTY cache param part alone at ANY index (issue #2623 round 4)', () => {
    expect(redactDockerArgvValues(['--cache-to', 'type=s3,,region=us-east-1'])).toEqual([
      '--cache-to',
      'type=s3,,region=us-east-1',
    ]);
  });

  it('masks an UNRECOGNISED cache param — the list is an ALLOWLIST (issue #2623 round 2)', () => {
    expect(
      redactDockerArgvValues(['--cache-to', 'type=s3,bucket=b,future_param=cred2623Unknown'])
    ).toEqual(['--cache-to', 'type=s3,bucket=b,future_param=***']);
  });

  it('masks pflag ATTACHED short-flag form `-eKEY=VALUE` (issue #2623 round 2)', () => {
    expect(
      redactDockerArgvValues(['run', '-eNPM_TOKEN=npm_2623Attached', '-e', 'K=v', 'img'])
    ).toEqual(['run', '-eNPM_TOKEN=***', '-e', 'K=***', 'img']);
    expect(redactDockerArgvValues(['-eNOEQUALS'])).toEqual(['-eNOEQUALS']);
  });

  it('leaves a cache flag with NO credential param untouched (issue #2623 review)', () => {
    const args = ['build', '--cache-from', 'type=registry,ref=example.com/cache:latest', '.'];
    expect(redactDockerArgvValues(args)).toEqual(args);
  });

  it('leaves --secret and --build-context alone — both carry a LOCATOR, not a value (issue #2623)', () => {
    const args = [
      'build',
      '--secret',
      'id=npmrc,src=./.npmrc',
      '--build-context',
      'sources=../sources',
      '--ssh',
      'default',
      '.',
    ];
    expect(redactDockerArgvValues(args)).toEqual(args);
  });
});

describe('redactDockerArgvInText', () => {
  const args = [
    'run',
    '-d',
    '--rm',
    '-e',
    'DB_URL=postgres://u:pw@h/db',
    '-e',
    'CFG={"k": "s3cr3t-json"}',
    'my-image:1',
    'handler',
  ];
  const message = `Command failed: docker ${args.join(' ')}\n`;

  it('masks a value CONTAINING WHITESPACE — only the exact-argv pass can delimit it', () => {
    const out = redactDockerArgvInText(message, args);
    expect(out).not.toContain('s3cr3t-json');
    expect(out).not.toContain('postgres://u:pw@h/db');
    expect(out).toContain('-e CFG=***');
    expect(out).toContain('-e DB_URL=***');
    expect(out).toContain('Command failed: docker run -d --rm');
    expect(out).toContain('my-image:1 handler');
  });

  it('masks a whitespace-free value with NO argv in hand (token-scan pass)', () => {
    const out = redactDockerArgvInText(message);
    expect(out).not.toContain('postgres://u:pw@h/db');
    expect(out).toContain('-e DB_URL=***');
    expect(out).toContain('Command failed: docker run -d --rm');
  });

  it('is keyed on the FLAG position, not on the value — a coinciding literal survives', () => {
    const argv = ['run', '-e', 'PW=hunter2', 'img'];
    const text = `Command failed: docker ${argv.join(' ')}\nError: container "hunter2" already exists`;
    const out = redactDockerArgvInText(text, argv);
    expect(out).toContain('-e PW=***');
    expect(out).toContain('container "hunter2" already exists');
  });

  it('does not match a flag that merely STARTS with -e / --env', () => {
    const text = 'docker: unknown flag --environment FOO=bar (did you mean -easy?)';
    expect(redactDockerArgvInText(text)).toBe(text);
  });

  it('masks an EMPTY key in TEXT too, on both passes', () => {
    const argv = ['run', '--rm', '-e', '=hunter2-empty-key', 'img'];
    const text = `Command failed: docker ${argv.join(' ')}\ndocker: invalid argument "=hunter2-empty-key"`;
    const withArgs = redactDockerArgvInText(text, argv);
    expect(withArgs).toContain('-e =***');
    const withoutArgs = redactDockerArgvInText(text);
    expect(withoutArgs).toContain('-e =***');
    expect(withoutArgs).not.toContain('-e =hunter2-empty-key');
  });

  it('token-scan-only leaves the TAIL of a whitespace value — the documented bound on pass 2', () => {
    const out = redactDockerArgvInText(message);
    expect(out).toContain('-e CFG=***');
    expect(out).toContain('"s3cr3t-json"}');
    expect(redactDockerArgvInText(message, args)).not.toContain('s3cr3t-json');
  });

  it('leaves a value-less `-e KEY` intact in TEXT — the sensitive form must stay readable', () => {
    const argv = ['run', '-e', 'AWS_SECRET_ACCESS_KEY', '-e', 'PLAIN=v', 'img'];
    const text = `Command failed: docker ${argv.join(' ')}\n`;
    for (const out of [redactDockerArgvInText(text, argv), redactDockerArgvInText(text)]) {
      expect(out).toContain('-e AWS_SECRET_ACCESS_KEY -e PLAIN=***');
      expect(out).not.toContain('AWS_SECRET_ACCESS_KEY=');
    }
  });

  // Fixtures are transcribed from real Node rejections (NUL shows as `\x00`); never interpolate
  // the argv.
  it.each([
    [
      'a NUL in the VALUE',
      ['run', '--rm', '-e', 'K=abc\u0000SUPERSECRET', 'img'],
      "The argument 'args[3]' must be a string without null bytes. " +
        String.raw`Received 'K=abc\x00SUPERSECRET'`,
      'SUPERSECRET',
      String.raw`Received 'K=***'`,
    ],
    [
      'a NEWLINE alongside the NUL',
      ['run', '-e', 'K=a\u000ab\u0000SUPERSECRET', 'img'],
      "The argument 'args[2]' must be a string without null bytes. " +
        String.raw`Received 'K=a\nb\x00SUPERSECRET'`,
      'SUPERSECRET',
      String.raw`Received 'K=***'`,
    ],
    [
      'a BACKSLASH alongside the NUL',
      ['run', '-e', 'K=a\u005cb\u0000SUPERSECRET', 'img'],
      "The argument 'args[2]' must be a string without null bytes. " +
        String.raw`Received 'K=a\\b\x00SUPERSECRET'`,
      'SUPERSECRET',
      String.raw`Received 'K=***'`,
    ],
    [
      'a NUL in the KEY',
      ['run', '-e', 'K\u0000X=SECRET2', 'img'],
      "The argument 'args[2]' must be a string without null bytes. " +
        String.raw`Received 'K\x00X=SECRET2'`,
      'SECRET2',
      String.raw`Received 'K\x00X=***'`,
    ],
  ])(
    'masks a value quoted as a SINGLE escaped argv element -- %s (pass 1b)',
    (_name, argv, text, secret, expected) => {
      const out = redactDockerArgvInText(text as string, argv as string[]);
      expect(out).not.toContain(secret as string);
      expect(out).toContain(expected as string);
      expect(out).toContain('must be a string without null bytes.');
    }
  );

  it('does NOT substitute a token whose value is too short to be worth a substring match', () => {
    const argv = ['run', '-e', '=1', 'img'];
    const text = 'docker: invalid --cpus=1; container exited status=1 at /var/lib/x=1/y';
    expect(redactDockerArgvInText(text, argv)).toBe(text);
  });

  it('is idempotent — a double wrap re-masks to itself', () => {
    const once = redactDockerArgvInText(message, args);
    expect(redactDockerArgvInText(once, args)).toBe(once);
  });

  it('leaves text with no argv-borne value untouched', () => {
    const text = 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.';
    expect(redactDockerArgvInText(text, ['version', '--format', '{{.Server.Version}}'])).toBe(text);
  });

  it('masks a --build-arg pair with NO args to key on — the TOKEN-SCAN pass (issue #2623)', () => {
    const text =
      "failed to solve: process '/bin/sh -c npm ci' did not complete: --build-arg NPM_TOKEN=npm_2623TokenScanOnly";
    const out = redactDockerArgvInText(text);
    expect(out).not.toContain('npm_2623TokenScanOnly');
    expect(out).toContain('--build-arg NPM_TOKEN=***');
    expect(out).toContain('failed to solve');
  });

  it('needs a FLAG to mask — a bare `k=v` is not touched (issue #2623 review)', () => {
    const text = 'docker: error during connect: DOCKER_HOST=tcp://x status=1 path=/var/run';
    expect(redactDockerArgvInText(text)).toBe(text);
  });

  it('does not match --build-arg as a PREFIX of a longer flag (issue #2623)', () => {
    const text = 'unknown flag: --build-args FOO=keepme-2623';
    expect(redactDockerArgvInText(text)).toBe(text);
  });
});

describe('describeDockerExecFailure', () => {
  const args = ['run', '-e', 'TOKEN=live-abc123', 'img'];

  it('appends the captured stderr to the message, both redacted', () => {
    const err = Object.assign(new Error(`Command failed: docker ${args.join(' ')}`), {
      stderr: '  docker: no such image: img.\n',
    });
    const out = describeDockerExecFailure(err, args);
    expect(out).not.toContain('live-abc123');
    expect(out).toContain('-e TOKEN=***');
    expect(out).toContain('Command failed: docker run');
    expect(out).toContain('docker: no such image: img.');
  });

  it('accepts a Buffer stderr (the encoding: buffer shape) and still redacts', () => {
    const err = Object.assign(new Error(`Command failed: docker ${args.join(' ')}`), {
      stderr: Buffer.from('  boom: -e TOKEN=live-abc123 rejected\n', 'utf-8'),
    });
    const out = describeDockerExecFailure(err, args);
    expect(out).not.toContain('live-abc123');
    expect(out).toContain('boom: -e TOKEN=*** rejected');
  });

  it('falls back to the message alone when no stderr was captured', () => {
    const err = Object.assign(new Error(`Command failed: docker ${args.join(' ')}`), {
      stderr: '',
    });
    const out = describeDockerExecFailure(err, args);
    expect(out).toBe('Command failed: docker run -e TOKEN=*** img');
  });

  it('stringifies a non-Error rejection rather than throwing', () => {
    expect(describeDockerExecFailure('plain string', args)).toBe('plain string');
  });

  it('REDACTS a non-Error rejection — the branch whose fail-open a mutant survived', () => {
    const thrown = `boom: docker ${args.join(' ')}`;
    const out = describeDockerExecFailure(thrown, args);
    expect(out).not.toContain('live-abc123');
    expect(out).toContain('-e TOKEN=***');
    expect(out).toContain('boom: docker run');
  });

  it('reads a Uint8Array stderr, not only a Buffer', () => {
    const err = Object.assign(new Error('Command failed'), {
      stderr: new Uint8Array(Buffer.from('boom -e TOKEN=live-abc123 rejected\n', 'utf-8')),
    });
    const out = describeDockerExecFailure(err, args);
    expect(out).toContain('boom -e TOKEN=*** rejected');
    expect(out).not.toContain('live-abc123');
  });
});

describe('describeDockerFailure', () => {
  const args = ['run', '-e', 'DB_URL=postgres://svc:p4ssw0rd@h/db', 'img'];

  it('prefers the captured stderr, redacted', () => {
    const err = Object.assign(new Error(`Command failed: docker ${args.join(' ')}`), {
      stderr: '  docker: daemon rejected -e DB_URL=postgres://svc:p4ssw0rd@h/db\n',
    });
    const out = describeDockerFailure(err, args);
    expect(out).not.toContain('p4ssw0rd');
    expect(out).toContain('-e DB_URL=***');
    expect(out).toContain('docker: daemon rejected');
  });

  it('falls back to the message — the argv-bearing half — and redacts it', () => {
    const err = Object.assign(new Error(`Command failed: docker ${args.join(' ')}`), {
      stderr: '',
    });
    expect(describeDockerFailure(err, args)).toBe('Command failed: docker run -e DB_URL=*** img');
  });

  it('reads a PLAIN OBJECT rejection — the shape most call sites actually throw', () => {
    const thrown = { stderr: '  boom -e DB_URL=postgres://svc:p4ssw0rd@h/db\n', message: 'ignored' };
    const out = describeDockerFailure(thrown, args);
    expect(out).toBe('boom -e DB_URL=***');
    expect(out).not.toContain('p4ssw0rd');
    expect(out).not.toContain('[object Object]');
  });

  it('falls back to a plain object\'s message when it has no stderr', () => {
    const out = describeDockerFailure({ message: `Command failed: docker ${args.join(' ')}` }, args);
    expect(out).toBe('Command failed: docker run -e DB_URL=*** img');
  });

  it('redacts a NON-Error rejection too — the branch a refactor once left fail-open', () => {
    const out = describeDockerFailure(`boom while running docker ${args.join(' ')}`, args);
    expect(out).not.toContain('p4ssw0rd');
    expect(out).toContain('-e DB_URL=***');
    expect(out).toContain('boom while running docker run');
  });
});

describe('describeDockerCapturedOutput', () => {
  const args = ['pull', 'my-image:1'];

  it('prefers stderr, then stdout, then the caller fallback — all redacted', () => {
    expect(
      describeDockerCapturedOutput({ stderr: '  boom -e K=s3cretvalue \n' }, args, '(no output)')
    ).toBe('boom -e K=***');
    expect(
      describeDockerCapturedOutput(
        { stderr: '  ', stdout: ' pulled -e K=s3cretvalue ' },
        args,
        '(no output)'
      )
    ).toBe('pulled -e K=***');
    expect(describeDockerCapturedOutput({}, args, '(no output)')).toBe('(no output)');
  });

  it('prefers stderr when BOTH streams are non-empty — the precedence, pinned', () => {
    expect(
      describeDockerCapturedOutput(
        { stderr: 'from-stderr', stdout: 'from-stdout' },
        args,
        '(no output)'
      )
    ).toBe('from-stderr');
  });

  it('reads a Uint8Array stream too', () => {
    expect(
      describeDockerCapturedOutput(
        { stdout: new Uint8Array(Buffer.from(' pulled ', 'utf-8')) },
        args,
        '(no output)'
      )
    ).toBe('pulled');
  });

  it('does not throw on a rejection whose String() throws', () => {
    const hostile = Object.create(null) as object;
    expect(() => describeDockerFailure(hostile, args)).not.toThrow();
    expect(describeDockerFailure(hostile, args)).toContain('unstringifiable');
  });
});

const execFileAsync = promisify(execFile);
const NUL = String.fromCharCode(0);
const LIVE_SECRET = 'postgres://svc:P4SSW0RD@db.internal/app';

async function realNodeRejection(value: string): Promise<string> {
  try {
    await execFileAsync('/bin/echo', ['run', '-e', value, 'img']);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected /bin/echo to be refused; the premise of this block is gone');
}

describe.skipIf(process.platform === 'win32')(
  'spawn refusal, against a REAL Node rejection',
  () => {
    it.each([
      ['short value', 'DB_URL=' + LIVE_SECRET + NUL + 'tail'],
      // Long values matter: Node truncates the quoted element, so no whole-token match can work.
      ['1 KB value, secret first', 'DB_URL=' + LIVE_SECRET + 'x'.repeat(1024) + NUL + 'tail'],
      ['200 KB value', 'DB_URL=' + LIVE_SECRET + 'x'.repeat(200000) + NUL + 'tail'],
      ['multiline value', 'DB_URL=' + LIVE_SECRET + '\n'.repeat(60) + NUL + 'tail'],
      ['NUL in the key', 'DB' + NUL + 'URL=' + LIVE_SECRET],
    ])('masks the quoted argv element — %s', async (_name, value) => {
      const argv = ['run', '-e', value, 'img'];
      const message = await realNodeRejection(value);
      expect(message).toContain('P4SSW0RD');

      const out = redactDockerArgvInText(message, argv);
      expect(out).not.toContain(LIVE_SECRET);
      expect(out).not.toContain('P4SSW0RD');
      expect(out).toContain('must be a string without null bytes');
      expect(out).toMatch(/args\[\d\]/);
    });

    it('ignores a FORGED refusal clause inside an attacker-controlled value', () => {
      // The forged index must name a value-bearing element (args[2]), or the case passes
      // unanchored too.
      const argv = ['run', '-e', 'K=harmless-value', 'img'];
      const text =
        "docker: Error response from daemon: rejected 'args[2]' must be a " +
        "string without null bytes. Received 'x' -- and the REAL diagnostic follows";
      const out = redactDockerArgvInText(text, argv);
      expect(out).toContain('and the REAL diagnostic follows');
    });

    it('masks the TRUNCATED TAIL chunk, not just the complete ones', async () => {
      const LF = String.fromCharCode(10);
      const value = 'DB_URL=' + 'A'.repeat(60) + LF + LIVE_SECRET + 'C'.repeat(200) + NUL;
      // argv must match what realNodeRejection spawns: the repair resolves the index Node names.
      const argv = ['run', '-e', value, 'img'];
      const message = await realNodeRejection(value);
      expect(message).toContain('P4SSW0RD');

      const out = redactDockerArgvInText(message, argv);
      expect(out).not.toContain('P4SSW0RD');
      expect(out).not.toContain(LIVE_SECRET);
      expect(out).toContain("Received 'DB_URL=***'");
    });

    it('masks a PEM-shaped value whose truncation lands mid-chunk', async () => {
      const LF = String.fromCharCode(10);
      // The secret must follow the first newline closely, or Node's 128-char slice never reaches
      // it.
      const value =
        'KEY=-----BEGIN PRIVATE KEY-----' +
        LF +
        LIVE_SECRET +
        'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw'.repeat(6) +
        LF +
        '-----END PRIVATE KEY-----' +
        NUL;
      const argv = ['run', '-e', value, 'img'];
      const message = await realNodeRejection(value);
      expect(message).toContain('P4SSW0RD');
      expect(redactDockerArgvInText(message, argv)).not.toContain('P4SSW0RD');
    });

    it('repairs EVERY refusal clause, not just the first', async () => {
      const LF = String.fromCharCode(10);
      const first = 'DB=' + 'A'.repeat(150) + NUL;
      const second = 'API=' + 'B'.repeat(40) + LIVE_SECRET + 'y'.repeat(160) + NUL;
      const text = (await realNodeRejection(first)) + LF + (await realNodeRejection(second));
      expect(text).toContain('P4SSW0RD');
      const out = redactDockerArgvInText(text, ['run', '-e', second, 'img']);
      expect(out).not.toContain('P4SSW0RD');
    });

    it('an unterminated element does not eat the line after it', async () => {
      const LF = String.fromCharCode(10);
      const value = 'DB=' + 'A'.repeat(200) + LIVE_SECRET + NUL;
      const argv = ['run', '-e', value, 'img'];
      const message =
        (await realNodeRejection(value)) + LF + "Hint: docker's env file may be malformed";
      const out = redactDockerArgvInText(message, argv);
      expect(out).toContain('Hint: docker');
    });

    it('a forged clause in an env KEY does not delete the real diagnostics', () => {
      const LF = String.fromCharCode(10);
      const key = "X The argument 'args[9999]' must be a string. Received Y";
      const argv = ['run', '--rm', '-e', `${key}=s3cretvalue`, 'alpine:3'];
      const text =
        `Command failed: docker ${argv.join(' ')}${LF}` +
        `docker: Error response from daemon: no such image${LF}` +
        "OPERATOR HINT: run 'docker login'";
      const out = redactDockerArgvInText(text, argv);
      expect(out).toContain('no such image');
      expect(out).toContain('OPERATOR HINT');
      expect(out).not.toContain('s3cretvalue');
    });

    it('a crafted value cannot swallow the lines after the clause', () => {
      const LF = String.fromCharCode(10);
      const argv = ['run', '-e', 'K=v', 'img'];
      const text =
        "The argument 'args[2]' must be a string without null bytes. Received 'a'" +
        `${LF} + 'REAL DIAGNOSTIC${LF}second line' + 'b'${LF}survivor`;
      const out = redactDockerArgvInText(text, argv);
      // Assert the swallowed lines too: the last line survives even with a loose chunk separator.
      expect(out).toContain('REAL DIAGNOSTIC');
      expect(out).toContain('second line');
      expect(out).toContain('survivor');
    });

    it('preserves what FOLLOWS the quoted element — a stack trace, a hint line', () => {
      const argv = ['run', '-e', 'DB=' + LIVE_SECRET, 'img'];
      const text =
        "The argument 'args[2]' must be a string without null bytes. " +
        `Received 'DB=${LIVE_SECRET}'\n    at ChildProcess (node:internal)\nHint: check your env vars`;
      const out = redactDockerArgvInText(text, argv);
      expect(out).not.toContain('P4SSW0RD');
      expect(out).toContain("Received 'DB=***'");
      expect(out).toContain('at ChildProcess (node:internal)');
      expect(out).toContain('Hint: check your env vars');
    });

    it('repairs a refusal that is NOT the first thing in the text', () => {
      const argv = ['run', '-e', 'DB=' + LIVE_SECRET, 'img'];
      const text =
        'prelude line\n' +
        "The argument 'args[2]' must be a string without null bytes. " +
        `Received 'DB=${LIVE_SECRET}'`;
      const out = redactDockerArgvInText(text, argv);
      expect(out).not.toContain('P4SSW0RD');
      expect(out).toContain('prelude line');
      expect(out).toContain("Received 'DB=***'");
    });

    it('scans PAST a clause that does not resolve to reach a real one', async () => {
      // Needs a non-value-bearing decoy first, and a real truncated rejection so pass 1b cannot
      // mask it.
      const value = 'DB=' + LIVE_SECRET + 'x'.repeat(1024) + NUL + 'tail';
      const argv = ['run', '-e', value, 'img'];
      const text =
        "The argument 'args[0]' must be a string without null bytes. Received 'run'\n" +
        (await realNodeRejection(value));
      expect(text).toContain('P4SSW0RD');

      const out = redactDockerArgvInText(text, argv);
      expect(out).not.toContain('P4SSW0RD');
      expect(out).toContain("Received 'DB=***'");
      expect(out).toContain("Received 'run'");
    });

    it('fails CLOSED on an index that does not resolve', () => {
      const argv = ['run', '-e', 'DB=' + LIVE_SECRET, 'img'];
      const text =
        "The argument 'args[99999999999999999999]' must be a string without null bytes. " +
        `Received 'DB=${LIVE_SECRET}'`;
      const out = redactDockerArgvInText(text, argv);
      expect(out).not.toContain('P4SSW0RD');
      expect(out).toContain("Received '***'");
    });

    it('leaves a refusal naming a NON value-bearing element alone', () => {
      const argv = ['run', '-v', '/host/path' + NUL + '/x:/var/task', 'img'];
      const text =
        "The argument 'args[2]' must be a string without null bytes. Received '/host/path...'";
      expect(redactDockerArgvInText(text, argv)).toBe(text);
    });
  }
);

describe('finch VM argv exposure (issue #3600)', () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let savedDocker: string | undefined;
  let savedOptIn: string | undefined;

  function setPlatform(p: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: p });
  }

  beforeEach(() => {
    savedDocker = process.env['CDK_DOCKER'];
    savedOptIn = process.env[ALLOW_SECRETS_ON_ARGV_ENV];
    delete process.env[ALLOW_SECRETS_ON_ARGV_ENV];
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platformDescriptor);
    if (savedDocker === undefined) delete process.env['CDK_DOCKER'];
    else process.env['CDK_DOCKER'] = savedDocker;
    if (savedOptIn === undefined) delete process.env[ALLOW_SECRETS_ON_ARGV_ENV];
    else process.env[ALLOW_SECRETS_ON_ARGV_ENV] = savedOptIn;
  });

  it.each([
    ['finch', 'darwin', true],
    ['/opt/homebrew/bin/finch', 'darwin', true],
    ['Finch', 'darwin', true],
    ['C:\\Program Files\\Finch\\bin\\finch.exe', 'win32', true],
    ['FINCH.EXE', 'win32', true],
    ['finch', 'win32', true],
    ['finch', 'linux', false],
    ['/usr/local/bin/finch', 'linux', false],
    ['docker', 'darwin', false],
    ['podman', 'darwin', false],
    ['nerdctl', 'darwin', false],
    ['/usr/local/bin/finch-wrapper', 'darwin', false],
    ['nerdctl.lima', 'darwin', false],
  ] as const)('isFinchVmClient(%j, %s) is %s', (cmd, platform, expected) => {
    expect(isFinchVmClient(cmd, platform)).toBe(expected);
  });

  it('isFinchVmClient defaults to the CDK_DOCKER binary and the running platform', () => {
    setPlatform('darwin');
    process.env['CDK_DOCKER'] = '/opt/homebrew/bin/finch';
    expect(isFinchVmClient()).toBe(true);
    delete process.env['CDK_DOCKER'];
    expect(isFinchVmClient()).toBe(false);
    process.env['CDK_DOCKER'] = 'finch';
    setPlatform('linux');
    expect(isFinchVmClient()).toBe(false);
  });

  it('refuses a template secret under finch on macOS, naming it and the opt-in', () => {
    setPlatform('darwin');
    process.env['CDK_DOCKER'] = 'finch';
    const msg = finchSecretArgvRefusal(['DB_PASSWORD', 'API_KEY'], "Container 'app'");
    expect(msg).toBeDefined();
    expect(msg).toContain("Container 'app': refusing to forward secret(s) DB_PASSWORD, API_KEY");
    expect(msg).toContain(`${ALLOW_SECRETS_ON_ARGV_ENV}=1`);
    expect(msg).toContain('limactl');
  });

  it('names a repeated secret once', () => {
    setPlatform('darwin');
    process.env['CDK_DOCKER'] = 'finch';
    const msg = finchSecretArgvRefusal(['DB_PASSWORD', 'DB_PASSWORD'], 'Container')!;
    expect(msg.match(/DB_PASSWORD/g)).toHaveLength(1);
  });

  it('says the opt-in holds while set, not for one run', () => {
    setPlatform('darwin');
    process.env['CDK_DOCKER'] = 'finch';
    expect(finchSecretArgvRefusal(['DB_PASSWORD'], 'Container')).toContain('while it stays set');
  });

  it('refuses under finch on Windows too', () => {
    setPlatform('win32');
    process.env['CDK_DOCKER'] = 'finch.exe';
    expect(finchSecretArgvRefusal(['DB_PASSWORD'], 'Container')).toBeDefined();
  });

  it('renders a hostile secret name through displayIdent (no raw control bytes)', () => {
    setPlatform('darwin');
    process.env['CDK_DOCKER'] = 'finch';
    const msg = finchSecretArgvRefusal(['EVIL\u001b[31mNAME'], 'Container')!;
    expect(msg).not.toContain('\u001b');
  });

  it.each([
    ['no secret names', [] as string[], 'darwin' as NodeJS.Platform, 'finch', undefined],
    ['finch on Linux', ['DB_PASSWORD'], 'linux' as NodeJS.Platform, 'finch', undefined],
    ['docker on macOS', ['DB_PASSWORD'], 'darwin' as NodeJS.Platform, 'docker', undefined],
    ['podman on macOS', ['DB_PASSWORD'], 'darwin' as NodeJS.Platform, 'podman', undefined],
    ['opt-in 1', ['DB_PASSWORD'], 'darwin' as NodeJS.Platform, 'finch', '1'],
    ['opt-in TRUE', ['DB_PASSWORD'], 'darwin' as NodeJS.Platform, 'finch', 'TRUE'],
  ])('does not refuse: %s', (_label, names, platform, docker, optIn) => {
    setPlatform(platform);
    process.env['CDK_DOCKER'] = docker;
    if (optIn !== undefined) process.env[ALLOW_SECRETS_ON_ARGV_ENV] = optIn;
    expect(finchSecretArgvRefusal(names, 'Container')).toBeUndefined();
  });

  it.each(['0', 'false', 'yes', ''])('an opt-in value of %j does not opt in', (optIn) => {
    setPlatform('darwin');
    process.env['CDK_DOCKER'] = 'finch';
    process.env[ALLOW_SECRETS_ON_ARGV_ENV] = optIn;
    expect(finchSecretArgvRefusal(['DB_PASSWORD'], 'Container')).toBeDefined();
  });
});
