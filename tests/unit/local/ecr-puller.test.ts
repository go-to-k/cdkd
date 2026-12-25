import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { NodeHttpHandler } from '@smithy/node-http-handler';

// STS + ECR client mocks. The hoisted captures let each test set the
// canned response per-call.
const stsSendMock = vi.fn();
const stsConstructorMock = vi.fn();
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn((config: unknown) => {
    stsConstructorMock(config);
    return {
      send: stsSendMock,
      destroy: vi.fn(),
    };
  }),
  GetCallerIdentityCommand: vi.fn((input: unknown) => ({ _kind: 'GetCallerIdentity', input })),
  AssumeRoleCommand: vi.fn((input: unknown) => ({ _kind: 'AssumeRole', input })),
}));

const ecrSendMock = vi.fn();
const ecrConstructorMock = vi.fn();
vi.mock('@aws-sdk/client-ecr', () => ({
  ECRClient: vi.fn((config: unknown) => {
    ecrConstructorMock(config);
    return {
      send: ecrSendMock,
      destroy: vi.fn(),
    };
  }),
  GetAuthorizationTokenCommand: vi.fn((input: unknown) => ({ input })),
}));

// Mock the docker-cmd helpers. `vi.mock` is hoisted ABOVE top-level
// `const`s, so the stub functions go through `vi.hoisted(...)`.
const { runDockerMock, spawnForegroundMock } = vi.hoisted(() => ({
  runDockerMock: vi.fn(),
  spawnForegroundMock: vi.fn(),
}));
vi.mock('../../../src/utils/docker-cmd.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/utils/docker-cmd.js')>(
    '../../../src/utils/docker-cmd.js'
  );
  return {
    ...actual,
    runDockerStreaming: runDockerMock,
  };
});
// The `docker pull` foreground call still uses `spawn` directly (so it
// can inherit stdio). Stub that path via `node:child_process.spawn`.
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    spawn: (...args: unknown[]) => {
      // A number returned by the stub is the child's exit code (default 0),
      // so a case can fail the pull with `spawnForegroundMock.mockReturnValueOnce(1)`.
      const stubbed: unknown = spawnForegroundMock(...args);
      const exitCode = typeof stubbed === 'number' ? stubbed : 0;
      const handlers: Record<string, ((arg?: unknown) => void)[]> = {};
      const proc = {
        stdin: { write: vi.fn(), end: vi.fn() },
        stderr: { on: vi.fn() },
        stdout: { on: vi.fn() },
        on: (evt: string, cb: (arg?: unknown) => void) => {
          (handlers[evt] ??= []).push(cb);
          if (evt === 'close') {
            setImmediate(() => cb(exitCode));
          }
        },
        once: (evt: string, cb: (arg?: unknown) => void) => {
          if (evt === 'close') setImmediate(() => cb(exitCode));
        },
        kill: vi.fn(),
      };
      return proc as unknown;
    },
  };
});

import {
  __resetStsCachesForTesting,
  canonicalizeImageUriHost,
  parseEcrUri,
  pullEcrImage,
} from '../../../src/local/ecr-puller.js';
import { formatError, LocalInvokeBuildError } from '../../../src/utils/error-handler.js';
import { DockerImageReferenceError } from '../../../src/utils/docker-cmd.js';
import { AwsClients, resetAwsClients, setAwsClients } from '../../../src/utils/aws-clients.js';
import {
  resetAwsClientDefaults,
  setAssumedRoleCredentials,
  setPreAssumeEnvCredentials,
} from '../../../src/utils/aws-client-defaults.js';
import { ECR_REGISTRY_HOST_FORMS, parseEcrRegistryHost } from '../../../src/utils/ecr-uri.js';
import { extractEcrRepoComponent } from '../../../src/local/ecs-task-resolver/image.js';
import { resolveEcsTaskTarget } from '../../../src/local/ecs-task-resolver.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

// awsClientDefaults()'s connect-bounded request handler (go-to-k/cdkd#8597).
const PLAIN_HANDLER = { requestHandler: expect.any(NodeHttpHandler), logger: expect.anything() };

describe('parseEcrUri', () => {
  it('parses a same-region ECR URI', () => {
    const parsed = parseEcrUri('123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo:abcdef1234');
    expect(parsed).toEqual({
      accountId: '123456789012',
      region: 'us-east-1',
      repository: 'my-repo',
      tag: 'abcdef1234',
      canonicalUri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo:abcdef1234',
    });
  });

  it('returns undefined for non-ECR URIs', () => {
    expect(parseEcrUri('public.ecr.aws/lambda/nodejs:20')).toBeUndefined();
    expect(parseEcrUri('docker.io/library/node:20')).toBeUndefined();
  });

  it('parses cn region (.amazonaws.com.cn)', () => {
    const parsed = parseEcrUri('123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/repo:tag');
    expect(parsed?.region).toBe('cn-north-1');
  });

  // ---------- partition URL suffixes (issue #1758) ----------
  // The host suffix is derived from the region via
  // `derivePartitionAndUrlSuffix`, so every partition the shared helper knows
  // classifies as ECR. Each non-commercial case is paired with a commercial
  // counter-case asserting the unchanged parse.

  it('parses a us-iso region (.c2s.ic.gov) — commercial parse unchanged', () => {
    expect(parseEcrUri('123456789012.dkr.ecr.us-iso-east-1.c2s.ic.gov/my-repo:abcdef1234')).toEqual({
      accountId: '123456789012',
      region: 'us-iso-east-1',
      repository: 'my-repo',
      tag: 'abcdef1234',
      canonicalUri: '123456789012.dkr.ecr.us-iso-east-1.c2s.ic.gov/my-repo:abcdef1234',
    });
    expect(parseEcrUri('123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo:abcdef1234')).toEqual({
      accountId: '123456789012',
      region: 'us-east-1',
      repository: 'my-repo',
      tag: 'abcdef1234',
      canonicalUri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo:abcdef1234',
    });
  });

  it('parses a us-isob region (.sc2s.sgov.gov) and a us-gov region (.amazonaws.com)', () => {
    expect(parseEcrUri('123456789012.dkr.ecr.us-isob-east-1.sc2s.sgov.gov/repo:tag')).toEqual({
      accountId: '123456789012',
      region: 'us-isob-east-1',
      repository: 'repo',
      tag: 'tag',
      canonicalUri: '123456789012.dkr.ecr.us-isob-east-1.sc2s.sgov.gov/repo:tag',
    });
    // GovCloud shares the commercial suffix — the mapping is not "anything
    // non-commercial gets a different host".
    expect(parseEcrUri('123456789012.dkr.ecr.us-gov-west-1.amazonaws.com/repo:tag')).toEqual({
      accountId: '123456789012',
      region: 'us-gov-west-1',
      repository: 'repo',
      tag: 'tag',
      canonicalUri: '123456789012.dkr.ecr.us-gov-west-1.amazonaws.com/repo:tag',
    });
  });

  it('rejects a host whose suffix is not the one that region uses', () => {
    // Widening the suffix must not turn the pattern into "any host": a
    // look-alike registry cdkd does not own would otherwise get a docker login.
    expect(parseEcrUri('123456789012.dkr.ecr.us-east-1.example.com/repo:tag')).toBeUndefined();
    // ...nor may a commercial region borrow the aws-cn suffix.
    expect(parseEcrUri('123456789012.dkr.ecr.us-east-1.amazonaws.com.cn/repo:tag')).toBeUndefined();
  });

  it('keeps parsing a nested repository path under a non-commercial suffix', () => {
    expect(parseEcrUri('123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/team/app:v1')).toEqual({
      accountId: '123456789012',
      region: 'cn-north-1',
      repository: 'team/app',
      tag: 'v1',
      canonicalUri: '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/team/app:v1',
    });
    expect(parseEcrUri('123456789012.dkr.ecr.us-east-1.amazonaws.com/team/app:v1')).toEqual({
      accountId: '123456789012',
      region: 'us-east-1',
      repository: 'team/app',
      tag: 'v1',
      canonicalUri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/team/app:v1',
    });
  });
});

/**
 * Issue [#1801](https://github.com/go-to-k/cdkd/issues/1801): docker's
 * credential store is keyed on the hostname VERBATIM, so a mixed-case host
 * authenticated against neither the login endpoint nor the pull reference.
 * Only the DOMAIN may be folded — the repository path and tag decide WHICH
 * image is pulled.
 */
/**
 * The host fold must be ASCII-only. A full Unicode fold ran BEFORE
 * `parseEcrRegistryHost`'s raw-capture charset guard and turned the Kelvin sign
 * U+212A into ASCII `k`, so the guard saw a clean host and accepted it.
 */
describe('parseEcrUri refuses a host that only a Unicode fold makes ASCII', () => {
  it('a Kelvin sign in the REGION is refused, not read as the region `us-keast-1`', () => {
    expect(
      parseEcrUri('123456789012.dkr.ecr-fips.us-Keast-1.amazonaws.com/r:t')
    ).toBeUndefined();
  });

  it('a Kelvin sign in the LABELS is refused, not resolved to the plain form', () => {
    expect(parseEcrUri('123456789012.dKr.ecr.us-east-1.amazonaws.com/r:t')).toBeUndefined();
  });

  it('a dotted capital I (U+0130) in the region is refused', () => {
    // Regression guard rather than a discriminator: U+0130 folds to `i` plus a
    // COMBINING dot, which is non-ASCII either way.
    expect(parseEcrUri('123456789012.dkr.ecr.us-İast-1.amazonaws.com/r:t')).toBeUndefined();
  });

  it('upper-case ASCII still folds and is accepted (negative control)', () => {
    expect(parseEcrUri('123456789012.DKR.ECR-FIPS.US-EAST-1.AMAZONAWS.COM/r:t')).toMatchObject({
      region: 'us-east-1',
      canonicalUri: '123456789012.dkr.ecr-fips.us-east-1.amazonaws.com/r:t',
    });
  });

  it('canonicalizeImageUriHost leaves a non-ASCII code point as written', () => {
    expect(canonicalizeImageUriHost('Reg.K.Example/Repo:T')).toBe('reg.K.example/Repo:T');
  });
});

/**
 * go-to-k/cdkd#8440: every ECR-URI reader agrees on the three reference forms.
 * A `Fn::GetAtt RepositoryUri` image carries no tag; Docker and ECS read it as
 * `:latest`, so the puller names it that way where it checks and pulls.
 */
describe('every ECR-URI reader accepts an untagged, tagged or digest reference', () => {
  const HOST = '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn';
  const DIGEST = `sha256:${'a'.repeat(64)}`;
  const FORMS = [
    { name: 'untagged', uri: `${HOST}/team/app`, tag: 'latest', canonical: `${HOST}/team/app:latest` },
    { name: 'tagged', uri: `${HOST}/team/app:v1`, tag: 'v1', canonical: `${HOST}/team/app:v1` },
    { name: 'digest', uri: `${HOST}/team/app@${DIGEST}`, digest: DIGEST, canonical: `${HOST}/team/app@${DIGEST}` },
    {
      name: 'tag and digest',
      uri: `${HOST}/team/app:v1@${DIGEST}`,
      tag: 'v1',
      digest: DIGEST,
      canonical: `${HOST}/team/app:v1@${DIGEST}`,
    },
  ];

  it.each(FORMS)('parseEcrUri: $name', ({ uri, tag, digest, canonical }) => {
    const parsed = parseEcrUri(uri);
    expect(parsed).toMatchObject({
      accountId: '123456789012',
      region: 'cn-north-1',
      repository: 'team/app',
      canonicalUri: canonical,
    });
    expect(parsed?.tag).toBe(tag);
    expect(parsed?.digest).toBe(digest);
  });

  it.each(FORMS)('parseEcrRegistryHost and extractEcrRepoComponent: $name', ({ uri }) => {
    expect(parseEcrRegistryHost(uri)).toEqual({ accountId: '123456789012', region: 'cn-north-1' });
    expect(extractEcrRepoComponent(uri)).toBe('team/app');
  });

  it.each(FORMS)('the ECS image classifier: $name', ({ uri }) => {
    const stack = {
      stackName: 'S',
      displayName: 'S',
      artifactId: 'S',
      dependencyNames: [],
      region: 'cn-north-1',
      template: {
        Resources: {
          Task: {
            Type: 'AWS::ECS::TaskDefinition',
            Properties: { ContainerDefinitions: [{ Name: 'app', Image: uri }] },
          },
        },
      },
    } as unknown as StackInfo;
    expect(resolveEcsTaskTarget('Task', [stack]).containers[0]!.image).toMatchObject({
      kind: 'ecr',
      uri,
      account: '123456789012',
      region: 'cn-north-1',
    });
  });

  it.each([`${HOST}/`, `${HOST}/app:`, `${HOST}/app@`, `${HOST}/app@notadigest`])(
    'parseEcrUri refuses the malformed reference %s',
    (uri) => {
      expect(parseEcrUri(uri)).toBeUndefined();
    }
  );
});

describe('canonicalizeImageUriHost (issue #1801)', () => {
  it('lower-cases the host and leaves the repository path + tag untouched', () => {
    expect(
      canonicalizeImageUriHost('123456789012.dkr.ecr.US-EAST-1.AmazonAWS.com/My-Repo:AbcDef')
    ).toBe('123456789012.dkr.ecr.us-east-1.amazonaws.com/My-Repo:AbcDef');
  });

  it('is a no-op on an already lower-case host', () => {
    const uri = '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo:abcdef1234';
    expect(canonicalizeImageUriHost(uri)).toBe(uri);
  });

  it('leaves a reference with no host separator alone', () => {
    // A bare `Name:Tag` has no `/`, so there is no host to fold — and folding
    // the whole string would rewrite the repository name.
    expect(canonicalizeImageUriHost('MyImage:Latest')).toBe('MyImage:Latest');
  });

  it('leaves a DOMAIN-LESS first component alone (it is a repo path, not a host)', () => {
    // Docker treats component 1 as a registry only when it contains a `.` or a
    // `:` or equals `localhost`; `MyOrg/MyRepo:tag` means
    // `docker.io/MyOrg/MyRepo:tag`, so folding `MyOrg` would name a DIFFERENT
    // image. Inert behind the strict ECR host check today, but the exported
    // contract has to be the real one.
    expect(canonicalizeImageUriHost('MyOrg/MyRepo:tag')).toBe('MyOrg/MyRepo:tag');
    expect(canonicalizeImageUriHost('Library/Node:20')).toBe('Library/Node:20');
  });

  it('DOES fold the three component shapes docker treats as a registry', () => {
    // The counter-polarity of the guard above: a dot, a port, or the literal
    // `localhost` all make component 1 a host, so all three must still fold.
    expect(canonicalizeImageUriHost('Registry.Example.COM/My-Repo:tag')).toBe(
      'registry.example.com/My-Repo:tag'
    );
    expect(canonicalizeImageUriHost('MyHost:5000/My-Repo:tag')).toBe('myhost:5000/My-Repo:tag');
    expect(canonicalizeImageUriHost('LOCALHOST/My-Repo:tag')).toBe('LOCALHOST/My-Repo:tag');
    expect(canonicalizeImageUriHost('localhost/My-Repo:tag')).toBe('localhost/My-Repo:tag');
  });

  it('preserves a :port, a digest pin, and a tag-less reference', () => {
    // The host may carry a port (folded with the rest of the host); the tail
    // may be a digest or absent entirely. None of those may be rewritten.
    expect(canonicalizeImageUriHost('123456789012.dkr.ecr.US-EAST-1.amazonaws.com:443/R:t')).toBe(
      '123456789012.dkr.ecr.us-east-1.amazonaws.com:443/R:t'
    );
    expect(
      canonicalizeImageUriHost(
        '123456789012.dkr.ecr.US-EAST-1.amazonaws.com/My-Repo@sha256:ABCDEF0123456789'
      )
    ).toBe('123456789012.dkr.ecr.us-east-1.amazonaws.com/My-Repo@sha256:ABCDEF0123456789');
    expect(canonicalizeImageUriHost('123456789012.dkr.ecr.US-EAST-1.amazonaws.com/My-Repo')).toBe(
      '123456789012.dkr.ecr.us-east-1.amazonaws.com/My-Repo'
    );
  });
});

describe('parseEcrUri host-case canonicalization (issue #1801)', () => {
  it('classifies a mixed-case genuine ECR host as ECR and returns the canonical URI', () => {
    expect(
      parseEcrUri('123456789012.DKR.ECR.US-EAST-1.AMAZONAWS.COM/My-Repo:AbcDef1234')
    ).toEqual({
      accountId: '123456789012',
      region: 'us-east-1',
      repository: 'My-Repo',
      tag: 'AbcDef1234',
      canonicalUri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/My-Repo:AbcDef1234',
    });
  });

  it('classifies a mixed-case aws-cn host correctly — commercial parse unchanged', () => {
    // Composes with issue #1795: `derivePartitionAndUrlSuffix` now canonicalizes
    // the region too, so `CN-NORTH-1` resolves to `amazonaws.com.cn` instead of
    // falling through to commercial and rejecting this host as a look-alike.
    expect(parseEcrUri('123456789012.dkr.ecr.CN-NORTH-1.amazonaws.com.cn/repo:tag')).toEqual({
      accountId: '123456789012',
      region: 'cn-north-1',
      repository: 'repo',
      tag: 'tag',
      canonicalUri: '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/repo:tag',
    });
    expect(parseEcrUri('123456789012.dkr.ecr.us-east-1.amazonaws.com/repo:tag')).toEqual({
      accountId: '123456789012',
      region: 'us-east-1',
      repository: 'repo',
      tag: 'tag',
      canonicalUri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/repo:tag',
    });
  });

  it('still rejects a mixed-case LOOK-ALIKE host', () => {
    // Folding case must not weaken the #1758 strict host check.
    expect(parseEcrUri('123456789012.dkr.ecr.US-EAST-1.EXAMPLE.COM/repo:tag')).toBeUndefined();
  });
});

describe('pullEcrImage', () => {
  beforeEach(() => {
    stsSendMock.mockReset();
    stsConstructorMock.mockReset();
    ecrSendMock.mockReset();
    ecrConstructorMock.mockReset();
    runDockerMock.mockReset();
    runDockerMock.mockResolvedValue({ stdout: '', stderr: '' });
    spawnForegroundMock.mockReset();
    delete process.env['AWS_REGION'];
    delete process.env['AWS_DEFAULT_REGION'];
    // Drain the module-level STS caches so cached credentials from one test
    // don't bleed into the next.
    __resetStsCachesForTesting();
  });

  it('rejects non-ECR image URIs with LocalInvokeBuildError', async () => {
    await expect(
      pullEcrImage('public.ecr.aws/lambda/nodejs:20', { skipPull: false })
    ).rejects.toBeInstanceOf(LocalInvokeBuildError);
  });

  it('same-account / same-region: fast path, no AssumeRole, docker login + pull issued', async () => {
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://111111111111.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';
    const result = await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
    });
    expect(result).toBe('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t');

    // STS was called once (GetCallerIdentity) — no AssumeRole.
    expect(stsSendMock).toHaveBeenCalledTimes(1);
    expect(stsSendMock.mock.calls[0]![0]._kind).toBe('GetCallerIdentity');

    // ECR client was built without explicit credentials (default chain).
    expect(ecrConstructorMock).toHaveBeenCalledTimes(1);
    const ecrConfig = ecrConstructorMock.mock.calls[0]![0] as { region?: string; credentials?: unknown };
    expect(ecrConfig.region).toBe('us-east-1');
    expect(ecrConfig.credentials).toBeUndefined();

    expect(ecrSendMock).toHaveBeenCalled();
    const loginCall = runDockerMock.mock.calls.find(
      ([args]) => Array.isArray(args) && args[0] === 'login'
    );
    expect(loginCall).toBeDefined();
    expect(spawnForegroundMock).toHaveBeenCalledTimes(1);
    const [, pullArgs] = spawnForegroundMock.mock.calls[0] as [string, string[]];
    expect(pullArgs[0]).toBe('pull');
  });

  it('cross-region: uses image region for ECR client, no longer hard-errors', async () => {
    // Pre-#455 cdkd hard-errored here. Post-#455 it proceeds and builds
    // the ECR client for the URI's region (not the caller's region).
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://111111111111.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-west-2';
    const result = await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
    });
    expect(result).toBe('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t');

    // The ECR client was built for the URI's region, NOT the caller's.
    const ecrConfig = ecrConstructorMock.mock.calls[0]![0] as { region?: string };
    expect(ecrConfig.region).toBe('us-east-1');
  });

  it('cross-account WITHOUT --ecr-role-arn: proceeds with caller creds + info log', async () => {
    // Pre-#455 cdkd hard-errored. Post-#455 cdkd proceeds with the
    // caller's credentials — works when the target ECR repository's
    // resource policy grants cross-account access directly. If AWS
    // rejects with AccessDenied the user is pointed at --ecr-role-arn.
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://999999999999.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';
    const result = await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
    });
    expect(result).toBe('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t');

    // No AssumeRole was issued.
    const assumeRoleCalls = stsSendMock.mock.calls.filter((c) => c[0]._kind === 'AssumeRole');
    expect(assumeRoleCalls).toHaveLength(0);

    // ECR client built without explicit credentials (default chain).
    const ecrConfig = ecrConstructorMock.mock.calls[0]![0] as { credentials?: unknown };
    expect(ecrConfig.credentials).toBeUndefined();
  });

  it('cross-account WITH --ecr-role-arn: issues AssumeRole + threads creds into ECR client', async () => {
    // GetCallerIdentity returns caller account; AssumeRole returns
    // temp creds for the target account.
    stsSendMock
      .mockResolvedValueOnce({ Account: '111111111111' })
      .mockResolvedValueOnce({
        Credentials: {
          AccessKeyId: 'ASIAEXAMPLE',
          SecretAccessKey: 'examplesecret',
          SessionToken: 'examplesessiontoken',
          Expiration: new Date('2030-01-01T00:00:00Z'),
        },
      });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://999999999999.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';
    const result = await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
      ecrRoleArn: 'arn:aws:iam::999999999999:role/CrossAccountEcrPull',
    });
    expect(result).toBe('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t');

    // Two STS calls: GetCallerIdentity then AssumeRole.
    expect(stsSendMock).toHaveBeenCalledTimes(2);
    expect(stsSendMock.mock.calls[0]![0]._kind).toBe('GetCallerIdentity');
    expect(stsSendMock.mock.calls[1]![0]._kind).toBe('AssumeRole');
    const assumeRoleInput = stsSendMock.mock.calls[1]![0].input;
    expect(assumeRoleInput.RoleArn).toBe('arn:aws:iam::999999999999:role/CrossAccountEcrPull');
    expect(assumeRoleInput.RoleSessionName).toMatch(/^cdkd-local-ecr-/);

    // ECR client built with the temp creds.
    const ecrConfig = ecrConstructorMock.mock.calls[0]![0] as {
      credentials?: { accessKeyId?: string; sessionToken?: string };
      region?: string;
    };
    expect(ecrConfig.credentials).toBeDefined();
    expect(ecrConfig.credentials?.accessKeyId).toBe('ASIAEXAMPLE');
    expect(ecrConfig.credentials?.sessionToken).toBe('examplesessiontoken');
    expect(ecrConfig.region).toBe('us-east-1');
  });

  it('under a published --role-arn: the --ecr-role-arn AssumeRole is signed by the CALLER, the pull by the hop credentials', async () => {
    setPreAssumeEnvCredentials({
      accessKeyId: 'AKIACALLER',
      secretAccessKey: 'caller-secret',
      sessionToken: 'caller-token',
    });
    setAssumedRoleCredentials({
      accessKeyId: 'ASIADEPLOYROLE',
      secretAccessKey: 'deploy-secret',
      sessionToken: 'deploy-token',
    });
    try {
      stsSendMock
        .mockResolvedValueOnce({ Account: '111111111111' })
        .mockResolvedValueOnce({
          Credentials: {
            AccessKeyId: 'ASIAHOP',
            SecretAccessKey: 'hop-secret',
            SessionToken: 'hop-token',
          },
        });
      ecrSendMock.mockResolvedValue({
        authorizationData: [
          {
            authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
            proxyEndpoint: 'https://999999999999.dkr.ecr.us-east-1.amazonaws.com',
          },
        ],
      });
      process.env['AWS_REGION'] = 'us-east-1';
      await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
        skipPull: false,
        ecrRoleArn: 'arn:aws:iam::999999999999:role/CrossAccountEcrPull',
      });

      // STS client #1 (GetCallerIdentity) is cdkd's own call: the role.
      const callerIdentityCfg = stsConstructorMock.mock.calls[0]![0] as {
        credentials?: { accessKeyId?: string };
      };
      expect(callerIdentityCfg.credentials?.accessKeyId).toBe('ASIADEPLOYROLE');
      // STS client #2 (the AssumeRole hop) is signed by the caller.
      const hopCfg = stsConstructorMock.mock.calls[1]![0] as {
        credentials?: { accessKeyId?: string; secretAccessKey?: string; sessionToken?: string };
      };
      expect(hopCfg.credentials).toEqual({
        accessKeyId: 'AKIACALLER',
        secretAccessKey: 'caller-secret',
        sessionToken: 'caller-token',
      });
      // The pull keeps the credentials the hop returned.
      const ecrCfg = ecrConstructorMock.mock.calls[0]![0] as {
        credentials?: { accessKeyId?: string };
      };
      expect(ecrCfg.credentials?.accessKeyId).toBe('ASIAHOP');
    } finally {
      resetAwsClientDefaults();
    }
  });

  describe('the --ecr-role-arn hop client under a published --role-arn and a configured identity', () => {
    const publishRole = (): void => {
      setPreAssumeEnvCredentials({
        accessKeyId: 'AKIACALLER',
        secretAccessKey: 'caller-secret',
        sessionToken: 'caller-token',
      });
      setAssumedRoleCredentials({
        accessKeyId: 'ASIADEPLOYROLE',
        secretAccessKey: 'deploy-secret',
        sessionToken: 'deploy-token',
      });
    };
    const runPull = async (): Promise<{ profile?: string; credentials?: unknown }> => {
      stsSendMock.mockResolvedValueOnce({ Account: '111111111111' }).mockResolvedValueOnce({
        Credentials: {
          AccessKeyId: 'ASIAHOP',
          SecretAccessKey: 'hop-secret',
          SessionToken: 'hop-token',
        },
      });
      ecrSendMock.mockResolvedValue({
        authorizationData: [
          {
            authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
            proxyEndpoint: 'https://999999999999.dkr.ecr.us-east-1.amazonaws.com',
          },
        ],
      });
      process.env['AWS_REGION'] = 'us-east-1';
      await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
        skipPull: false,
        ecrRoleArn: 'arn:aws:iam::999999999999:role/CrossAccountEcrPull',
      });
      return stsConstructorMock.mock.calls[1]![0] as { profile?: string; credentials?: unknown };
    };

    afterEach(() => {
      resetAwsClients();
      resetAwsClientDefaults();
    });

    it('a configured profile reaches the hop client, and the role credentials do not', async () => {
      publishRole();
      setAwsClients(new AwsClients({ region: 'us-east-1', profile: 'workload-profile' }));
      const hopCfg = await runPull();
      expect(hopCfg.profile).toBe('workload-profile');
      expect(hopCfg.credentials).toBeUndefined();
    });

    it('explicit credentials win over the ignoreAssumedRole default', async () => {
      publishRole();
      const explicit = { accessKeyId: 'AKIAEXPLICIT', secretAccessKey: 'explicit-secret' };
      setAwsClients(new AwsClients({ region: 'us-east-1', credentials: explicit }));
      const hopCfg = await runPull();
      expect(hopCfg.credentials).toEqual(explicit);
    });
  });

  it('same-account WITH --ecr-role-arn: still issues AssumeRole (explicit opt-in)', async () => {
    // Per design: an explicit `--ecr-role-arn` always takes effect even
    // on same-account pulls — useful when the caller's identity does
    // not have ECR permissions but the role does.
    stsSendMock
      .mockResolvedValueOnce({ Account: '111111111111' })
      .mockResolvedValueOnce({
        Credentials: {
          AccessKeyId: 'ASIAEXAMPLE',
          SecretAccessKey: 'examplesecret',
          SessionToken: 'examplesessiontoken',
        },
      });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://111111111111.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';
    await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
      ecrRoleArn: 'arn:aws:iam::111111111111:role/EcrPull',
    });
    const assumeRoleCalls = stsSendMock.mock.calls.filter((c) => c[0]._kind === 'AssumeRole');
    expect(assumeRoleCalls).toHaveLength(1);
  });

  it('cross-region + cross-account + --ecr-role-arn: full STS hop + region-correct ECR client', async () => {
    stsSendMock
      .mockResolvedValueOnce({ Account: '111111111111' })
      .mockResolvedValueOnce({
        Credentials: {
          AccessKeyId: 'ASIAEXAMPLE',
          SecretAccessKey: 'examplesecret',
          SessionToken: 'examplesessiontoken',
        },
      });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://999999999999.dkr.ecr.eu-west-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';
    await pullEcrImage('999999999999.dkr.ecr.eu-west-1.amazonaws.com/r:t', {
      skipPull: false,
      ecrRoleArn: 'arn:aws:iam::999999999999:role/CrossAccountEcrPull',
    });
    const ecrConfig = ecrConstructorMock.mock.calls[0]![0] as {
      region?: string;
      credentials?: { accessKeyId?: string };
    };
    expect(ecrConfig.region).toBe('eu-west-1');
    expect(ecrConfig.credentials?.accessKeyId).toBe('ASIAEXAMPLE');
  });

  it('--ecr-role-arn AssumeRole failure surfaces actionable LocalInvokeBuildError', async () => {
    const stsFailure = Object.assign(new Error('User x is not authorized to perform: sts:AssumeRole'), {
      name: 'AccessDenied',
      $fault: 'client',
      $metadata: { httpStatusCode: 403 },
    });
    stsSendMock
      .mockResolvedValueOnce({ Account: '111111111111' })
      .mockRejectedValueOnce(stsFailure);
    const err = await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
      ecrRoleArn: 'arn:aws:iam::999999999999:role/Bad',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LocalInvokeBuildError);
    expect((err as Error).message).toMatch(
      /Failed to assume role .* for ECR pull: AccessDenied: User x is not authorized/
    );
    // go-to-k/cdkd#2075: the cause still carries what the classifiers that
    // walk `.cause` read -- through a REDACTED copy (go-to-k/cdkd#4857).
    const cause = (err as Error).cause as Error & { $metadata?: unknown; $fault?: unknown };
    expect(cause.name).toBe('AccessDenied');
    expect(cause.$metadata).toEqual({ httpStatusCode: 403 });
    expect(cause.$fault).toBe('client');
  });

  /**
   * go-to-k/cdkd#4857: a credential-chain failure's text (a `credential_process`
   * helper's command line) is withheld from the THROWN message AND from the
   * `Caused by:` line `formatError` prints under it, at all three ECR-pull
   * relays. The failure is shaped as the SDK raises it: no `$fault`, but the
   * retry middleware's `$metadata`.
   */
  it.each([
    [
      'STS GetCallerIdentity',
      () => {
        stsSendMock.mockRejectedValueOnce(
          Object.assign(new Error('The security token included in the request is expired'), {
            name: 'ExpiredTokenException',
            $fault: 'client',
            $metadata: { httpStatusCode: 403 },
          })
        );
      },
      'STS GetCallerIdentity failed while preparing the ECR pull: ExpiredTokenException: The security token included in the request is expired. Verify',
    ],
    [
      'ECR GetAuthorizationToken',
      () => {
        stsSendMock.mockResolvedValueOnce({ Account: '999999999999' });
        ecrSendMock.mockRejectedValueOnce(
          Object.assign(new Error('User x is not authorized to perform: ecr:GetAuthorizationToken'), {
            name: 'AccessDeniedException',
            $fault: 'client',
            $metadata: { httpStatusCode: 400 },
          })
        );
      },
      'ECR GetAuthorizationToken failed (account=999999999999, region=us-east-1): AccessDeniedException: User x is not authorized to perform: ecr:GetAuthorizationToken. Verify',
    ],
  ] as const)("%s: keeps a modeled service exception's message (#4857)", async (_name, arrange, needle) => {
    arrange();
    const err = await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LocalInvokeBuildError);
    expect((err as Error).message).toContain(needle);
  });

  describe('withholds credential-chain text from the error and its Caused by line (#4857)', () => {
    const SECRET_CMD = '/usr/local/bin/get-creds --token hunter2-not-a-real-token';
    const credentialFailure = (): Error =>
      Object.assign(new Error(`credential_process ${SECRET_CMD} exited with code 1`), {
        name: 'CredentialsProviderError',
        $metadata: { attempts: 1, totalRetryDelay: 0 },
      });
    const authorized = {
      authorizationData: [{ authorizationToken: Buffer.from('AWS:pw').toString('base64') }],
    };

    it.each([
      [
        'STS GetCallerIdentity',
        () => {
          stsSendMock.mockRejectedValueOnce(credentialFailure());
        },
        {},
        'STS GetCallerIdentity failed while preparing the ECR pull: CredentialsProviderError; ',
      ],
      [
        'STS AssumeRole (--ecr-role-arn)',
        () => {
          stsSendMock
            .mockResolvedValueOnce({ Account: '111111111111' })
            .mockRejectedValueOnce(credentialFailure());
        },
        { ecrRoleArn: 'arn:aws:iam::999999999999:role/Puller' },
        'for ECR pull: CredentialsProviderError; ',
      ],
      [
        'ECR GetAuthorizationToken',
        () => {
          stsSendMock.mockResolvedValueOnce({ Account: '999999999999' });
          ecrSendMock.mockRejectedValueOnce(credentialFailure());
        },
        {},
        'ECR GetAuthorizationToken failed (account=999999999999, region=us-east-1): CredentialsProviderError; ',
      ],
    ] as const)('%s', async (_name, arrange, extra, needle) => {
      ecrSendMock.mockResolvedValue(authorized);
      arrange();
      const err = await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
        skipPull: false,
        ...extra,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LocalInvokeBuildError);
      const printed = formatError(err);
      expect(printed).toContain(needle);
      expect(printed).toContain('-character message withheld, logged at debug level under --verbose');
      expect(printed, 'the withheld text came back through the error output').not.toContain(
        'hunter2'
      );
      // Still threaded for the classifiers (go-to-k/cdkd#2075).
      expect(((err as Error).cause as Error | undefined)?.name).toBe('CredentialsProviderError');
    });
  });

  it.each([
    ['a malformed value', 'arn:aws:iam::999999999999:role/x\nforged'],
    // `!== undefined`, not truthiness (issue #2348): an EMPTY flag value must
    // refuse rather than silently pull as the caller.
    ['an EMPTY value', ''],
  ])('--ecr-role-arn with %s is refused before AssumeRole (issue #2348)', async (_label, arn) => {
    stsSendMock.mockResolvedValueOnce({ Account: '111111111111' });
    await expect(
      pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
        skipPull: false,
        ecrRoleArn: arn,
      })
    ).rejects.toThrow(/AssumeRole refused.*Nothing was sent to STS/);
    // Only the GetCallerIdentity primer was consumed: no AssumeRole was sent.
    expect(stsSendMock).toHaveBeenCalledTimes(1);
  });

  it('--ecr-role-arn AssumeRole returns no Credentials: clear error', async () => {
    stsSendMock
      .mockResolvedValueOnce({ Account: '111111111111' })
      .mockResolvedValueOnce({ Credentials: undefined });
    await expect(
      pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
        skipPull: false,
        ecrRoleArn: 'arn:aws:iam::999999999999:role/Missing',
      })
    ).rejects.toThrow(/AssumeRole.*returned no usable credentials/);
  });

  it('GetCallerIdentity returns no Account: clear error', async () => {
    stsSendMock.mockResolvedValue({ Account: undefined });
    await expect(
      pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t', { skipPull: false })
    ).rejects.toThrow(/^STS GetCallerIdentity returned no Account/);
  });

  it('skipPull: verifies image is in local cache via docker image inspect — no STS calls', async () => {
    process.env['AWS_REGION'] = 'us-east-1';
    const result = await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: true,
    });
    expect(result).toBe('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t');
    const inspectCall = runDockerMock.mock.calls.find(
      ([args]) =>
        Array.isArray(args) && args[0] === 'image' && args[1] === 'inspect'
    );
    expect(inspectCall).toBeDefined();
    // No `docker pull` — skipped.
    expect(spawnForegroundMock).not.toHaveBeenCalled();
    // skipPull short-circuits BEFORE the GetCallerIdentity round-trip, so
    // an ECS run-task that pre-pulled all N images issues zero STS calls.
    expect(stsSendMock).not.toHaveBeenCalled();
  });

  it('skipPull + cross-account + --ecr-role-arn: zero STS calls (skipPull short-circuits before STS)', async () => {
    // skipPull only needs to verify the image is in the local cache —
    // no ECR auth required, so the entire STS block is skipped (both
    // GetCallerIdentity AND AssumeRole). This matters for ECS run-task
    // with `--no-pull` on a cross-account image — the user has already
    // pre-pulled and shouldn't pay any STS round-trips.
    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: true,
      ecrRoleArn: 'arn:aws:iam::999999999999:role/EcrPull',
    });
    expect(stsSendMock).not.toHaveBeenCalled();
    expect(ecrConstructorMock).not.toHaveBeenCalled();
  });

  it('explicit region option seeds the STS client (not the ECR client)', async () => {
    // The `region` option in EcrPullOptions is the CALLER's region (used
    // to seed STS), not the target ECR region (always from the URI).
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://111111111111.dkr.ecr.eu-west-1.amazonaws.com',
        },
      ],
    });
    await pullEcrImage('111111111111.dkr.ecr.eu-west-1.amazonaws.com/r:t', {
      skipPull: false,
      region: 'us-east-1',
    });
    // STS got the caller's region.
    expect(stsConstructorMock).toHaveBeenCalled();
    const stsConfig = stsConstructorMock.mock.calls[0]![0] as { region?: string };
    expect(stsConfig.region).toBe('us-east-1');
    // ECR got the URI's region.
    const ecrConfig = ecrConstructorMock.mock.calls[0]![0] as { region?: string };
    expect(ecrConfig.region).toBe('eu-west-1');
  });

  // ---------- STS credential caching (closes #485 reviewer's MAJOR finding) ----------

  it('caches GetCallerIdentity: two pulls in same region → only ONE GetCallerIdentity', async () => {
    // The ECS run-task pattern: N containers under the same default
    // credentials issuing N pulls. Pre-fix this generated N GetCallerIdentity
    // round-trips for an identity invariant for the process. Post-fix
    // it's 1.
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://111111111111.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';

    await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r1:t', { skipPull: false });
    await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r2:t', { skipPull: false });
    await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r3:t', { skipPull: false });

    const callerIdentityCalls = stsSendMock.mock.calls.filter(
      (c) => c[0]._kind === 'GetCallerIdentity'
    );
    expect(callerIdentityCalls).toHaveLength(1);
  });

  it('caches AssumeRole: three pulls under one --ecr-role-arn → only ONE AssumeRole', async () => {
    // The reviewer's literal canonical case: an ECS run-task with 3 ECR
    // images and --ecr-role-arn used to issue 3× AssumeRole. Now: 1×.
    stsSendMock
      .mockResolvedValueOnce({ Account: '111111111111' })
      .mockResolvedValueOnce({
        Credentials: {
          AccessKeyId: 'ASIAEXAMPLE',
          SecretAccessKey: 'examplesecret',
          SessionToken: 'examplesessiontoken',
          // Fresh — well into the future, well past the 5-minute margin.
          Expiration: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://999999999999.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';
    const roleArn = 'arn:aws:iam::999999999999:role/CrossAccountEcrPull';

    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r1:t', {
      skipPull: false,
      ecrRoleArn: roleArn,
    });
    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r2:t', {
      skipPull: false,
      ecrRoleArn: roleArn,
    });
    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r3:t', {
      skipPull: false,
      ecrRoleArn: roleArn,
    });

    const assumeRoleCalls = stsSendMock.mock.calls.filter((c) => c[0]._kind === 'AssumeRole');
    expect(assumeRoleCalls).toHaveLength(1);
    const callerIdentityCalls = stsSendMock.mock.calls.filter(
      (c) => c[0]._kind === 'GetCallerIdentity'
    );
    expect(callerIdentityCalls).toHaveLength(1);
  });

  it('re-issues AssumeRole when cached credential is past the 5-minute safety margin', async () => {
    // Stale-cache eviction: an Expiration within the 5-minute safety
    // margin counts as stale → re-issue.
    stsSendMock
      .mockResolvedValueOnce({ Account: '111111111111' })
      // First AssumeRole returns creds expiring soon (within 5-minute margin).
      .mockResolvedValueOnce({
        Credentials: {
          AccessKeyId: 'ASIAFIRSTKEY',
          SecretAccessKey: 'firstsecret',
          SessionToken: 'firsttoken',
          Expiration: new Date(Date.now() + 2 * 60 * 1000), // 2 min → stale by 5-min margin
        },
      })
      // Second AssumeRole returns fresh creds.
      .mockResolvedValueOnce({
        Credentials: {
          AccessKeyId: 'ASIASECONDKEY',
          SecretAccessKey: 'secondsecret',
          SessionToken: 'secondtoken',
          Expiration: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://999999999999.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';
    const roleArn = 'arn:aws:iam::999999999999:role/EcrPull';

    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r1:t', {
      skipPull: false,
      ecrRoleArn: roleArn,
    });
    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r2:t', {
      skipPull: false,
      ecrRoleArn: roleArn,
    });

    const assumeRoleCalls = stsSendMock.mock.calls.filter((c) => c[0]._kind === 'AssumeRole');
    expect(assumeRoleCalls).toHaveLength(2);

    // Second ECR client should use the FRESH credentials, not the stale ones.
    const secondEcrConfig = ecrConstructorMock.mock.calls[1]![0] as {
      credentials?: { accessKeyId?: string };
    };
    expect(secondEcrConfig.credentials?.accessKeyId).toBe('ASIASECONDKEY');
  });

  it('cache is keyed on (roleArn, region): different ARNs → separate AssumeRole calls', async () => {
    // Two different roleArns in the same region must NOT share a cache
    // entry. Same shape applies to two different regions under the same
    // role (validated via the region key part of the cache key).
    stsSendMock
      .mockResolvedValueOnce({ Account: '111111111111' })
      .mockResolvedValueOnce({
        Credentials: {
          AccessKeyId: 'ASIAFIRST',
          SecretAccessKey: 'firstsecret',
          SessionToken: 'firsttoken',
          Expiration: new Date(Date.now() + 60 * 60 * 1000),
        },
      })
      .mockResolvedValueOnce({
        Credentials: {
          AccessKeyId: 'ASIASECOND',
          SecretAccessKey: 'secondsecret',
          SessionToken: 'secondtoken',
          Expiration: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://999999999999.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';

    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
      ecrRoleArn: 'arn:aws:iam::999999999999:role/RoleA',
    });
    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
      ecrRoleArn: 'arn:aws:iam::999999999999:role/RoleB',
    });

    const assumeRoleCalls = stsSendMock.mock.calls.filter((c) => c[0]._kind === 'AssumeRole');
    expect(assumeRoleCalls).toHaveLength(2);

    // Each call's RoleArn matches the input.
    expect(assumeRoleCalls[0]![0].input.RoleArn).toBe('arn:aws:iam::999999999999:role/RoleA');
    expect(assumeRoleCalls[1]![0].input.RoleArn).toBe('arn:aws:iam::999999999999:role/RoleB');
  });

  it('AssumeRole credentials without Expiration: treated as stale → re-issue every call', async () => {
    // Defensive: the AWS SDK declares Expiration as optional. If STS
    // ever returns creds without one (shouldn't happen in practice but
    // possible with mocked / proxy setups), we re-issue rather than
    // cache forever.
    stsSendMock
      .mockResolvedValueOnce({ Account: '111111111111' })
      .mockResolvedValueOnce({
        Credentials: {
          AccessKeyId: 'ASIANOEXP',
          SecretAccessKey: 'nosecret',
          SessionToken: 'notoken',
          // No Expiration!
        },
      })
      .mockResolvedValueOnce({
        Credentials: {
          AccessKeyId: 'ASIANOEXP2',
          SecretAccessKey: 'nosecret2',
          SessionToken: 'notoken2',
        },
      });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://999999999999.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';
    const roleArn = 'arn:aws:iam::999999999999:role/EcrPull';

    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
      ecrRoleArn: roleArn,
    });
    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
      ecrRoleArn: roleArn,
    });

    const assumeRoleCalls = stsSendMock.mock.calls.filter((c) => c[0]._kind === 'AssumeRole');
    expect(assumeRoleCalls).toHaveLength(2);
  });

  // ---------- docker login endpoint partition suffix (issue #1758) ----------
  // `ecrLogin` is private and only reachable through `pullEcrImage` — the
  // entry point every production caller uses (`ecs-task-runner`,
  // `local invoke`, `local start-api`, `local invoke-agentcore`). The login
  // endpoint is the pull host (issue #3670), whose suffix the parse paired
  // with the region; these cases omit `proxyEndpoint`, which is never used.

  const loginEndpointOf = (): string => {
    const loginCall = runDockerMock.mock.calls.find(
      ([args]) => Array.isArray(args) && args[0] === 'login'
    );
    expect(loginCall).toBeDefined();
    return (loginCall![0] as string[])[4]!;
  };

  it('login endpoint carries the image region\'s URL suffix (aws-cn)', async () => {
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [{ authorizationToken: Buffer.from('AWS:dummypw').toString('base64') }],
    });
    process.env['AWS_REGION'] = 'cn-north-1';
    await pullEcrImage('111111111111.dkr.ecr.cn-north-1.amazonaws.com.cn/r:t', {
      skipPull: false,
    });
    expect(loginEndpointOf()).toBe('https://111111111111.dkr.ecr.cn-north-1.amazonaws.com.cn');
  });

  it('login endpoint stays byte-identical in the commercial partition', async () => {
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [{ authorizationToken: Buffer.from('AWS:dummypw').toString('base64') }],
    });
    process.env['AWS_REGION'] = 'us-east-1';
    await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t', { skipPull: false });
    expect(loginEndpointOf()).toBe('https://111111111111.dkr.ecr.us-east-1.amazonaws.com');
  });

  it('login endpoint carries the URL suffix in us-iso too', async () => {
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [{ authorizationToken: Buffer.from('AWS:dummypw').toString('base64') }],
    });
    process.env['AWS_REGION'] = 'us-iso-east-1';
    await pullEcrImage('111111111111.dkr.ecr.us-iso-east-1.c2s.ic.gov/r:t', { skipPull: false });
    expect(loginEndpointOf()).toBe('https://111111111111.dkr.ecr.us-iso-east-1.c2s.ic.gov');
  });

  it('an AWS-reported VPC-endpoint proxyEndpoint is IGNORED: login targets the pull host (#3670)', async () => {
    // Replaces the #1758-era pin that the reported `proxyEndpoint` wins. The
    // login must name the host `docker pull` targets, or docker sends the pull
    // no credentials; `proxyEndpoint` names the caller's default registry, not
    // the pull host. It is set to a host the pull does NOT target, so a
    // regression back to preferring it is observable.
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://vpce-0abc-xyz.dkr.ecr.cn-north-1.vpce.amazonaws.com.cn',
        },
      ],
    });
    process.env['AWS_REGION'] = 'cn-north-1';
    await pullEcrImage('111111111111.dkr.ecr.cn-north-1.amazonaws.com.cn/r:t', {
      skipPull: false,
    });
    expect(loginEndpointOf()).toBe('https://111111111111.dkr.ecr.cn-north-1.amazonaws.com.cn');
  });

  it('the STS caches are keyed on the CANONICAL region, so a case flip does not re-issue', async () => {
    // Both module-level caches key on `callerRegion`. Before the fold,
    // `--region US-EAST-1` and `--region us-east-1` were SEPARATE entries, so
    // the same identity paid a duplicate GetCallerIdentity + AssumeRole —
    // exactly the cost the caches exist to avoid. Two pulls, two spellings.
    stsSendMock.mockResolvedValueOnce({ Account: '999999999999' }).mockResolvedValueOnce({
      Credentials: {
        AccessKeyId: 'ASIAONLYONE',
        SecretAccessKey: 'onlysecret',
        SessionToken: 'onlytoken',
        Expiration: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://999999999999.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });

    const opts = { skipPull: false, ecrRoleArn: 'arn:aws:iam::999999999999:role/EcrPull' };
    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r1:t', {
      ...opts,
      region: 'US-EAST-1',
    });
    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r2:t', {
      ...opts,
      region: 'us-east-1',
    });

    const kinds = stsSendMock.mock.calls.map((c) => c[0]._kind);
    expect(kinds.filter((k) => k === 'GetCallerIdentity')).toHaveLength(1);
    expect(kinds.filter((k) => k === 'AssumeRole')).toHaveLength(1);
  });

  it('the STS client is built for the CANONICAL region, not the raw --region', async () => {
    // AWS SDK endpoint resolution is case-sensitive, so a raw `US-EAST-1`
    // client resolves a hostname that does not exist.
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [{ authorizationToken: Buffer.from('AWS:dummypw').toString('base64') }],
    });

    await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
      region: 'US-EAST-1',
    });

    expect(stsConstructorMock).toHaveBeenCalledWith({ ...PLAIN_HANDLER, region: 'us-east-1' });
  });

  // ---------- login host == pull host (issue #1801) ----------
  // Docker's credential store is keyed on the hostname VERBATIM. Measured
  // against a real daemon with auth for
  // `<acct>.dkr.ecr.us-east-1.amazonaws.com`: pulling
  // `<acct>.dkr.ecr.US-EAST-1.amazonaws.com/...` sent NO credentials
  // (`no basic auth credentials`) while the lower-cased spelling DID (and
  // failed with a token error instead). So the two hosts must agree.

  const pullRefOf = (): string => {
    expect(spawnForegroundMock).toHaveBeenCalledTimes(1);
    const [, pullArgs] = spawnForegroundMock.mock.calls[0] as [string, string[]];
    expect(pullArgs[0]).toBe('pull');
    return pullArgs[1]!;
  };

  const hostOf = (ref: string): string => {
    const withoutScheme = ref.startsWith('https://') ? ref.slice('https://'.length) : ref;
    const slash = withoutScheme.indexOf('/');
    return slash < 0 ? withoutScheme : withoutScheme.slice(0, slash);
  };

  it('mixed-case host: the login endpoint and the pull reference name the SAME host', async () => {
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      // No proxyEndpoint; the login endpoint is the pull host either way.
      authorizationData: [{ authorizationToken: Buffer.from('AWS:dummypw').toString('base64') }],
    });
    process.env['AWS_REGION'] = 'us-east-1';

    const result = await pullEcrImage('111111111111.dkr.ecr.US-EAST-1.AMAZONAWS.COM/r:t', {
      skipPull: false,
    });

    const pullRef = pullRefOf();
    expect(hostOf(loginEndpointOf())).toBe(hostOf(pullRef));
    expect(pullRef).toBe('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t');
    // The returned URI is what the caller hands `docker run`, so it must be
    // the same third spelling too.
    expect(result).toBe(pullRef);
    // The ECR client is built for the canonical region, not `US-EAST-1`.
    const ecrConfig = ecrConstructorMock.mock.calls[0]![0] as { region?: string };
    expect(ecrConfig.region).toBe('us-east-1');
  });

  it('mixed-case host WITH an AWS-reported proxyEndpoint: login and pull still agree', async () => {
    // Real ECR ALWAYS returns `proxyEndpoint`, so this is the production-
    // dominant shape. It is not used for the login (issue #3670); the fold on
    // the pull side is what makes the login and pull hosts agree.
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://111111111111.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';

    const result = await pullEcrImage('111111111111.dkr.ecr.US-EAST-1.AMAZONAWS.COM/r:t', {
      skipPull: false,
    });

    const pullRef = pullRefOf();
    expect(hostOf(loginEndpointOf())).toBe(hostOf(pullRef));
    expect(pullRef).toBe('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t');
    expect(result).toBe(pullRef);
  });

  it('a VPC-endpoint proxyEndpoint is ignored for a mixed-case input too (#3670)', async () => {
    // Replaces the #1801-era "VPC endpoint still wins" pin. Login and pull now
    // agree on the FOLDED pull host even when AWS reports a different endpoint.
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://vpce-0abc-xyz.dkr.ecr.us-east-1.vpce.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';

    await pullEcrImage('111111111111.dkr.ecr.US-EAST-1.amazonaws.com/r:t', { skipPull: false });

    expect(loginEndpointOf()).toBe('https://111111111111.dkr.ecr.us-east-1.amazonaws.com');
    expect(pullRefOf()).toBe('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t');
  });

  it('all-lower-case host: login / pull / return are byte-identical to before', async () => {
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [{ authorizationToken: Buffer.from('AWS:dummypw').toString('base64') }],
    });
    process.env['AWS_REGION'] = 'us-east-1';

    const result = await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t', {
      skipPull: false,
    });

    const pullRef = pullRefOf();
    expect(hostOf(loginEndpointOf())).toBe(hostOf(pullRef));
    expect(pullRef).toBe('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t');
    expect(result).toBe(pullRef);
  });

  it('mixed-case host: the repository path and tag survive the fold untouched', async () => {
    // Only the DOMAIN is case-insensitive. Folding the path would change WHICH
    // image is pulled, so an upper-cased repo/tag must come back verbatim.
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [{ authorizationToken: Buffer.from('AWS:dummypw').toString('base64') }],
    });
    process.env['AWS_REGION'] = 'us-east-1';

    await pullEcrImage('111111111111.dkr.ecr.US-EAST-1.amazonaws.com/Team/App:V1-Beta', {
      skipPull: false,
    });

    expect(pullRefOf()).toBe('111111111111.dkr.ecr.us-east-1.amazonaws.com/Team/App:V1-Beta');
  });

  it('--no-pull: the cache probe uses the canonical host and returns it', async () => {
    // `docker image inspect` is keyed on the reference too, so the skip-pull
    // path must agree with what a prior `docker pull` would have tagged.
    runDockerMock.mockResolvedValue(undefined);

    const result = await pullEcrImage('111111111111.dkr.ecr.US-EAST-1.amazonaws.com/r:t', {
      skipPull: true,
    });

    const inspectCall = runDockerMock.mock.calls.find(
      ([args]) => Array.isArray(args) && args[0] === 'image'
    );
    expect(inspectCall).toBeDefined();
    expect((inspectCall![0] as string[])[2]).toBe('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t');
    expect(result).toBe('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t');
  });

  it('--no-pull: a malformed reference is refused as such, not reported as a cache miss', async () => {
    runDockerMock.mockResolvedValue(undefined);
    const err = await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:bad tag', {
      skipPull: true,
    }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(err).toBeInstanceOf(DockerImageReferenceError);
    expect(err?.message).toContain('not a valid image reference');
    expect(err?.message).not.toContain('not in the local docker cache');
    expect(runDockerMock).not.toHaveBeenCalled();
  });

  // Issue #1817: the two user-facing failure messages name the image, and
  // the name they print must be the canonical spelling docker was handed —
  // not the raw mixed-case input.
  it('--no-pull cache miss: the error names the canonical (lower-case host) URI', async () => {
    runDockerMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'image' && args[1] === 'inspect') {
        throw new Error('Error: No such image');
      }
      return { stdout: '', stderr: '' };
    });

    const err = await pullEcrImage('111111111111.dkr.ecr.US-EAST-1.amazonaws.com/Team/App:V1', {
      skipPull: true,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(LocalInvokeBuildError);
    expect((err as Error).message).toBe(
      "Image '111111111111.dkr.ecr.us-east-1.amazonaws.com/Team/App:V1' is not in the local " +
        'docker cache and --no-pull was set. Either remove --no-pull (cdkd will pull from ECR) ' +
        'or pre-pull the image manually with `docker pull`.'
    );
  });

  it('docker pull failure: the error names the canonical (lower-case host) URI', async () => {
    vi.stubEnv('CDK_DOCKER', '');
    try {
      stsSendMock.mockResolvedValue({ Account: '111111111111' });
      ecrSendMock.mockResolvedValue({
        authorizationData: [{ authorizationToken: Buffer.from('AWS:dummypw').toString('base64') }],
      });
      process.env['AWS_REGION'] = 'us-east-1';
      // The pull is the only foreground spawn; exit 1 fails it.
      spawnForegroundMock.mockReturnValueOnce(1);

      const err = await pullEcrImage('111111111111.dkr.ecr.US-EAST-1.amazonaws.com/Team/App:V1', {
        skipPull: false,
      }).catch((e: unknown) => e);

      expect(spawnForegroundMock).toHaveBeenCalledTimes(1);
      expect(err).toBeInstanceOf(LocalInvokeBuildError);
      expect((err as Error).message).toBe(
        'docker pull 111111111111.dkr.ecr.us-east-1.amazonaws.com/Team/App:V1 failed: ' +
          'docker exited with code 1'
      );
      // go-to-k/cdkd#2075: a cause is threaded. The foreground spawn captures
      // no streams, so raw and redacted read alike here; the login case below
      // is the one that pins the redacted composer.
      expect(((err as Error).cause as Error | undefined)?.message).toBe('docker exited with code 1');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('docker login failure threads a redacted cause carrying the exit status (go-to-k/cdkd#2075)', async () => {
    vi.stubEnv('CDK_DOCKER', '');
    try {
      stsSendMock.mockResolvedValue({ Account: '111111111111' });
      ecrSendMock.mockResolvedValue({
        authorizationData: [{ authorizationToken: Buffer.from('AWS:dummypw').toString('base64') }],
      });
      process.env['AWS_REGION'] = 'us-east-1';
      const raw = Object.assign(new Error('login failed'), {
        stderr: 'Error response from daemon: unauthorized',
        stdout: '',
        exitCode: 1,
      });
      runDockerMock.mockRejectedValueOnce(raw);

      const err = await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t', {
        skipPull: false,
      }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(LocalInvokeBuildError);
      expect((err as Error).message).toMatch(/^ECR login failed: /);
      const cause = (err as Error).cause as (Error & { exitCode?: number }) | undefined;
      expect(cause?.exitCode).toBe(1);
      // The REDACTED composer's cause, never the raw spawn error: the raw one
      // carries the unredacted streams (go-to-k/cdkd#2440).
      expect(cause).not.toBe(raw);
      expect(cause).not.toHaveProperty('stderr');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('quotes the --ecr-role-arn hole in the cross-account note (go-to-k/cdkd#4295)', async () => {
    const infoLines: string[] = [];
    const { getLogger } = await import('../../../src/utils/logger.js');
    const spy = vi.spyOn(getLogger(), 'child').mockImplementation(
      () =>
        ({
          info: (msg: string) => infoLines.push(msg),
          debug: () => {},
          warn: () => {},
          error: () => {},
        }) as never
    );
    try {
      stsSendMock.mockResolvedValue({ Account: '111111111111' });
      ecrSendMock.mockResolvedValue({
        authorizationData: [{ authorizationToken: Buffer.from('AWS:dummypw').toString('base64') }],
      });
      await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', {
        skipPull: false,
        region: 'us-east-1',
      });
      const note = infoLines.find((l) => l.includes('Cross-account ECR pull'));
      expect(note).toContain("pass --ecr-role-arn '<arn>' if AWS rejects");
    } finally {
      spy.mockRestore();
    }
  });

  it('does not log a spurious cross-region pull when only the CASE differs', async () => {
    // `:219` compared the raw caller region against the canonical image
    // region, so `--region US-EAST-1` against a lower-case host reported a
    // cross-region pull that was not happening. Log-only, but it reads as a
    // real misconfiguration.
    const infoLines: string[] = [];
    const { getLogger } = await import('../../../src/utils/logger.js');
    const spy = vi
      .spyOn(getLogger(), 'child')
      .mockImplementation(
        () =>
          ({
            info: (msg: string) => infoLines.push(msg),
            debug: () => {},
            warn: () => {},
            error: () => {},
          }) as never
      );
    try {
      stsSendMock.mockResolvedValue({ Account: '111111111111' });
      ecrSendMock.mockResolvedValue({
        authorizationData: [{ authorizationToken: Buffer.from('AWS:dummypw').toString('base64') }],
      });
      await pullEcrImage('111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t', {
        skipPull: false,
        region: 'US-EAST-1',
      });
      expect(infoLines.some((l) => l.includes('Cross-region ECR pull'))).toBe(false);

      // Counter-case: a GENUINELY different region must still report.
      infoLines.length = 0;
      spawnForegroundMock.mockReset();
      await pullEcrImage('111111111111.dkr.ecr.eu-west-1.amazonaws.com/r:t', {
        skipPull: false,
        region: 'US-EAST-1',
      });
      expect(infoLines.some((l) => l.includes('Cross-region ECR pull'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  // ---------- non-plain host forms log in to their OWN host (issue #1855) ----------
  // `GetAuthorizationToken` reports the PLAIN host as `proxyEndpoint`. A login
  // there followed by a pull from a FIPS / dual-stack host sent no credentials,
  // since docker keys its credential store on the hostname verbatim. The cases
  // are driven off the form table, so a form added there is covered here too.

  const PLAIN_PROXY_ENDPOINT = 'https://111111111111.dkr.ecr.us-east-1.amazonaws.com';
  const hostForForm = (form: { labels: string; fixedUrlSuffix?: string }): string =>
    `111111111111.${form.labels}.us-east-1.${form.fixedUrlSuffix ?? 'amazonaws.com'}`;
  const NON_PLAIN_FORMS = ECR_REGISTRY_HOST_FORMS.filter((form) => form.labels !== 'dkr.ecr');

  it('the form table still carries the three non-plain forms these cases drive', () => {
    // A literal floor, so the table-driven cases below cannot go vacuous.
    expect(NON_PLAIN_FORMS.map((form) => form.labels).sort()).toEqual([
      'dkr-ecr',
      'dkr-ecr-fips',
      'dkr.ecr-fips',
    ]);
  });

  it.each(NON_PLAIN_FORMS.map((form) => [form.labels, hostForForm(form)] as const))(
    '%s: login targets the pull host, not the plain proxyEndpoint',
    async (_labels, host) => {
      stsSendMock.mockResolvedValue({ Account: '111111111111' });
      ecrSendMock.mockResolvedValue({
        authorizationData: [
          {
            authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
            // What real ECR reports for every form: the PLAIN host.
            proxyEndpoint: PLAIN_PROXY_ENDPOINT,
          },
        ],
      });
      process.env['AWS_REGION'] = 'us-east-1';

      const result = await pullEcrImage(`${host}/r:t`, { skipPull: false });

      const pullRef = pullRefOf();
      expect(pullRef).toBe(`${host}/r:t`);
      expect(loginEndpointOf()).toBe(`https://${host}`);
      expect(hostOf(loginEndpointOf())).toBe(hostOf(pullRef));
      expect(result).toBe(pullRef);
    }
  );

  it('a cross-account PLAIN pull on the caller\'s credentials logs in to the pull host (#3670)', async () => {
    // The #3670 defect. `GetAuthorizationToken({})` sends no `registryIds`, so
    // its `proxyEndpoint` names the CALLER's registry (222222222222 here). The
    // image is in 999999999999, granted by a repository policy, with no
    // `--ecr-role-arn`. Logging in to the caller's host left the pull with no
    // credentials, while the FIPS / dual-stack forms of the same pull worked.
    stsSendMock.mockResolvedValue({ Account: '222222222222' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://222222222222.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';

    await pullEcrImage('999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t', { skipPull: false });

    // No AssumeRole: this is the caller's-own-credentials arm.
    expect(stsSendMock.mock.calls.map((c) => c[0]._kind)).not.toContain('AssumeRole');
    expect(loginEndpointOf()).toBe('https://999999999999.dkr.ecr.us-east-1.amazonaws.com');
    expect(hostOf(loginEndpointOf())).toBe(hostOf(pullRefOf()));
  });

  it('a non-plain form ignores even a VPC-endpoint proxyEndpoint', async () => {
    // `proxyEndpoint` names the plain registry, VPC endpoint or not, so a
    // dual-stack pull must still log in to the dual-stack host.
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://vpce-0abc-xyz.dkr.ecr.us-east-1.vpce.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';

    await pullEcrImage('111111111111.dkr-ecr.us-east-1.on.aws/r:t', { skipPull: false });

    expect(loginEndpointOf()).toBe('https://111111111111.dkr-ecr.us-east-1.on.aws');
  });

  it('a mixed-case FIPS host: login and pull both use the folded host', async () => {
    // The #1801 fold and the #1855 host threading compose: the login host is
    // taken off the CANONICAL reference, never the raw input.
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: PLAIN_PROXY_ENDPOINT,
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-gov-west-1';

    await pullEcrImage('111111111111.DKR.ECR-FIPS.US-GOV-WEST-1.amazonaws.com/Team/App:V1', {
      skipPull: false,
    });

    expect(pullRefOf()).toBe('111111111111.dkr.ecr-fips.us-gov-west-1.amazonaws.com/Team/App:V1');
    expect(loginEndpointOf()).toBe('https://111111111111.dkr.ecr-fips.us-gov-west-1.amazonaws.com');
  });
});

/**
 * The caller's explicit `AwsClients` credentials reach every client the puller
 * builds, and both module-level caches are keyed by that identity (issue
 * [#3588](https://github.com/go-to-k/cdkd/issues/3588)). A library caller that
 * pulls under identity A and then under identity B in one process must not be
 * told A's account or handed the role credentials A's session obtained.
 */
describe('pullEcrImage — credential identity (#3588)', () => {
  const A = { accessKeyId: 'AKIDECRPULLA3588', secretAccessKey: 'secret-a' };
  const B = { accessKeyId: 'AKIDECRPULLB3588', secretAccessKey: 'secret-b' };
  const ROLE = 'arn:aws:iam::999999999999:role/EcrPull';
  const IMAGE = '999999999999.dkr.ecr.us-east-1.amazonaws.com/r:t';
  /** The access key id of the STS client that sent each call, in order. */
  let stsSenders: Array<{ kind: string; keyId: string | undefined }>;

  beforeEach(() => {
    stsSendMock.mockReset();
    stsConstructorMock.mockReset();
    ecrSendMock.mockReset();
    ecrConstructorMock.mockReset();
    runDockerMock.mockReset();
    runDockerMock.mockResolvedValue({ stdout: '', stderr: '' });
    spawnForegroundMock.mockReset();
    process.env['AWS_REGION'] = 'us-east-1';
    delete process.env['AWS_DEFAULT_REGION'];
    __resetStsCachesForTesting();
    stsSenders = [];
    stsSendMock.mockImplementation(async (command: { _kind: string }) => {
      const config = stsConstructorMock.mock.calls.at(-1)![0] as {
        credentials?: { accessKeyId?: string };
      };
      const keyId = config.credentials?.accessKeyId;
      stsSenders.push({ kind: command._kind, keyId });
      if (command._kind === 'GetCallerIdentity') {
        return { Account: keyId === A.accessKeyId ? '111111111111' : '222222222222' };
      }
      return {
        Credentials: {
          AccessKeyId: `ASIAROLEFOR${String(keyId)}`,
          SecretAccessKey: 'role-secret',
          SessionToken: 'role-session',
          Expiration: new Date(Date.now() + 60 * 60 * 1000),
        },
      };
    });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://999999999999.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
  });

  afterEach(() => {
    resetAwsClients();
    delete process.env['AWS_REGION'];
  });

  const pullAs = async (credentials: typeof A, ecrRoleArn?: string): Promise<void> => {
    setAwsClients(new AwsClients({ region: 'us-east-1', credentials }));
    await pullEcrImage(IMAGE, { skipPull: false, ...(ecrRoleArn && { ecrRoleArn }) });
  };

  const ecrCredentials = (): unknown[] =>
    ecrConstructorMock.mock.calls.map((c) => (c[0] as { credentials?: unknown }).credentials);

  it('signs GetCallerIdentity and the ECR login as the explicit credentials, per identity', async () => {
    await pullAs(A);
    await pullAs(B);
    await pullAs(A);

    // A's second pull is answered from A's cached account; B asked for its own.
    expect(stsSenders).toEqual([
      { kind: 'GetCallerIdentity', keyId: A.accessKeyId },
      { kind: 'GetCallerIdentity', keyId: B.accessKeyId },
    ]);
    expect(ecrCredentials()).toEqual([A, B, A]);
  });

  it('never hands one source identity the role credentials another obtained', async () => {
    await pullAs(A, ROLE);
    await pullAs(B, ROLE);
    await pullAs(A, ROLE);

    expect(stsSenders).toEqual([
      { kind: 'GetCallerIdentity', keyId: A.accessKeyId },
      { kind: 'AssumeRole', keyId: A.accessKeyId },
      { kind: 'GetCallerIdentity', keyId: B.accessKeyId },
      { kind: 'AssumeRole', keyId: B.accessKeyId },
    ]);
    // The assumed role outranks the caller's explicit credentials on the ECR
    // client, and each identity logs in with the role session IT obtained.
    expect(
      ecrCredentials().map((c) => (c as { accessKeyId?: string } | undefined)?.accessKeyId)
    ).toEqual([
      `ASIAROLEFOR${A.accessKeyId}`,
      `ASIAROLEFOR${B.accessKeyId}`,
      `ASIAROLEFOR${A.accessKeyId}`,
    ]);
  });
});

describe('pullEcrImage in AWS Emulator mixed mode: per workload (go-to-k/cdkd#6150 / #6179)', () => {
  const OVERRIDE = {
    endpoint: 'https://127.0.0.1:9381',
    credentials: { accessKeyId: 'EMULATORKEY000000000', secretAccessKey: 'e' },
  };
  beforeEach(async () => {
    stsSendMock.mockReset();
    stsConstructorMock.mockReset();
    ecrSendMock.mockReset();
    ecrConstructorMock.mockReset();
    runDockerMock.mockReset();
    runDockerMock.mockResolvedValue({ stdout: '', stderr: '' });
    __resetStsCachesForTesting();
    stsSendMock.mockResolvedValue({ Account: '111111111111' });
    ecrSendMock.mockResolvedValue({
      authorizationData: [
        {
          authorizationToken: Buffer.from('AWS:dummypw').toString('base64'),
          proxyEndpoint: 'https://111111111111.dkr.ecr.us-east-1.amazonaws.com',
        },
      ],
    });
    process.env['AWS_REGION'] = 'us-east-1';
    const { setActiveWorkloadAwsWiring, setAwsEmulatorServiceRouting } = await import('cdk-local/internal');
    const { setAwsEndpointOverrideSource } = await import('../../../src/utils/aws-client-defaults.js');
    const { mixedModeEmulatorOverride } = await import('../../../src/local/local-aws-wiring.js');
    setActiveWorkloadAwsWiring({
      mode: 'forward',
      mixed: { realServices: ['ECR'], emulatorClientOverride: OVERRIDE },
      dispose: () => {},
    } as never);
    setAwsEmulatorServiceRouting({
      realServices: ['ECR'],
      override: OVERRIDE,
      envOverrides: { 'MyStack/FnA': { AWS_ENDPOINT_URL_ECR: 'real-aws' } },
    });
    setAwsEndpointOverrideSource(mixedModeEmulatorOverride);
  });
  afterEach(async () => {
    const { setActiveWorkloadAwsWiring, setAwsEmulatorServiceRouting } = await import('cdk-local/internal');
    const { setAwsEndpointOverrideSource } = await import('../../../src/utils/aws-client-defaults.js');
    setActiveWorkloadAwsWiring(undefined);
    setAwsEmulatorServiceRouting(undefined);
    setAwsEndpointOverrideSource(undefined);
  });

  const URI = '111111111111.dkr.ecr.us-east-1.amazonaws.com/r:t';
  const endpointOf = (m: typeof ecrConstructorMock): unknown =>
    (m.mock.calls[0]![0] as { endpoint?: string }).endpoint;
  const keyOf = (m: typeof ecrConstructorMock): unknown =>
    (m.mock.calls[0]![0] as { credentials?: { accessKeyId?: string } }).credentials?.accessKeyId;

  it('a workload whose own section excepts ECR pulls from REAL ECR (no emulator endpoint or keys)', async () => {
    await pullEcrImage(URI, { skipPull: false, workload: { logicalId: 'FnA1234', cdkPath: 'MyStack/FnA' } });
    expect(endpointOf(ecrConstructorMock)).toBeUndefined();
    expect(keyOf(ecrConstructorMock)).not.toBe(OVERRIDE.credentials.accessKeyId);
    expect(endpointOf(stsConstructorMock)).toBeUndefined();
  });

  it('an excepting workload logs in and pulls with the host docker config (#6187)', async () => {
    const saved = process.env['DOCKER_CONFIG'];
    process.env['DOCKER_CONFIG'] = '/host-docker-config';
    try {
      await pullEcrImage(URI, { skipPull: false, workload: { logicalId: 'FnA1234', cdkPath: 'MyStack/FnA' } });
    } finally {
      if (saved === undefined) delete process.env['DOCKER_CONFIG'];
      else process.env['DOCKER_CONFIG'] = saved;
    }
    const login = runDockerMock.mock.calls.find((c) => (c[0] as string[])[0] === 'login')!;
    expect((login[1] as { env: Record<string, string> }).env['DOCKER_CONFIG']).toBe('/host-docker-config');
    const pull = spawnForegroundMock.mock.calls.find((c) => (c[1] as string[])[0] === 'pull')!;
    expect((pull[2] as { env: Record<string, string> }).env['DOCKER_CONFIG']).toBe('/host-docker-config');
  });

  it('--no-pull is checked before the refusal: an unmarked workload verifies the cache (#6187)', async () => {
    await expect(
      pullEcrImage(URI, { skipPull: true, workload: { logicalId: 'FnB5678', cdkPath: 'MyStack/FnB' } })
    ).resolves.toBe(URI);
    expect(runDockerMock.mock.calls.map((c) => (c[0] as string[]).slice(0, 2))).toEqual([['image', 'inspect']]);
  });

  it('an unmarked workload is refused before any AWS call or docker spawn (#6187)', async () => {
    const err = await pullEcrImage(URI, {
      skipPull: false,
      workload: { logicalId: 'FnB5678', cdkPath: 'MyStack/FnB' },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('AWS_ENDPOINT_URL_ECR');
    expect((err as Error).message).toContain('--no-pull');
    expect(stsConstructorMock).not.toHaveBeenCalled();
    expect(ecrConstructorMock).not.toHaveBeenCalled();
    expect(runDockerMock).not.toHaveBeenCalled();
  });
});
