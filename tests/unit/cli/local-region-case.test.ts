import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import { substituteAgainstState } from '../../../src/local/state-resolver.js';
import { getLogger } from '../../../src/utils/logger.js';

const PLAIN_HANDLER = { requestHandler: expect.any(NodeHttpHandler), logger: expect.anything() };

const stsMock = vi.hoisted(() => ({
  send: vi.fn(async () => ({ Account: '123456789012' }) as unknown),
  destroy: vi.fn(),
}));

const stsClientConfigs = vi.hoisted(() => [] as unknown[]);

vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(function STSClient(this: unknown, config: unknown) {
    stsClientConfigs.push(config);
    return stsMock;
  }),
  GetCallerIdentityCommand: vi.fn(function GetCallerIdentityCommand(this: unknown) {}),
  AssumeRoleCommand: vi.fn(function AssumeRoleCommand(this: unknown) {}),
}));

const { resolvePseudoParametersForInvoke, applyLambdaCredentialEnv } = await import(
  '../../../src/cli/commands/local-invoke.js'
);
const { resolvePseudoParametersForStartApi, forwardAwsEnv: startApiForwardAwsEnv } = await import(
  '../../../src/cli/commands/local-start-api.js'
);
const { buildEcsImageResolutionContext, resolveEcsConsumerRegion } = await import(
  '../../../src/cli/commands/local-run-task.js'
);
const { applyAgentCoreCredentialEnv } = await import(
  '../../../src/cli/commands/local-invoke-agentcore.js'
);

function commandFamily(commandsDir: string, file: string): string[] {
  const stem = file.replace(/\.ts$/, '');
  const dir = join(commandsDir, stem);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [file];
  return [
    file,
    ...readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => `${stem}/${name.split('\\').join('/')}`)
      .sort(),
  ];
}

function ecsStack(): StackInfo {
  return {
    stackName: 'RegionCaseStack',
    displayName: 'RegionCaseStack',
    artifactId: 'RegionCaseStack',
    dependencyNames: [],
    template: {
      Resources: {
        TaskDef: {
          Type: 'AWS::ECS::TaskDefinition',
          Properties: {
            ContainerDefinitions: [
              {
                Name: 'app',
                Image: {
                  'Fn::Sub':
                    '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/my-repo:latest',
                },
              },
            ],
          },
        },
      },
    },
  };
}

const warnSpy = vi.spyOn(getLogger(), 'warn');

beforeEach(() => {
  warnSpy.mockReset();
  warnSpy.mockImplementation(() => {});
  stsMock.send.mockClear();
  stsMock.destroy.mockClear();
  // mockClear() keeps implementations installed by earlier tests, so restore the default here.
  stsMock.send.mockImplementation(async () => ({ Account: '123456789012' }));
  stsClientConfigs.length = 0;
  delete process.env['AWS_REGION'];
  delete process.env['AWS_DEFAULT_REGION'];
});

const IMAGE_FN_SUB = {
  'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/my-repo:latest',
};

interface PseudoBag {
  accountId?: string | undefined;
  region?: string | undefined;
  partition?: string | undefined;
  urlSuffix?: string | undefined;
}

function resolveImageUri(pseudoParameters: PseudoBag | undefined): string {
  const result = substituteAgainstState(IMAGE_FN_SUB, {
    resources: {},
    pseudoParameters: pseudoParameters as never,
  });
  if (result.kind !== 'literal') {
    throw new Error(`image Fn::Sub did not resolve: ${result.reason}`);
  }
  return String(result.value);
}

describe('cdkd local invoke: --region case (issue #1795)', () => {
  const resolve = (region: string) =>
    resolvePseudoParametersForInvoke(undefined, { region } as never);

  it('derives the aws-cn suffix for CN-NORTH-1, same as cn-north-1', async () => {
    const upper = await resolve('CN-NORTH-1');
    const lower = await resolve('cn-north-1');

    expect(upper?.urlSuffix).toBe('amazonaws.com.cn');
    expect(upper?.partition).toBe('aws-cn');
    expect(upper?.urlSuffix).toBe(lower?.urlSuffix);
    expect(upper?.partition).toBe(lower?.partition);
  });

  it('canonicalizes the ${AWS::Region} VALUE, so the SDK client and every ARN agree', async () => {
    expect((await resolve('CN-NORTH-1'))?.region).toBe('cn-north-1');
    expect((await resolve('US-EAST-1'))?.region).toBe('us-east-1');
  });

  it('resolves the image Fn::Sub to the SAME host for either --region case', async () => {
    expect(resolveImageUri(await resolve('CN-NORTH-1'))).toBe(
      '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/my-repo:latest'
    );
    expect(resolveImageUri(await resolve('CN-NORTH-1'))).toBe(
      resolveImageUri(await resolve('cn-north-1'))
    );
  });

  it('leaves the commercial partition byte-identical in either case', async () => {
    const upper = await resolve('US-EAST-1');
    const lower = await resolve('us-east-1');

    expect(upper).toEqual(lower);
    expect(resolveImageUri(upper)).toBe(
      '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo:latest'
    );
    expect(resolveImageUri(upper)).toBe(resolveImageUri(lower));
  });
});

describe('cdkd local start-api: --region case (issue #1795)', () => {
  const resolve = (region: string, stateRegion = 'us-east-1') =>
    resolvePseudoParametersForStartApi(stateRegion, { region } as never);

  it('derives the aws-cn suffix for CN-NORTH-1, same as cn-north-1', async () => {
    const upper = await resolve('CN-NORTH-1', 'cn-north-1');
    const lower = await resolve('cn-north-1', 'cn-north-1');

    expect(upper?.urlSuffix).toBe('amazonaws.com.cn');
    expect(upper?.partition).toBe('aws-cn');
    expect(upper?.urlSuffix).toBe(lower?.urlSuffix);
    expect(upper?.partition).toBe(lower?.partition);
  });

  it('canonicalizes the ${AWS::Region} VALUE, so the SDK client and every ARN agree', async () => {
    expect((await resolve('CN-NORTH-1', 'cn-north-1'))?.region).toBe('cn-north-1');
    expect((await resolve('US-EAST-1'))?.region).toBe('us-east-1');
  });

  it('canonicalizes an upper-cased STATE region too, not only --region', async () => {
    const bag = await resolvePseudoParametersForStartApi('CN-NORTH-1', {} as never);
    expect(bag?.region).toBe('cn-north-1');
    expect(bag?.urlSuffix).toBe('amazonaws.com.cn');
  });

  it('resolves the image Fn::Sub to the SAME host for either --region case', async () => {
    expect(resolveImageUri(await resolve('CN-NORTH-1', 'cn-north-1'))).toBe(
      '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/my-repo:latest'
    );
    expect(resolveImageUri(await resolve('CN-NORTH-1', 'cn-north-1'))).toBe(
      resolveImageUri(await resolve('cn-north-1', 'cn-north-1'))
    );
  });

  it('leaves the commercial partition byte-identical in either case', async () => {
    const upper = await resolve('US-EAST-1');
    const lower = await resolve('us-east-1');

    expect(upper).toEqual(lower);
    expect(resolveImageUri(upper)).toBe(
      '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo:latest'
    );
  });
});

describe('cdkd local run-task: --region case (issue #1795)', () => {
  const resolve = async (region: string): Promise<PseudoBag | undefined> =>
    (await buildEcsImageResolutionContext(ecsStack(), undefined, { region } as never)).context
      ?.pseudoParameters;

  it('derives the aws-cn suffix for CN-NORTH-1, same as cn-north-1', async () => {
    const upper = await resolve('CN-NORTH-1');
    const lower = await resolve('cn-north-1');

    expect(upper?.urlSuffix).toBe('amazonaws.com.cn');
    expect(upper?.partition).toBe('aws-cn');
    expect(upper?.urlSuffix).toBe(lower?.urlSuffix);
    expect(upper?.partition).toBe(lower?.partition);
  });

  it('canonicalizes the ${AWS::Region} VALUE, so the SDK client and every ARN agree', async () => {
    expect((await resolve('CN-NORTH-1'))?.region).toBe('cn-north-1');
    expect((await resolve('US-EAST-1'))?.region).toBe('us-east-1');
  });

  it('resolves the container image Fn::Sub to the SAME host for either --region case', async () => {
    expect(resolveImageUri(await resolve('CN-NORTH-1'))).toBe(
      '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/my-repo:latest'
    );
    expect(resolveImageUri(await resolve('CN-NORTH-1'))).toBe(
      resolveImageUri(await resolve('cn-north-1'))
    );
  });

  it('leaves the commercial partition byte-identical in either case', async () => {
    const upper = await resolve('US-EAST-1');
    const lower = await resolve('us-east-1');

    expect(upper).toEqual(lower);
    expect(resolveImageUri(upper)).toBe(
      '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo:latest'
    );
  });
});

describe('cdkd local invoke: --assume-role STS region case (issue #1836)', () => {
  const ROLE = 'arn:aws-cn:iam::123456789012:role/fn-exec';
  const primeAssumeRole = (): void => {
    stsMock.send.mockImplementation(async () => ({
      Credentials: {
        AccessKeyId: 'ASIAEXAMPLE',
        SecretAccessKey: 'secret',
        SessionToken: 'token',
      },
    }));
  };

  it('folds an upper-cased AWS_REGION for the STS client AND the container env', async () => {
    primeAssumeRole();
    process.env['AWS_REGION'] = 'CN-NORTH-1';
    const env: Record<string, string> = {};

    await applyLambdaCredentialEnv(env, { assumeRoleArn: ROLE });

    expect(stsClientConfigs).toEqual([{ ...PLAIN_HANDLER, region: 'cn-north-1' }]);
    expect(stsClientConfigs).not.toContainEqual({ region: 'CN-NORTH-1' });
    expect(env['AWS_REGION']).toBe('cn-north-1');
    expect(env['AWS_ACCESS_KEY_ID']).toBe('ASIAEXAMPLE');
  });

  it('folds an upper-cased AWS_DEFAULT_REGION (the last link of the chain)', async () => {
    primeAssumeRole();
    process.env['AWS_DEFAULT_REGION'] = 'CN-NORTH-1';
    const env: Record<string, string> = {};

    await applyLambdaCredentialEnv(env, { assumeRoleArn: ROLE });

    expect(stsClientConfigs).toEqual([{ ...PLAIN_HANDLER, region: 'cn-north-1' }]);
    expect(env['AWS_REGION']).toBe('cn-north-1');
  });

  it('folds an upper-cased region argument too (defence in depth vs the entry fold)', async () => {
    primeAssumeRole();
    const env: Record<string, string> = {};

    await applyLambdaCredentialEnv(env, { assumeRoleArn: ROLE, region: 'CN-NORTH-1' });

    expect(stsClientConfigs).toEqual([{ ...PLAIN_HANDLER, region: 'cn-north-1' }]);
    expect(env['AWS_REGION']).toBe('cn-north-1');
  });

  it('leaves the commercial partition byte-identical in either case', async () => {
    primeAssumeRole();
    process.env['AWS_REGION'] = 'US-EAST-1';
    const upper: Record<string, string> = {};
    await applyLambdaCredentialEnv(upper, { assumeRoleArn: ROLE });
    const upperConfigs = [...stsClientConfigs];

    stsClientConfigs.length = 0;
    process.env['AWS_REGION'] = 'us-east-1';
    const lower: Record<string, string> = {};
    await applyLambdaCredentialEnv(lower, { assumeRoleArn: ROLE });

    expect(upperConfigs).toEqual([{ ...PLAIN_HANDLER, region: 'us-east-1' }]);
    expect(upperConfigs).toEqual(stsClientConfigs);
    expect(upper).toEqual(lower);
  });

  it('builds no region-bearing STS client when no region signal exists at all', async () => {
    // The first STS client is the profile-region sample, which this mock answers with nothing.
    primeAssumeRole();
    const env: Record<string, string> = {};

    await applyLambdaCredentialEnv(env, { assumeRoleArn: ROLE });

    expect(stsClientConfigs).toEqual([PLAIN_HANDLER, PLAIN_HANDLER]);
    expect(env['AWS_REGION']).toBeUndefined();
  });
});

describe('cdkd local invoke: container AWS_REGION on the DEFAULT path (issue #1836)', () => {
  const DEV_CREDS = {
    AWS_ACCESS_KEY_ID: 'AKIADEVSHELL',
    AWS_SECRET_ACCESS_KEY: 'dev-secret',
    AWS_SESSION_TOKEN: 'dev-token',
  } as const;

  const setDevCreds = (): void => {
    for (const [k, v] of Object.entries(DEV_CREDS)) process.env[k] = v;
  };
  const clearDevCreds = (): void => {
    for (const k of Object.keys(DEV_CREDS)) delete process.env[k];
  };

  afterEach(() => {
    clearDevCreds();
  });

  it('folds an upper-cased AWS_REGION into the container env with NO --assume-role', async () => {
    process.env['AWS_REGION'] = 'US-EAST-1';
    const env: Record<string, string> = {};

    await applyLambdaCredentialEnv(env, {});

    expect(env['AWS_REGION']).toBe('us-east-1');
    expect(env['AWS_REGION']).not.toBe('US-EAST-1');
    expect(stsClientConfigs).toEqual([]);
  });

  it('folds AWS_DEFAULT_REGION too, where the partition itself is at stake', async () => {
    process.env['AWS_DEFAULT_REGION'] = 'CN-NORTH-1';
    const env: Record<string, string> = {};

    await applyLambdaCredentialEnv(env, {});

    expect(env['AWS_DEFAULT_REGION']).toBe('cn-north-1');
  });

  it('folds the region and writes it to BOTH region vars (go-to-k/cdkd#6132: no split)', async () => {
    process.env['AWS_REGION'] = 'CN-NORTH-1';
    process.env['AWS_DEFAULT_REGION'] = 'CN-NORTHWEST-1';
    const env: Record<string, string> = {};

    await applyLambdaCredentialEnv(env, {});

    expect(env['AWS_REGION']).toBe('cn-north-1');
    expect(env['AWS_DEFAULT_REGION']).toBe('cn-north-1');
  });

  it('leaves already-canonical region vars byte-identical', async () => {
    process.env['AWS_REGION'] = 'cn-north-1';
    process.env['AWS_DEFAULT_REGION'] = 'cn-north-1';
    const canonical: Record<string, string> = {};
    await applyLambdaCredentialEnv(canonical, {});

    process.env['AWS_REGION'] = 'CN-NORTH-1';
    process.env['AWS_DEFAULT_REGION'] = 'CN-NORTH-1';
    const upper: Record<string, string> = {};
    await applyLambdaCredentialEnv(upper, {});

    // Assert region keys, not a whole-bag toEqual: forwardAwsEnv also copies whatever credentials
    // the ambient shell has.
    expect(canonical['AWS_REGION']).toBe('cn-north-1');
    expect(canonical['AWS_DEFAULT_REGION']).toBe('cn-north-1');
    for (const key of new Set([...Object.keys(canonical), ...Object.keys(upper)])) {
      expect(upper[key], `env key ${key} diverged between the two spellings`).toBe(canonical[key]);
    }
  });

  it('copies the CREDENTIALS verbatim — only the region entries are folded', async () => {
    setDevCreds();
    process.env['AWS_REGION'] = 'US-EAST-1';
    const env: Record<string, string> = {};

    await applyLambdaCredentialEnv(env, {});

    expect(env['AWS_ACCESS_KEY_ID']).toBe('AKIADEVSHELL');
    expect(env['AWS_SESSION_TOKEN']).toBe('dev-token');
    expect(env['AWS_REGION']).toBe('us-east-1');
  });

  it('warns and falls back to the dev shell creds when AssumeRole FAILS', async () => {
    setDevCreds();
    process.env['AWS_REGION'] = 'US-EAST-1';
    stsMock.send.mockImplementation(async () => {
      throw new Error('AccessDenied: not authorized to sts:AssumeRole');
    });
    const env: Record<string, string> = {};

    await applyLambdaCredentialEnv(env, { assumeRoleArn: 'arn:aws:iam::123456789012:role/fn' });

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('--assume-role: STS AssumeRole(arn:aws:iam::123456789012:role/fn)');
    expect(warned).toContain("Falling back to the developer's shell credentials");
    expect(env['AWS_ACCESS_KEY_ID']).toBe('AKIADEVSHELL');
    expect(env['AWS_REGION']).toBe('us-east-1');
  });

  it('applies forwardAwsEnv -> profile overlay -> creds file, in that order', async () => {
    setDevCreds();
    process.env['AWS_REGION'] = 'US-EAST-1';
    const env: Record<string, string> = {};

    await applyLambdaCredentialEnv(env, {
      profileCredentials: { accessKeyId: 'AKIAPROFILE', secretAccessKey: 'profile-secret' },
      profileCredsFile: { containerPath: '/cdkd-aws/credentials', profileName: 'dev' },
    });

    expect(env['AWS_ACCESS_KEY_ID']).toBe('AKIAPROFILE');
    expect(env['AWS_SECRET_ACCESS_KEY']).toBe('profile-secret');
    expect(env['AWS_SESSION_TOKEN']).toBeUndefined();
    expect(env['AWS_SHARED_CREDENTIALS_FILE']).toBe('/cdkd-aws/credentials');
    expect(env['AWS_PROFILE']).toBe('dev');
    expect(env['AWS_REGION']).toBe('us-east-1');
  });

  it('reaches the profile overlay after an STS failure as well', async () => {
    stsMock.send.mockImplementation(async () => {
      throw new Error('AccessDenied');
    });
    const env: Record<string, string> = {};

    await applyLambdaCredentialEnv(env, {
      assumeRoleArn: 'arn:aws:iam::123456789012:role/fn',
      profileCredentials: { accessKeyId: 'AKIAPROFILE', secretAccessKey: 'profile-secret' },
    });

    expect(env['AWS_ACCESS_KEY_ID']).toBe('AKIAPROFILE');
  });

  it('does NOT overlay the profile when AssumeRole SUCCEEDED', async () => {
    stsMock.send.mockImplementation(async () => ({
      Credentials: {
        AccessKeyId: 'ASIASTS',
        SecretAccessKey: 'sts-secret',
        SessionToken: 'sts-token',
      },
    }));
    const env: Record<string, string> = {};

    await applyLambdaCredentialEnv(env, {
      assumeRoleArn: 'arn:aws:iam::123456789012:role/fn',
      profileCredentials: { accessKeyId: 'AKIAPROFILE', secretAccessKey: 'profile-secret' },
      profileCredsFile: { containerPath: '/cdkd-aws/credentials', profileName: 'dev' },
    });

    expect(env['AWS_ACCESS_KEY_ID']).toBe('ASIASTS');
    expect(env['AWS_SHARED_CREDENTIALS_FILE']).toBeUndefined();
  });
});

describe('cdkd local start-api: container AWS_REGION via forwardAwsEnv (issue #1843)', () => {
  const DEV_CREDS = {
    AWS_ACCESS_KEY_ID: 'AKIADEVSHELL',
    AWS_SECRET_ACCESS_KEY: 'dev-secret',
    AWS_SESSION_TOKEN: 'dev-token',
  } as const;

  afterEach(() => {
    for (const k of Object.keys(DEV_CREDS)) delete process.env[k];
  });

  it('folds an upper-cased AWS_REGION and AWS_DEFAULT_REGION into the container env', () => {
    process.env['AWS_REGION'] = 'CN-NORTH-1';
    process.env['AWS_DEFAULT_REGION'] = 'CN-NORTHWEST-1';
    const env: Record<string, string> = {};

    startApiForwardAwsEnv(env);

    expect(env['AWS_REGION']).toBe('cn-north-1');
    expect(env['AWS_DEFAULT_REGION']).toBe('cn-northwest-1');
  });

  it('leaves already-canonical region vars byte-identical', () => {
    process.env['AWS_REGION'] = 'us-east-1';
    process.env['AWS_DEFAULT_REGION'] = 'eu-west-1';
    const env: Record<string, string> = {};

    startApiForwardAwsEnv(env);

    expect(env['AWS_REGION']).toBe('us-east-1');
    expect(env['AWS_DEFAULT_REGION']).toBe('eu-west-1');
  });

  it('copies the CREDENTIALS verbatim — only the region entries are folded', () => {
    for (const [k, v] of Object.entries(DEV_CREDS)) process.env[k] = v;
    process.env['AWS_REGION'] = 'US-EAST-1';
    const env: Record<string, string> = {};

    startApiForwardAwsEnv(env);

    expect(env['AWS_ACCESS_KEY_ID']).toBe('AKIADEVSHELL');
    expect(env['AWS_SECRET_ACCESS_KEY']).toBe('dev-secret');
    expect(env['AWS_SESSION_TOKEN']).toBe('dev-token');
    expect(env['AWS_REGION']).toBe('us-east-1');
  });

  it('does not invent a region var the shell never set', () => {
    const env: Record<string, string> = {};

    startApiForwardAwsEnv(env);

    expect('AWS_REGION' in env).toBe(false);
    expect('AWS_DEFAULT_REGION' in env).toBe(false);
  });
});

describe('cdkd local *: --region is folded at the handler entry (source-level pin)', () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const FOLD = 'options.region = canonicalizeRegion(options.region)';
  const SHARED_FOLD = 'foldRegionOption(options);';
  const commandsDir = join(repoRoot, 'src', 'cli', 'commands');

  /** Comment lines are blanked, not dropped, so line indices match the real file. */
  const liveLinesOf = (file: string): string[] => {
    let inBlock = false;
    return readFileSync(join(commandsDir, file), 'utf8')
      .split('\n')
      .map((line) => {
        const trimmed = line.trimStart();
        if (inBlock) {
          if (trimmed.includes('*/')) inBlock = false;
          return '';
        }
        if (trimmed.startsWith('/*')) {
          if (!trimmed.includes('*/')) inBlock = true;
          return '';
        }
        if (trimmed.startsWith('//')) return '';
        return line.replace(/\/\/.*$/, '');
      });
  };

  const family = (file: string): string[] => commandFamily(commandsDir, file);
  /** For presence checks only: the family's join order is not run order. */
  const familyLiveLines = (file: string): string[] => family(file).flatMap(liveLinesOf);
  const memberHolding = (file: string, needle: string): string => {
    const holders = family(file).filter((m) => liveLinesOf(m).some((l) => l.includes(needle)));
    expect(holders, `${file}: expected exactly one family member holding '${needle}'`).toHaveLength(1);
    return holders[0]!;
  };
  const siblingReads = (file: string, holder: string, field: string): string[] => {
    const out: string[] = [];
    for (const member of family(file)) {
      if (member === holder) continue;
      const code = liveLinesOf(member).join('\n');
      const helperSpans = afterFoldHelperSpans(file, member, code);
      for (const m of code.matchAll(new RegExp(`\\b${field.replace('.', '\\.')}\\b`, 'g'))) {
        const before = code.slice(Math.max(0, m.index - 40), m.index);
        if (before.includes('canonicalizeRegion(')) continue;
        if (helperSpans.some(([from, to]) => m.index > from && m.index < to)) continue;
        out.push(`${member}:${code.slice(0, m.index).split('\n').length}`);
      }
    }
    return out;
  };
  const AFTER_FOLD_HELPERS: Record<string, { member: string; helper: string }[]> = {
    'local-run-task.ts': [
      { member: 'local-run-task/credentials.ts', helper: 'buildRunEcsTaskOptions' },
      { member: 'local-run-task/image-context.ts', helper: 'buildEcsImageResolutionContext' },
    ],
  };
  const afterFoldHelperSpans = (file: string, member: string, code: string): [number, number][] =>
    (AFTER_FOLD_HELPERS[file] ?? [])
      .filter((h) => h.member === member)
      .map((h) => {
        const from = code.indexOf(`function ${h.helper}(`);
        expect(from, `${member}: exempt helper ${h.helper} not found`).toBeGreaterThan(-1);
        const to = code.indexOf('\n}', from);
        expect(to, `${member}: end of ${h.helper} not found`).toBeGreaterThan(from);
        return [from, to];
      });
  const assertAfterFoldHelpersCalledAfterFold = (
    file: string,
    holderLines: string[],
    foldAt: number
  ): void => {
    for (const { helper } of AFTER_FOLD_HELPERS[file] ?? []) {
      const calls = holderLines.flatMap((line, i) =>
        new RegExp(`\\b${helper}\\(`).test(line) ? [i] : []
      );
      expect(calls.length, `${file}: exempt helper ${helper} is never called`).toBeGreaterThan(0);
      for (const at of calls) {
        expect(
          at,
          `${file}: ${helper} is called at line ${at + 1}, BEFORE the fold at line ${foldAt + 1}`
        ).toBeGreaterThan(foldAt);
      }
    }
  };

  const MOVED_SIBLING_READS: Record<string, Record<string, number>> = {
    'local-invoke.ts': { 'local-invoke/env-from-state.ts': 1 },
    'local-invoke-agentcore.ts': {
      'local-invoke-agentcore/env.ts': 3,
      'local-invoke-agentcore/image.ts': 2,
    },
  };
  const countByMember = (reads: string[]): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const read of reads) {
      const member = read.slice(0, read.lastIndexOf(':'));
      out[member] = (out[member] ?? 0) + 1;
    }
    return out;
  };

  const commands = readdirSync(commandsDir)
    .filter((f) => f.startsWith('local-') && f.endsWith('.ts'))
    .filter((f) => familyLiveLines(f).some((line) => line.includes('options.region')));

  it('the sweep found the commands it is supposed to check', () => {
    expect(commands.length).toBeGreaterThanOrEqual(4);
    expect(commands).toContain('local-invoke-agentcore.ts');
  });

  it.each(commands)('%s canonicalizes options.region before using it', (file) => {
    const holders = family(file).filter((m) =>
      liveLinesOf(m).some((line) => line.includes(FOLD) || line.includes(SHARED_FOLD))
    );
    expect(holders, `${file}: live options.region canonicalization not found`).toHaveLength(1);
    const holder = holders[0]!;
    expect(
      countByMember(siblingReads(file, holder, 'options.region')),
      `${file}: options.region is read unfolded outside ${holder}, the module that folds it`
    ).toEqual(MOVED_SIBLING_READS[file] ?? {});
    const lines = liveLinesOf(holder);
    const foldAt = lines.findIndex(
      (line) => line.includes(FOLD) || line.includes(SHARED_FOLD)
    );

    expect(foldAt, `${file}: live options.region canonicalization not found`).toBeGreaterThan(-1);
    assertAfterFoldHelpersCalledAfterFold(file, lines, foldAt);

    const firstOtherRead = lines.findIndex(
      (line, i) => i !== foldAt && line.includes('options.region')
    );

    if (firstOtherRead !== -1) {
      expect(
        foldAt,
        `${file}: options.region is read at line ${firstOtherRead + 1}, BEFORE the fold at line ${foldAt + 1}`
      ).toBeLessThan(firstOtherRead);
    }
  });

  const STACK_REGION_FOLD = 'options.stackRegion = canonicalizeRegion(options.stackRegion)';
  const stackRegionCommands = readdirSync(commandsDir)
    .filter((f) => f.startsWith('local-') && f.endsWith('.ts'))
    .filter((f) => familyLiveLines(f).some((line) => line.includes("'--stack-region <region>'")));

  it('the sweep found every command that DECLARES --stack-region', () => {
    expect(stackRegionCommands.length).toBeGreaterThanOrEqual(4);
    expect(stackRegionCommands).toEqual(
      expect.arrayContaining([
        'local-invoke.ts',
        'local-start-api.ts',
        'local-run-task.ts',
        'local-invoke-agentcore.ts',
      ])
    );
  });

  it.each([
    'local-start-api.ts',
    'local-invoke.ts',
    'local-run-task.ts',
    'local-invoke-agentcore.ts',
  ])('%s folds the ENV half at its handler entry (issues #2103, #3622)', (file) => {
    const lines = liveLinesOf(memberHolding(file, SHARED_FOLD));
    const foldAt = lines.findIndex((line) => line.includes(SHARED_FOLD));
    const roleArnAt = lines.findIndex((line) => line.includes('await activateLocalAwsAndRoleArn('));

    expect(foldAt, `live '${SHARED_FOLD}' not found in ${file}`).toBeGreaterThan(-1);
    expect(roleArnAt, 'activateLocalAwsAndRoleArn anchor drifted').toBeGreaterThan(-1);
    expect(foldAt).toBeLessThan(roleArnAt);
  });

  it('local-run-task.ts captures the RAW env region before folding it (issue #3622)', () => {
    const lines = liveLinesOf(memberHolding('local-run-task.ts', SHARED_FOLD));
    const captureAt = lines.findIndex((line) =>
      line.includes("const rawEnvRegion = process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION']")
    );
    const foldAt = lines.findIndex((line) => line.includes(SHARED_FOLD));
    const forwardAt = familyLiveLines('local-run-task.ts').findIndex((line) =>
      line.includes('rawEnvRegion: options.rawEnvRegion')
    );

    expect(captureAt, 'raw env capture not found').toBeGreaterThan(-1);
    expect(captureAt).toBeLessThan(foldAt);
    expect(forwardAt, 'rawEnvRegion is never handed to loadBootstrapContainerRepo').toBeGreaterThan(-1);
  });

  it.each([
    ['local-run-task.ts', 2],
    ['local-start-api.ts', 4],
  ])('%s folds EVERY env-var region chain (issues #1836 item 5, #1843)', (file, floor) => {
    const statements = familyLiveLines(file as string)
      .join('\n')
      .split(';');
    // Exempt only the exact WHOLE statement; matching the binding name would also exempt a second
    // raw chain in it.
    const RAW_CAPTURE =
      "const rawEnvRegion = process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION']";
    const isRawCapture = (s: string): boolean => s.replace(/\s+/g, ' ').trim() === RAW_CAPTURE;
    const chains = statements.filter(
      (s) =>
        (s.includes("process.env['AWS_REGION']") || s.includes("process.env['AWS_DEFAULT_REGION']")) &&
        !isRawCapture(s)
    );

    expect(chains.length).toBeGreaterThanOrEqual(floor as number);

    for (const chain of chains) {
      expect(chain, `unfolded region chain in ${file}: ${chain.trim()}`).toContain(
        'canonicalizeRegion('
      );
    }
  });

  it.each(stackRegionCommands)('%s canonicalizes options.stackRegion at entry', (file) => {
    const lines = liveLinesOf(memberHolding(file, STACK_REGION_FOLD));
    const foldAt = lines.findIndex((line) => line.includes(STACK_REGION_FOLD));

    expect(
      foldAt,
      `${file}: live options.stackRegion canonicalization not found`
    ).toBeGreaterThan(-1);

    // Match the fold guard by exact text: a looser `!== undefined` test would also skip a real
    // forwarding read.
    const isFoldGuard = (line: string): boolean =>
      line.trim() === 'if (options.stackRegion !== undefined) {';
    const isRawCapture = (line: string): boolean =>
      line.trim() === RAW_STACK_REGION_CAPTURE;
    const firstOtherRead = lines.findIndex(
      (line, i) =>
        i !== foldAt &&
        line.includes('options.stackRegion') &&
        !line.includes("'--stack-region <region>'") &&
        !isFoldGuard(line) &&
        !isRawCapture(line)
    );

    if (firstOtherRead !== -1) {
      expect(
        foldAt,
        `${file}: options.stackRegion is read at line ${firstOtherRead + 1}, BEFORE the fold at line ${foldAt + 1}`
      ).toBeLessThan(firstOtherRead);
    }
  });

  const RAW_STACK_REGION_CAPTURE = 'options.rawStackRegion = options.stackRegion;';

  it.each(stackRegionCommands)('%s captures the RAW --stack-region before folding', (file) => {
    const lines = liveLinesOf(memberHolding(file, STACK_REGION_FOLD));
    const captureAt = lines.findIndex((line) => line.trim() === RAW_STACK_REGION_CAPTURE);
    const foldAt = lines.findIndex((line) => line.includes(STACK_REGION_FOLD));

    expect(
      captureAt,
      `${file}: live '${RAW_STACK_REGION_CAPTURE}' not found — the state-record exact match cannot fire`
    ).toBeGreaterThan(-1);
    expect(
      captureAt,
      `${file}: the raw capture at line ${captureAt + 1} runs AFTER the fold at line ${foldAt + 1}, so it captures the FOLDED value`
    ).toBeLessThan(foldAt);
  });
});

describe('cdkd local: the rawStackRegion doc matches its real consumers (issue #1836 round 4)', () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const commandsDir = join(repoRoot, 'src', 'cli', 'commands');

  const familySource = (file: string): string =>
    commandFamily(commandsDir, file)
      .map((member) => readFileSync(join(commandsDir, member), 'utf8'))
      .join('\n');

  const rawStackRegionDoc = (file: string): string => {
    const member =
      commandFamily(commandsDir, file).find((m) =>
        readFileSync(join(commandsDir, m), 'utf8')
          .split('\n')
          .some((line) => line.trim() === 'rawStackRegion?: string;')
      ) ?? file;
    const lines = readFileSync(join(commandsDir, member), 'utf8').split('\n');
    const declAt = lines.findIndex((line) => line.trim() === 'rawStackRegion?: string;');
    expect(declAt, `${file}: no rawStackRegion declaration found`).toBeGreaterThan(-1);
    let start = declAt - 1;
    while (start >= 0 && !lines[start]!.trim().startsWith('/**')) start -= 1;
    expect(start, `${file}: rawStackRegion carries no JSDoc block`).toBeGreaterThan(-1);
    return lines
      .slice(start, declAt)
      .map((line) => line.trim().replace(/^\/\*\*/, '').replace(/^\*\/$/, '').replace(/^\*/, ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  };

  const declaringFiles = readdirSync(commandsDir)
    .filter((f) => f.startsWith('local-') && f.endsWith('.ts'))
    .filter((f) => {
      const src = familySource(f);
      return src.includes('rawStackRegion?: string;') && src.includes("'--stack-region <region>'");
    });

  const callsMarkerProbe = (file: string): boolean =>
    familySource(file).includes('loadBootstrapContainerRepo(');

  it('the sweep found the files it is supposed to check', () => {
    expect(declaringFiles.length).toBeGreaterThanOrEqual(4);
    expect(declaringFiles).toEqual(
      expect.arrayContaining([
        'local-invoke.ts',
        'local-start-api.ts',
        'local-run-task.ts',
        'local-invoke-agentcore.ts',
      ])
    );
    expect(declaringFiles.filter(callsMarkerProbe)).toEqual(['local-run-task.ts']);
  });

  it.each(declaringFiles)('%s: the doc names every consumer the file actually has', (file) => {
    const doc = rawStackRegionDoc(file);

    if (callsMarkerProbe(file)) {
      expect(doc, `${file} feeds loadBootstrapContainerRepo`).toContain('marker-key probe');
    } else {
      expect(doc, `${file} never feeds the marker probe`).not.toContain('marker');
    }
    expect(doc).toMatch(/\bonly\b.*\bstate[- ]record\b/);
  });

  it('local-state-loader.ts admits the raw marker KEY the probe builds', () => {
    const doc = rawStackRegionDoc('local-state-loader.ts');

    expect(doc).toContain('record matching');
    expect(doc).toContain('marker-key probe');
  });
});

describe('cdkd local run-task: cross-stack consumer region (issue #1836)', () => {
  it('prefers the state RECORD spelling over the env chain, verbatim', () => {
    process.env['AWS_REGION'] = 'eu-west-1';

    expect(resolveEcsConsumerRegion('US-EAST-1', {}, 'ap-northeast-1')).toBe('US-EAST-1');
  });

  it('keeps a canonical record spelling byte-identical', () => {
    expect(resolveEcsConsumerRegion('us-east-1', { region: 'eu-west-1' }, undefined)).toBe(
      'us-east-1'
    );
  });

  it('FOLDS an upper-cased AWS_REGION when no record was loaded', () => {
    process.env['AWS_REGION'] = 'US-EAST-1';

    expect(resolveEcsConsumerRegion(undefined, {}, undefined)).toBe('us-east-1');
  });

  it('FOLDS AWS_DEFAULT_REGION too, where the partition itself is at stake', () => {
    process.env['AWS_DEFAULT_REGION'] = 'CN-NORTH-1';

    expect(resolveEcsConsumerRegion(undefined, {}, undefined)).toBe('cn-north-1');
  });

  it('folds a raw --region as well (defence in depth vs the entry fold)', () => {
    expect(resolveEcsConsumerRegion(undefined, { region: 'CN-NORTH-1' }, undefined)).toBe(
      'cn-north-1'
    );
  });

  it('folds the synth-derived stack region, the fourth link', () => {
    expect(resolveEcsConsumerRegion(undefined, {}, 'US-EAST-1')).toBe('us-east-1');
  });

  it('honors the chain ORDER: --region beats both env vars, which beat synth', () => {
    process.env['AWS_REGION'] = 'eu-west-1';
    process.env['AWS_DEFAULT_REGION'] = 'eu-central-1';

    expect(resolveEcsConsumerRegion(undefined, { region: 'us-west-2' }, 'ap-south-1')).toBe(
      'us-west-2'
    );
    expect(resolveEcsConsumerRegion(undefined, {}, 'ap-south-1')).toBe('eu-west-1');
    delete process.env['AWS_REGION'];
    expect(resolveEcsConsumerRegion(undefined, {}, 'ap-south-1')).toBe('eu-central-1');
  });

  it('falls back to us-east-1 with no signal at all', () => {
    expect(resolveEcsConsumerRegion(undefined, {}, undefined)).toBe('us-east-1');
  });

  it('leaves the whole canonical path byte-identical', () => {
    process.env['AWS_REGION'] = 'cn-north-1';

    expect(resolveEcsConsumerRegion(undefined, {}, undefined)).toBe('cn-north-1');
  });

  describe('a blank --region is ABSENT, not a winning empty answer (round 4)', () => {
    it('lets AWS_REGION win over --region "" (the shape the regression emits: "")', () => {
      process.env['AWS_REGION'] = 'US-EAST-1';

      const got = resolveEcsConsumerRegion(undefined, { region: '' }, undefined);

      expect(got).not.toBe('');
      expect(got).toBe('us-east-1');
    });

    it('falls through a blank --region to AWS_DEFAULT_REGION as well', () => {
      process.env['AWS_DEFAULT_REGION'] = 'CN-NORTH-1';

      expect(resolveEcsConsumerRegion(undefined, { region: '' }, undefined)).toBe('cn-north-1');
    });

    it('falls through a blank --region to the synth region, then to the default', () => {
      expect(resolveEcsConsumerRegion(undefined, { region: '' }, 'AP-SOUTH-1')).toBe('ap-south-1');
      expect(resolveEcsConsumerRegion(undefined, { region: '' }, undefined)).toBe('us-east-1');
    });

    it('still lets a NON-blank --region win, so the fix is not a demotion', () => {
      process.env['AWS_REGION'] = 'eu-west-1';

      expect(resolveEcsConsumerRegion(undefined, { region: 'us-west-2' }, undefined)).toBe(
        'us-west-2'
      );
    });

    it('still prefers a state RECORD over a blank flag, verbatim', () => {
      expect(resolveEcsConsumerRegion('US-EAST-1', { region: '' }, undefined)).toBe('US-EAST-1');
    });
  });
});

describe('cdkd local invoke-agentcore: container AWS_REGION on the DEFAULT path (issue #1836)', () => {
  const DEV_CREDS = {
    AWS_ACCESS_KEY_ID: 'AKIADEVSHELL',
    AWS_SECRET_ACCESS_KEY: 'dev-secret',
    AWS_SESSION_TOKEN: 'dev-token',
  } as const;

  afterEach(() => {
    for (const k of Object.keys(DEV_CREDS)) delete process.env[k];
  });

  it('folds an upper-cased AWS_REGION with NO --assume-role', async () => {
    process.env['AWS_REGION'] = 'US-EAST-1';
    const env: Record<string, string> = {};

    await applyAgentCoreCredentialEnv(env, {});

    expect(env['AWS_REGION']).toBe('us-east-1');
    expect(env['AWS_REGION']).not.toBe('US-EAST-1');
    expect(stsClientConfigs).toEqual([]);
  });

  it('folds AWS_DEFAULT_REGION too, where the partition itself is at stake', async () => {
    process.env['AWS_DEFAULT_REGION'] = 'CN-NORTH-1';
    const env: Record<string, string> = {};

    await applyAgentCoreCredentialEnv(env, {});

    expect(env['AWS_DEFAULT_REGION']).toBe('cn-north-1');
  });

  it('agrees with the --assume-role arm for the same shell (the asymmetry closed)', async () => {
    process.env['AWS_REGION'] = 'CN-NORTH-1';
    stsMock.send.mockImplementation(async () => ({
      Credentials: {
        AccessKeyId: 'ASIAASSUMED',
        SecretAccessKey: 'assumed-secret',
        SessionToken: 'assumed-token',
      },
    }));

    const withAssume: Record<string, string> = {};
    await applyAgentCoreCredentialEnv(withAssume, {
      assumeRoleArn: 'arn:aws:iam::123456789012:role/AgentRole',
    });
    const withoutAssume: Record<string, string> = {};
    await applyAgentCoreCredentialEnv(withoutAssume, {});

    expect(withAssume['AWS_REGION']).toBe('cn-north-1');
    expect(withoutAssume['AWS_REGION']).toBe(withAssume['AWS_REGION']);
  });

  it('copies the CREDENTIALS verbatim — only the region entries are folded', async () => {
    for (const [k, v] of Object.entries(DEV_CREDS)) process.env[k] = v;
    process.env['AWS_REGION'] = 'US-EAST-1';
    const env: Record<string, string> = {};

    await applyAgentCoreCredentialEnv(env, {});

    expect(env['AWS_ACCESS_KEY_ID']).toBe('AKIADEVSHELL');
    expect(env['AWS_SESSION_TOKEN']).toBe('dev-token');
    expect(env['AWS_REGION']).toBe('us-east-1');
  });

  it('leaves already-canonical region vars byte-identical', async () => {
    process.env['AWS_REGION'] = 'cn-north-1';
    process.env['AWS_DEFAULT_REGION'] = 'cn-north-1';
    const env: Record<string, string> = {};

    await applyAgentCoreCredentialEnv(env, {});

    expect(env['AWS_REGION']).toBe('cn-north-1');
    expect(env['AWS_DEFAULT_REGION']).toBe('cn-north-1');
  });
});
