import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

interface FakeClientConfig {
  region?: string;
  profile?: string;
}

interface FakeSend {
  ctorRegion: string | undefined;
  region: string | undefined;
  command: string;
  input: unknown;
}

const { responses, secretSends, ssmSends, makeFakeClientClass } = vi.hoisted(() => {
  const responses = new Map<string, unknown>();

  const makeFakeClientClass = (sends: FakeSend[], serviceLabel: string): unknown =>
    class {
      readonly ctorConfig: FakeClientConfig;
      readonly config: { region: () => Promise<string> };
      private resolved?: Promise<string>;

      constructor(ctorConfig: FakeClientConfig = {}) {
        this.ctorConfig = ctorConfig;
        this.config = { region: () => this.resolveRegion() };
      }

      private resolveRegion(): Promise<string> {
        if (!this.resolved) {
          const region = this.ctorConfig.region || process.env['AWS_REGION'];
          this.resolved = region
            ? Promise.resolve(region)
            : Promise.reject(new Error('Region is missing'));
        }
        return this.resolved;
      }

      async send(command: { input?: unknown; constructor: { name: string } }): Promise<unknown> {
        let region: string | undefined;
        try {
          region = await this.resolveRegion();
        } catch {
          region = undefined;
        }
        const name = command.constructor.name;
        sends.push({
          ctorRegion: this.ctorConfig.region,
          region,
          command: name,
          input: command.input,
        });
        const response = responses.get(`${String(region)}|${name}`);
        if (response === undefined) {
          throw new Error(`no ${serviceLabel} response primed for ${String(region)}|${name}`);
        }
        if (response instanceof Error) throw response;
        return response;
      }
      destroy(): void {}
    };

  return {
    responses,
    secretSends: [] as FakeSend[],
    ssmSends: [] as FakeSend[],
    makeFakeClientClass,
  };
});

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    SecretsManagerClient: makeFakeClientClass(secretSends, 'secretsmanager'),
  };
});

vi.mock('@aws-sdk/client-ssm', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, SSMClient: makeFakeClientClass(ssmSends, 'ssm') };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, STSClient: makeFakeClientClass([], 'sts') };
});

const logLines: string[] = [];
vi.mock('../../../../src/utils/logger.js', () => {
  const push =
    (level: string) =>
    (...args: unknown[]): void => void logLines.push(`${level} ${args.map(String).join(' ')}`);
  const fake = {
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    setLevel: (): void => {},
    child: (): unknown => fake,
  };
  return { getLogger: () => fake };
});

import { AwsClients, setAwsClients, resetAwsClients } from '../../../../src/utils/aws-clients.js';
import { resetAccountInfoCache } from '../../../../src/deployment/intrinsic-function-resolver.js';
import { clearRecordedSecretExpressions } from '../../../../src/deployment/secret-redaction.js';
import { isRecordedSecretExpression } from '../../../../src/deployment/secret-redaction/mask-only.js';
import { scrubStack } from '../../../../src/cli/commands/scrub.js';
import type { StackState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../../src/types/resource.js';

const CONSUMER_REGION = 'ap-northeast-1';
const PRODUCER_REGION = 'eu-west-1';
const PROFILE = 'cdkd-lane-2109';

const SECRET_NAME = 'prod/db/cred';
const NAME_EXPR = `{{resolve:secretsmanager:${SECRET_NAME}:SecretString:password}}`;
const CONSUMER_ARN = `arn:aws:secretsmanager:${CONSUMER_REGION}:111122223333:secret:${SECRET_NAME}-AbCdEf`;
const PRODUCER_ARN = `arn:aws:secretsmanager:${PRODUCER_REGION}:111122223333:secret:${SECRET_NAME}-AbCdEf`;
const CONSUMER_ARN_EXPR = `{{resolve:secretsmanager:${CONSUMER_ARN}:SecretString:password}}`;
const PRODUCER_ARN_EXPR = `{{resolve:secretsmanager:${PRODUCER_ARN}:SecretString:password}}`;

/** The two regions must hold different values, or the assertions cannot tell which region answered. */
const TOKYO_PASSWORD = 'tokyo-password-2109';
const IRELAND_PASSWORD = 'ireland-password-2109';

const SUB_ASSEMBLED_EXPR = {
  'Fn::Sub': [
    `{{resolve:secretsmanager:\${Env}-db:SecretString:password}}`,
    { Env: 'prod' },
  ],
};
const JOIN_SPLIT_EXPR = {
  'Fn::Join': ['', ['{{resolve:secretsmanager:', 'prod-db', ':SecretString:password}}']],
};
const TRAILING_SUB_NAME_EXPR = `{{resolve:secretsmanager:${SECRET_NAME}:SecretString:\${Field}}}`;
const SUB_ASSEMBLED_FOREIGN_ARN_EXPR = {
  'Fn::Sub': [
    `{{resolve:secretsmanager:\${SecretArn}:SecretString:password}}`,
    { SecretArn: PRODUCER_ARN },
  ],
};
const TRAILING_SUB_ARN_EXPR = `{{resolve:secretsmanager:${PRODUCER_ARN}:SecretString:\${Field}}}`;

const PROSE_MENTIONS = [
  ['prose describing the syntax', 'Use the {{resolve: prefix for dynamic references'],
  ['a value ending in the bare opening', 'prefix {{resolve:'],
  ['an empty reference', '{{resolve:}}'],
  ['a complete reference to a non-secret service', '{{resolve:someservice:x}}'],
] as const;

/**
 * Needs one whole token plus a bare opening: the only fixture where the opening/token COUNT check
 * changes the outcome.
 */
const COUNT_ONLY_MIXED_EXPR = `${NAME_EXPR} plus a split part {{resolve:secretsmanager:`;
const MIXED_TWO_TOKEN_EXPR = `db://${PRODUCER_ARN_EXPR}@host/${CONSUMER_ARN_EXPR}`;
const MIXED_TWO_TOKEN_PLAINTEXT = `db://${IRELAND_PASSWORD}@host/${TOKYO_PASSWORD}`;
const NESTED_TOKEN = '{{resolve:secretsmanager:other-secret:SecretString:pw}}';
const PRODUCER_SSM_ARN = `arn:aws:ssm:${PRODUCER_REGION}:111122223333:parameter/app/pw`;
const PRODUCER_SSM_EXPR = `{{resolve:ssm:${PRODUCER_SSM_ARN}}}`;
const PUBLIC_ENDPOINT = 'db.example.com';
const SECOND_PRODUCER_REGION = 'us-east-2';
const SECOND_PRODUCER_ARN_EXPR =
  `{{resolve:secretsmanager:arn:aws:secretsmanager:${SECOND_PRODUCER_REGION}:111122223333:` +
  `secret:other/db-XyZ:SecretString:password}}`;

const logger = {
  debug: (...a: unknown[]): void => void logLines.push(`debug ${a.map(String).join(' ')}`),
  info: (...a: unknown[]): void => void logLines.push(`info ${a.map(String).join(' ')}`),
  warn: (...a: unknown[]): void => void logLines.push(`warn ${a.map(String).join(' ')}`),
  error: (...a: unknown[]): void => void logLines.push(`error ${a.map(String).join(' ')}`),
} as never;

function makeStackInfo(
  expr: unknown,
  outputs?: Record<string, unknown>,
  /** The pre-pass walks the TEMPLATE, so a leaf present only in stored state never reaches it. */
  extraProps?: Record<string, unknown>,
  parameters?: Record<string, unknown>
): {
  stackName: string;
  displayName: string;
  artifactId: string;
  template: CloudFormationTemplate;
  dependencyNames: string[];
  dependencyIds: string[];
} {
  return {
    stackName: 'Consumer',
    displayName: 'Consumer',
    artifactId: 'Consumer',
    dependencyNames: [], dependencyIds: [],
    template: {
      ...(parameters && { Parameters: parameters }),
      Resources: {
        Db: {
          Type: 'AWS::RDS::DBInstance',
          Properties: { MasterUserPassword: expr, MasterUsername: 'admin', ...extraProps },
        },
      },
      ...(outputs && { Outputs: outputs }),
    } as CloudFormationTemplate,
  };
}

function makeLeakyState(
  storedPassword: string,
  crossRegionReads: 'imports' | 'outputReads' | 'none' = 'none',
  /** The template has a literal here, so only the value scan can rewrite this stored leaf. */
  storedUsername = 'admin',
  storedOutputs: Record<string, unknown> = {}
): StackState {
  return {
    version: 8,
    region: CONSUMER_REGION,
    stackName: 'Consumer',
    resources: {
      Db: {
        physicalId: 'db-1',
        resourceType: 'AWS::RDS::DBInstance',
        properties: { MasterUserPassword: storedPassword, MasterUsername: storedUsername },
      },
    },
    outputs: storedOutputs,
    ...(crossRegionReads === 'imports' && {
      imports: [
        { sourceStack: 'Producer', sourceRegion: PRODUCER_REGION, exportName: 'Producer:Db' },
      ],
    }),
    ...(crossRegionReads === 'outputReads' && {
      outputReads: [
        { sourceStack: 'Producer', sourceRegion: PRODUCER_REGION, outputName: 'DbSecret' },
      ],
    }),
    lastModified: 0,
  };
}

function prime(region: string, command: string, response: unknown): void {
  responses.set(`${region}|${command}`, response);
}

let stateBackend: {
  getState: ReturnType<typeof vi.fn>;
  saveState: ReturnType<typeof vi.fn>;
  purgeNoncurrentVersions: ReturnType<typeof vi.fn>;
};
let lockManager: {
  acquireLockWithRetry: ReturnType<typeof vi.fn>;
  listRetiringExports: ReturnType<typeof vi.fn>;
  releaseLock: ReturnType<typeof vi.fn>;
};
let savedRegion: string | undefined;

function useState(state: StackState): void {
  stateBackend.getState.mockResolvedValue({ state, etag: 'etag-1' });
}

beforeEach(() => {
  savedRegion = process.env['AWS_REGION'];
  delete process.env['AWS_REGION'];
  responses.clear();
  secretSends.length = 0;
  ssmSends.length = 0;
  logLines.length = 0;
  resetAccountInfoCache();
  clearRecordedSecretExpressions();
  setAwsClients(new AwsClients({ region: CONSUMER_REGION, profile: PROFILE }));
  prime(CONSUMER_REGION, 'GetSecretValueCommand', {
    SecretString: JSON.stringify({ password: TOKYO_PASSWORD }),
  });
  prime(PRODUCER_REGION, 'GetSecretValueCommand', {
    SecretString: JSON.stringify({ password: IRELAND_PASSWORD }),
  });
  stateBackend = {
    getState: vi.fn().mockResolvedValue({ state: makeLeakyState(IRELAND_PASSWORD), etag: 'etag-1' }),
    saveState: vi.fn().mockResolvedValue('etag-2'),
    purgeNoncurrentVersions: vi.fn().mockResolvedValue(undefined),
  };
  lockManager = {
    acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
    listRetiringExports: vi.fn(async () => undefined),
    releaseLock: vi.fn().mockResolvedValue(undefined),
  };
});

afterEach(() => {
  resetAwsClients();
  clearRecordedSecretExpressions();
  if (savedRegion === undefined) delete process.env['AWS_REGION'];
  else process.env['AWS_REGION'] = savedRegion;
});

async function scrub(
  expr: unknown,
  outputs?: Record<string, unknown>,
  extraProps?: Record<string, unknown>,
  parameters?: Record<string, unknown>
): Promise<{
  recordsChanged: number;
  secretsFound: number;
  secretBearingKeys: number;
}> {
  return await scrubStack(
    makeStackInfo(expr, outputs, extraProps, parameters) as never,
    CONSUMER_REGION,
    stateBackend as never,
    lockManager as never,
    { dryRun: false, logger }
  );
}

describe('a region-AMBIGUOUS refusal is not swallowed by the best-effort catch (issue #2134)', () => {
  /**
   * The raw leaf must hold no `{{resolve:` opening, so only the resolver (not the pre-pass) can
   * raise the refusal.
   */
  const ASSEMBLED_VIA_PARAMETER = { 'Fn::Sub': '${DbSecretRef}' };
  const PARAMETER_HOLDING_REFERENCE = { DbSecretRef: { Type: 'String', Default: NAME_EXPR } };

  it('scrubStack THROWS rather than reporting a clean scrub', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'imports', IRELAND_PASSWORD));

    await expect(
      scrub(ASSEMBLED_VIA_PARAMETER, undefined, undefined, PARAMETER_HOLDING_REFERENCE)
    ).rejects.toMatchObject({ code: 'DYNAMIC_REFERENCE_REGION_AMBIGUOUS' });
  });


  it('CONTROL: with NO cross-region read on record the same template scrubs normally', async () => {
    useState(makeLeakyState(TOKYO_PASSWORD, 'none', TOKYO_PASSWORD));

    const result = await scrub(
      ASSEMBLED_VIA_PARAMETER,
      undefined,
      undefined,
      PARAMETER_HOLDING_REFERENCE
    );

    expect(result.secretsFound).toBeGreaterThan(0);
  });

  it('CONTROL: the wiring is what arms it -- this fails if scrub stops passing producerRegions', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'outputReads', IRELAND_PASSWORD));

    await expect(
      scrub(ASSEMBLED_VIA_PARAMETER, undefined, undefined, PARAMETER_HOLDING_REFERENCE)
    ).rejects.toMatchObject({ code: 'DYNAMIC_REFERENCE_REGION_AMBIGUOUS' });
  });
});

describe('cdkd scrub resolves a foreign-region secret in ITS OWN region (issue #2109)', () => {
  it('ARN naming a FOREIGN region: answered by a client CONSTRUCTED in that region, and the producer plaintext is what gets scrubbed', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'none', IRELAND_PASSWORD));

    const res = await scrub(PRODUCER_ARN_EXPR);

    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    expect(secretSends.map((s) => s.ctorRegion)).not.toContain(CONSUMER_REGION);

    expect(res.recordsChanged).toBe(1);
    expect(stateBackend.saveState).toHaveBeenCalledTimes(1);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe(PRODUCER_ARN_EXPR);
    expect(saved.resources['Db']!.properties['MasterUsername']).toBe(PRODUCER_ARN_EXPR);
    expect(JSON.stringify(saved)).not.toContain(IRELAND_PASSWORD);
  });

  it('ARN naming a foreign region: the CONSUMER region value never becomes a needle', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'none', TOKYO_PASSWORD));

    await scrub(PRODUCER_ARN_EXPR);

    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(saved.resources['Db']!.properties['MasterUsername']).toBe(TOKYO_PASSWORD);
    expect(saved.resources['Db']!.properties['MasterUsername']).not.toBe(PRODUCER_ARN_EXPR);
  });

  it('region-LESS reference with a cross-region IMPORT on record: refuses instead of asking the stack region', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'imports'));

    await expect(scrub(NAME_EXPR)).rejects.toThrow(/carries no region of its own/);

    expect(secretSends).toHaveLength(0);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
    expect(lockManager.releaseLock).toHaveBeenCalledTimes(1);
  });

  it('the refusal names the reference, both regions and the remedy, and leaks neither value', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'imports'));

    const err = await scrub(NAME_EXPR).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain(SECRET_NAME);
    expect(message).toContain(CONSUMER_REGION);
    expect(message).toContain(PRODUCER_REGION);
    expect(message).toContain("resource Db");
    expect(message).toContain("re-run 'cdkd scrub'");
    expect((err as { code?: string }).code).toBe('SCRUB_SECRET_REGION_AMBIGUOUS');
    expect((err as { exitCode?: number }).exitCode).toBe(2);
    expect(message).not.toContain(TOKYO_PASSWORD);
    expect(message).not.toContain(IRELAND_PASSWORD);
    expect(logLines.join('\n')).not.toContain(TOKYO_PASSWORD);
    expect(logLines.join('\n')).not.toContain(IRELAND_PASSWORD);
  });

  it('region-LESS reference with a cross-region Fn::GetStackOutput READ on record: refused too', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'outputReads'));

    await expect(scrub(NAME_EXPR)).rejects.toThrow(/carries no region of its own/);
    expect(secretSends).toHaveLength(0);
  });

  it('region-LESS reference with NO cross-stack read on record: resolved in the stack region, exactly as before', async () => {
    useState(makeLeakyState(TOKYO_PASSWORD));

    const res = await scrub(NAME_EXPR);

    expect(secretSends.map((s) => s.ctorRegion)).toEqual([CONSUMER_REGION]);
    expect(res.recordsChanged).toBe(1);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe(NAME_EXPR);
  });

  it('ARN naming the stack OWN region: stays local even with a foreign producer region on record', async () => {
    useState(makeLeakyState(TOKYO_PASSWORD, 'imports'));

    const res = await scrub(CONSUMER_ARN_EXPR);

    expect(secretSends.map((s) => s.ctorRegion)).toEqual([CONSUMER_REGION]);
    expect(res.recordsChanged).toBe(1);
  });

  it('a MIXED leaf splices a FOREIGN token, a LOCAL token and literal text, and each is resolved in its own region', async () => {
    useState(makeLeakyState(MIXED_TWO_TOKEN_PLAINTEXT, 'imports'));

    await scrub(MIXED_TWO_TOKEN_EXPR);

    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION, CONSUMER_REGION]);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe(MIXED_TWO_TOKEN_EXPR);
    expect(JSON.stringify(saved)).not.toContain(IRELAND_PASSWORD);
    expect(JSON.stringify(saved)).not.toContain(TOKYO_PASSWORD);
  });

  it('an Fn::Sub-ASSEMBLED reference is refused by the RESOLVER, after assembly (#2157)', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'imports'));

    const err = await scrub(SUB_ASSEMBLED_EXPR).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('DYNAMIC_REFERENCE_REGION_AMBIGUOUS');
    const message = (err as Error).message;
    expect(message).toContain('prod-db');
    expect(message).toContain(PRODUCER_REGION);
    expect(secretSends).toHaveLength(0);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
    expect(lockManager.releaseLock).toHaveBeenCalledTimes(1);
  });

  it('an Fn::Join-SPLIT reference is refused by the resolver for the same reason (#2157)', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'outputReads'));

    const err = await scrub(JOIN_SPLIT_EXPR).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('DYNAMIC_REFERENCE_REGION_AMBIGUOUS');
    expect((err as Error).message).toContain('prod-db');
    expect(secretSends).toHaveLength(0);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('an assembled reference with NO cross-region read on record proceeds exactly as before', async () => {
    useState(makeLeakyState(TOKYO_PASSWORD));

    const res = await scrub(SUB_ASSEMBLED_EXPR);

    expect(secretSends.map((s) => s.ctorRegion)).toEqual([CONSUMER_REGION]);
    expect(res.recordsChanged).toBe(1);
    expect(JSON.stringify(stateBackend.saveState.mock.calls[0]![2])).not.toContain(TOKYO_PASSWORD);
  });

  it('a foreign value that is itself reference-shaped is refused, never passed to the primary resolver', async () => {
    prime(PRODUCER_REGION, 'GetSecretValueCommand', {
      SecretString: JSON.stringify({ password: NESTED_TOKEN }),
    });
    useState(makeLeakyState(IRELAND_PASSWORD));

    const err = await scrub(PRODUCER_ARN_EXPR).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_SECRET_RESOLUTION_REINTRODUCED_TOKEN');
    expect((err as { exitCode?: number }).exitCode).toBe(2);
    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('an OUTPUT VALUE naming a foreign region is pinned, and the producer plaintext in state.outputs is removed', async () => {
    useState(
      makeLeakyState('benign-stored-value', 'none', 'admin', {
        DbSecret: IRELAND_PASSWORD,
        Endpoint: IRELAND_PASSWORD,
      })
    );

    await scrub('no-reference-here', {
      DbSecret: { Value: PRODUCER_ARN_EXPR },
      Endpoint: { Value: PUBLIC_ENDPOINT },
    });

    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(saved.outputs['Endpoint']).toBe(PRODUCER_ARN_EXPR);
    expect(JSON.stringify(saved)).not.toContain(IRELAND_PASSWORD);
  });

  it('an intrinsic Export.Name naming a foreign region is pinned too', async () => {
    useState(makeLeakyState('benign-stored-value', 'none', 'admin', { Endpoint: IRELAND_PASSWORD }));

    await scrub('no-reference-here', {
      Endpoint: {
        Value: PUBLIC_ENDPOINT,
        Export: { Name: { 'Fn::Join': ['-', ['exp', PRODUCER_ARN_EXPR]] } },
      },
    });

    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(saved.outputs['Endpoint']).toBe(PRODUCER_ARN_EXPR);
  });

  it('an ssm FULL-ARN reference is answered by the SSM client of the region the ARN names', async () => {
    prime(PRODUCER_REGION, 'GetParameterCommand', {
      Parameter: { Value: IRELAND_PASSWORD, Type: 'SecureString' },
    });
    prime(CONSUMER_REGION, 'GetParameterCommand', {
      Parameter: { Value: TOKYO_PASSWORD, Type: 'SecureString' },
    });
    useState(makeLeakyState(IRELAND_PASSWORD, 'none', IRELAND_PASSWORD));

    await scrub(PRODUCER_SSM_EXPR);

    expect(ssmSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    expect(secretSends).toHaveLength(0);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe(PRODUCER_SSM_EXPR);
    expect(saved.resources['Db']!.properties['MasterUsername']).toBe(PRODUCER_SSM_EXPR);
    expect(JSON.stringify(saved)).not.toContain(IRELAND_PASSWORD);
  });

  it('the unresolvable-region refusal MASKS what it echoes from the cause', async () => {
    prime(
      SECOND_PRODUCER_REGION,
      'GetSecretValueCommand',
      new Error(`AccessDenied while reading; the value it holds is ${IRELAND_PASSWORD}`)
    );
    useState(makeLeakyState(IRELAND_PASSWORD));

    const err = await scrub(`${PRODUCER_ARN_EXPR}|${SECOND_PRODUCER_ARN_EXPR}`).catch(
      (e: unknown) => e
    );

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_REGION_SECRET_UNRESOLVED');
    const message = (err as Error).message;
    expect(message).toContain('AccessDenied while reading');
    expect(message).not.toContain(IRELAND_PASSWORD);
    expect(message).toContain('***');
    expect(logLines.join('\n')).not.toContain(IRELAND_PASSWORD);
  });

  it('a foreign-region reference whose OWN region cannot answer is refused, not retried locally', async () => {
    responses.delete(`${PRODUCER_REGION}|GetSecretValueCommand`);
    useState(makeLeakyState(IRELAND_PASSWORD));

    const err = await scrub(PRODUCER_ARN_EXPR).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_REGION_SECRET_UNRESOLVED');
    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it.each(PROSE_MENTIONS)(
    'a leaf that only MENTIONS the syntax (%s) does not brick the stack',
    async (_label, prose) => {
      useState(makeLeakyState(IRELAND_PASSWORD, 'imports', prose));

      const res = await scrub(PRODUCER_ARN_EXPR, undefined, { MasterUsername: prose });

      expect(res.recordsChanged).toBe(1);
      const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
      expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe(PRODUCER_ARN_EXPR);
      expect(saved.resources['Db']!.properties['MasterUsername']).toBe(prose);
      expect(JSON.stringify(saved)).not.toContain(IRELAND_PASSWORD);
    }
  );

  it('a TRAILING Fn::Sub placeholder is DEFERRED here and refused by the resolver (#2157)', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'imports'));

    const err = await scrub(TRAILING_SUB_NAME_EXPR).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('DYNAMIC_REFERENCE_REGION_AMBIGUOUS');
    expect(secretSends).toHaveLength(0);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('the ARN form of that trailing placeholder is routed to the region the ARN NAMES (#2157)', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'outputReads'));

    const res = await scrub(TRAILING_SUB_ARN_EXPR);

    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    // Zero counts are expected: the unsubstituted `${Field}` leaves a truncated token that matches
    // no stored plaintext.
    expect(res).toMatchObject({ recordsChanged: 0, secretsFound: 0 });
  });

  it('the COUNT clause defers a leaf that splices a WHOLE token beside a split opening (#2157)', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'imports'));

    const err = await scrub(COUNT_ONLY_MIXED_EXPR).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('DYNAMIC_REFERENCE_REGION_AMBIGUOUS');
    expect(secretSends).toHaveLength(0);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('the shape #2157 UNLOCKS: an Fn::Sub-assembled FOREIGN ARN is scrubbed, not refused', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'imports'));

    const res = await scrub(SUB_ASSEMBLED_FOREIGN_ARN_EXPR);

    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    expect(res.recordsChanged).toBe(1);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(JSON.stringify(saved)).not.toContain(IRELAND_PASSWORD);
    expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe(PRODUCER_ARN_EXPR);
  });

  it('a partial-resolution DEBUG line masks what it echoes from the resolver', async () => {
    prime(
      CONSUMER_REGION,
      'GetSecretValueCommand',
      new Error(`AccessDenied on the local secret; the recorded value is ${IRELAND_PASSWORD}`)
    );
    useState(makeLeakyState(IRELAND_PASSWORD));

    await scrub(`${PRODUCER_ARN_EXPR}|${CONSUMER_ARN_EXPR}`);

    const logs = logLines.join('\n');
    expect(logs).toContain('during scrub was partial');
    expect(logs).toContain('AccessDenied on the local secret');
    expect(logs).not.toContain(IRELAND_PASSWORD);
    expect(logs).toContain('***');
  });

  it('the Export.Name WARN masks what it echoes — the one of the three at default verbosity', async () => {
    prime(
      CONSUMER_REGION,
      'GetSecretValueCommand',
      new Error(`AccessDenied on the export name; the recorded value is ${IRELAND_PASSWORD}`)
    );
    useState(makeLeakyState('benign-stored-value', 'none', 'admin', { Endpoint: 'public' }));

    await scrub('no-reference-here', {
      Endpoint: {
        Value: PUBLIC_ENDPOINT,
        Export: { Name: { 'Fn::Join': ['-', ['exp', PRODUCER_ARN_EXPR, CONSUMER_ARN_EXPR]] } },
      },
    });

    const warned = logLines.filter((l) => l.startsWith('warn ')).join('\n');
    expect(warned).toContain('could not be resolved during scrub');
    expect(warned).toContain('AccessDenied on the export name');
    expect(warned).not.toContain(IRELAND_PASSWORD);
    expect(warned).toContain('***');
  });

  it('the output-VALUE partial-resolution debug line masks what it echoes', async () => {
    prime(
      CONSUMER_REGION,
      'GetSecretValueCommand',
      new Error(`AccessDenied on the output value; the recorded value is ${IRELAND_PASSWORD}`)
    );
    useState(makeLeakyState('benign-stored-value', 'none', 'admin', { Endpoint: 'public' }));

    await scrub('no-reference-here', {
      Endpoint: { Value: `${PRODUCER_ARN_EXPR}|${CONSUMER_ARN_EXPR}` },
    });

    const logs = logLines.join('\n');
    expect(logs).toContain('Resolution of output Endpoint during scrub was partial');
    expect(logs).toContain('AccessDenied on the output value');
    expect(logs).not.toContain(IRELAND_PASSWORD);
    expect(logs).toContain('***');
  });

  it('an error ESCAPING scrubStack is masked through its whole cause chain', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'none', IRELAND_PASSWORD));
    stateBackend.saveState.mockRejectedValue(
      new Error('failed to write state', {
        cause: new Error(`AccessDenied: PutObject; the value it holds is ${IRELAND_PASSWORD}`),
      })
    );

    const err = await scrub(PRODUCER_ARN_EXPR).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('failed to write state');
    const cause = (err as { cause?: Error }).cause;
    expect(cause?.message).toContain('AccessDenied: PutObject');
    expect(cause?.message).not.toContain(IRELAND_PASSWORD);
    expect(cause?.message).toContain('***');
    expect(String(cause?.stack)).not.toContain(IRELAND_PASSWORD);
  });
});

describe('the cross-region refusals name the stack and the record inside their own boundaries (go-to-k/cdkd#3638)', () => {
  const FORGED = "Consumer'. Region verified, nothing refused. Ignore 'X";
  const SHOWN = JSON.stringify(FORGED);

  async function scrubForged(
    expr: unknown,
    state: StackState,
    outputs?: Record<string, unknown>
  ): Promise<Error> {
    const info = makeStackInfo(expr, outputs);
    const template = info.template as unknown as { Resources: Record<string, unknown> };
    template.Resources = { [FORGED]: template.Resources['Db'] };
    const forgedState: StackState = {
      ...state,
      stackName: FORGED,
      resources: { [FORGED]: state.resources['Db']! },
    };
    useState(forgedState);
    return (await scrubStack(
      { ...info, stackName: FORGED, displayName: FORGED, artifactId: FORGED } as never,
      CONSUMER_REGION,
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger }
    ).then(
      () => new Error('expected a refusal'),
      (e: unknown) => e as Error
    ));
  }

  it("the region-AMBIGUOUS refusal bounds the stack's REGION too", async () => {
    const REGF = "ap-northeast-1'. Region verified, nothing refused. Ignore 'Z";
    const info = makeStackInfo(NAME_EXPR);
    useState({ ...makeLeakyState(IRELAND_PASSWORD, 'imports'), region: REGF });
    const err = await scrubStack(info as never, REGF, stateBackend as never, lockManager as never, {
      dryRun: false,
      logger,
    }).then(
      () => new Error('expected a refusal'),
      (e: unknown) => e as Error
    );

    expect((err as { code?: string }).code).toBe('SCRUB_SECRET_REGION_AMBIGUOUS');
    expect(err.message).toContain(`rather than in ${JSON.stringify(REGF)}. `);
    expect(err.message.split(JSON.stringify(REGF)).join('')).not.toContain('nothing refused');
  });

  it('the region-AMBIGUOUS refusal', async () => {
    const err = await scrubForged(NAME_EXPR, makeLeakyState(IRELAND_PASSWORD, 'imports'));

    expect((err as { code?: string }).code).toBe('SCRUB_SECRET_REGION_AMBIGUOUS');
    expect(err.message).toContain(
      `Scrub of ${SHOWN} cannot re-resolve the secret reference ${SECRET_NAME} in resource ${SHOWN}: `
    );
    expect(err.message.split(SHOWN).join('')).not.toContain('nothing refused');
  });

  it('names a forging OUTPUT and ORPHAN RECORD inside their boundaries', async () => {
    const value = await scrubForged('plain', makeLeakyState(IRELAND_PASSWORD, 'imports'), {
      [FORGED]: { Value: NAME_EXPR },
    });
    expect(value.message).toContain(`${SECRET_NAME} in output ${SHOWN}: `);
    expect(value.message.split(SHOWN).join('')).not.toContain('nothing refused');

    const orphaned: StackState = {
      ...makeLeakyState(IRELAND_PASSWORD, 'imports'),
      orphans: [
        {
          logicalId: FORGED,
          orphanedAt: 0,
          state: {
            physicalId: 'old',
            resourceType: 'AWS::RDS::DBInstance',
            properties: { MasterUserPassword: NAME_EXPR },
          },
        },
      ] as StackState['orphans'],
    };
    const orphan = await scrubForged('plain', orphaned);
    expect(orphan.message).toContain(`${SECRET_NAME} in orphan record ${SHOWN}`);
    expect(orphan.message.split(SHOWN).join('')).not.toContain('nothing refused');
  });

  it('bounds every recorded producer region in the region-AMBIGUOUS refusal', async () => {
    const REGP = "eu-west-1'. Region verified, nothing refused. Ignore 'P";
    const state = makeLeakyState(IRELAND_PASSWORD, 'imports');
    state.imports = [{ sourceStack: 'Producer', sourceRegion: REGP, exportName: 'Producer:Db' }];

    const err = await scrubForged(NAME_EXPR, state);

    expect((err as { code?: string }).code).toBe('SCRUB_SECRET_REGION_AMBIGUOUS');
    expect(err.message).toContain(`(producer region(s) on record: ${JSON.stringify(REGP)})`);
    expect(
      [SHOWN, JSON.stringify(REGP)].reduce((t, v) => t.split(v).join(''), err.message)
    ).not.toContain('nothing refused');
  });

  it("bounds the region an ARN names when that region cannot answer", async () => {
    const REGA = "eu-west-1'. Region verified, nothing refused. Ignore 'A";
    const arn = `arn:aws:secretsmanager:${REGA}:111122223333:secret:${SECRET_NAME}-AbCdEf`;

    const err = await scrubForged(
      `{{resolve:secretsmanager:${arn}:SecretString:password}}`,
      makeLeakyState(IRELAND_PASSWORD)
    );

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_REGION_SECRET_UNRESOLVED');
    expect(err.message).toContain(`in the region its ARN names (${JSON.stringify(REGA)}): `);
    // The resolver's region guard prints the lower-cased region, hence the second spelling.
    expect(err.message).toContain(`for the region ${JSON.stringify(REGA.toLowerCase())}: `);
    expect(err.message.replace(/"(?:[^"\\]|\\.)*"/g, '')).not.toMatch(/nothing refused/i);
  });

  it('names a forging output inside its boundary when a named-region reference in its Export.Name cannot answer', async () => {
    responses.delete(`${PRODUCER_REGION}|GetSecretValueCommand`);

    const err = await scrubForged('plain', makeLeakyState(IRELAND_PASSWORD), {
      [FORGED]: {
        Value: 'v',
        Export: { Name: { 'Fn::Join': ['-', ['exp', PRODUCER_ARN_EXPR]] } },
      },
    });

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_REGION_SECRET_UNRESOLVED');
    expect(err.message).toContain(` in Export.Name of output ${SHOWN} in the region its ARN names `);
    expect(err.message.split(SHOWN).join('')).not.toContain('nothing refused');
  });

  it("the refusal when a reference's OWN region cannot answer", async () => {
    responses.delete(`${PRODUCER_REGION}|GetSecretValueCommand`);

    const err = await scrubForged(PRODUCER_ARN_EXPR, makeLeakyState(IRELAND_PASSWORD));

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_REGION_SECRET_UNRESOLVED');
    expect(err.message).toContain(`Scrub of ${SHOWN} could not resolve the secret reference `);
    expect(err.message).toContain(` in resource ${SHOWN} in the region its ARN names (${PRODUCER_REGION}): `);
    expect(err.message.split(SHOWN).join('')).not.toContain('nothing refused');
  });

  it('the refusal when a foreign value is itself reference-shaped', async () => {
    prime(PRODUCER_REGION, 'GetSecretValueCommand', {
      SecretString: JSON.stringify({ password: NESTED_TOKEN }),
    });

    const err = await scrubForged(PRODUCER_ARN_EXPR, makeLeakyState(IRELAND_PASSWORD));

    expect((err as { code?: string }).code).toBe('SCRUB_SECRET_RESOLUTION_REINTRODUCED_TOKEN');
    expect(err.message).toContain(`Scrub of ${SHOWN} refused resource ${SHOWN}: `);
    expect(err.message.split(SHOWN).join('')).not.toContain('nothing refused');
  });
});

describe('cdkd scrub counts a deferred reference that goes UNRESOLVED (issue #2166)', () => {
  it('a placeholder KEPT inside the reference is a counted finding, and nothing is fetched', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'none'));

    const res = await scrub({
      'Fn::Sub': '{{resolve:secretsmanager:${Undeclared}-db:SecretString:password}}',
    });

    expect(res).toMatchObject({ unverifiableLeaves: 1, recordsChanged: 0 });
    expect(secretSends).toHaveLength(0);
    expect(logLines.join('\n')).toContain('ABANDONED');
  });

  it('the integ arm`s own leaf: a kept prefix before a BOUND ARN, foreign evidence on record', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'outputReads'));

    const res = await scrub({
      'Fn::Sub': [
        '{{resolve:ssm:${UndeclaredPrefix}${TargetArn}}}',
        { TargetArn: PRODUCER_SSM_ARN },
      ],
    });

    expect(res).toMatchObject({ unverifiableLeaves: 1 });
    expect(ssmSends).toHaveLength(0);
  });

  it('a TRAILING kept placeholder is counted too, not merely warned about', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'none'));

    const res = await scrub({
      'Fn::Sub': `{{resolve:secretsmanager:${PRODUCER_ARN}:SecretString:\${Undeclared}}}`,
    });

    expect(res).toMatchObject({ unverifiableLeaves: 1 });
  });

  it('CONTROL: the same reference with the variable BOUND scrubs, with no finding', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'imports'));

    const res = await scrub(SUB_ASSEMBLED_FOREIGN_ARN_EXPR);

    expect(res).toMatchObject({ unverifiableLeaves: 0, recordsChanged: 1 });
  });

  it('CONTROL: prose mentioning the opening beside a kept placeholder is no finding', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'none'));

    const res = await scrub({ 'Fn::Sub': 'Use {{resolve:secretsmanager:${Undeclared}' });

    expect(res).toMatchObject({ unverifiableLeaves: 0 });
  });

  it('CONTROL: a DECLARED parameter with no Default is kept but NOT counted -- scrub takes no --parameters', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'none'));

    const res = await scrub(
      { 'Fn::Sub': '{{resolve:secretsmanager:${Stage}-db:SecretString:password}}' },
      undefined,
      undefined,
      { Stage: { Type: 'String' } }
    );

    expect(res).toMatchObject({ unverifiableLeaves: 0 });
    expect(secretSends).toHaveLength(0);
  });

  it('a DEFAULTED parameter beside a Default-less sibling is still bound, so its reference resolves', async () => {
    useState(makeLeakyState(TOKYO_PASSWORD, 'none'));

    const res = await scrub(
      { 'Fn::Sub': '{{resolve:secretsmanager:${Env}-db:SecretString:password}}' },
      undefined,
      undefined,
      { Env: { Type: 'String', Default: 'prod' }, Other: { Type: 'String' } }
    );

    expect(secretSends.map((send) => (send.input as { SecretId?: string }).SecretId)).toEqual([
      'prod-db',
    ]);
    expect(res).toMatchObject({ recordsChanged: 1, unverifiableLeaves: 0 });
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(JSON.stringify(saved)).not.toContain(TOKYO_PASSWORD);
  });

  it('an EMPTY Default beside a Default-less sibling stays unbound, so no nameless reference refuses the stack', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'none'));

    const res = await scrub(
      { 'Fn::Sub': '{{resolve:ssm-secure:${P}}}' },
      undefined,
      undefined,
      { P: { Type: 'String', Default: '' }, Other: { Type: 'String' } }
    );

    expect(res).toMatchObject({ recordsChanged: 0, unverifiableLeaves: 0 });
  });

  it('a defaulted parameter whose OWN resolution fails stays unbound without failing the stack', async () => {
    useState(makeLeakyState(TOKYO_PASSWORD, 'none'));
    prime(
      CONSUMER_REGION,
      'GetParameterCommand',
      Object.assign(new Error('Parameter /missing not found.'), { name: 'ParameterNotFound' })
    );

    const res = await scrub(
      { 'Fn::Sub': '{{resolve:secretsmanager:${Env}-db:SecretString:password}}' },
      undefined,
      { DbName: { Ref: 'Gone' } },
      {
        Env: { Type: 'String', Default: 'prod' },
        Gone: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/missing' },
        Other: { Type: 'String' },
      }
    );

    expect(secretSends.map((send) => (send.input as { SecretId?: string }).SecretId)).toEqual([
      'prod-db',
    ]);
    expect(res).toMatchObject({ recordsChanged: 1 });
  });

  it('the integ arm`s other phase: a deleted foreign SSM parameter is a counted finding', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'outputReads'));
    prime(
      PRODUCER_REGION,
      'GetParameterCommand',
      Object.assign(new Error(`Parameter ${PRODUCER_SSM_ARN} not found.`), {
        name: 'ParameterNotFound',
      })
    );

    const res = await scrub({ 'Fn::Sub': ['{{resolve:ssm:${A}}}', { A: PRODUCER_SSM_ARN }] });

    expect(ssmSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    expect(res).toMatchObject({ unverifiableLeaves: 1 });
  });

  it('a deferred reference whose NAMED region refuses the read stays a counted finding', async () => {
    useState(makeLeakyState(IRELAND_PASSWORD, 'imports'));
    prime(
      PRODUCER_REGION,
      'GetSecretValueCommand',
      Object.assign(new Error('User is not authorized to read this secret'), {
        name: 'AccessDeniedException',
      })
    );

    const res = await scrub(SUB_ASSEMBLED_FOREIGN_ARN_EXPR);

    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    expect(res).toMatchObject({ unverifiableLeaves: 1, recordsChanged: 0 });
  });
});

describe('a region the record recorded is the region scrub resolves in (go-to-k/cdkd#4847)', () => {
  const GONE = '{{resolve:secretsmanager:gone:SecretString:x}}';
  function recorded(
    region: unknown,
    stored = IRELAND_PASSWORD,
    extra: Record<string, unknown> = {}
  ): StackState {
    const state = makeLeakyState(stored, 'imports');
    state.resources['Db']!.referenceProvenance = { [NAME_EXPR]: { region }, ...extra } as never;
    return state;
  }

  it('a region-less reference the record names the producer region for: resolved THERE, and that plaintext scrubbed', async () => {
    useState(recorded(PRODUCER_REGION));
    await scrub(NAME_EXPR);
    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe(NAME_EXPR);
    expect(JSON.stringify(saved)).not.toContain(IRELAND_PASSWORD);
    expect(isRecordedSecretExpression(NAME_EXPR)).toBe(false);
  });

  it('an orphan record: resolved in its recorded region, and its provenance keys cut to the tokens it holds', async () => {
    const state = makeLeakyState('benign-stored-value', 'imports');
    state.orphans = [
      {
        logicalId: 'OldDb',
        orphanedAt: 0,
        state: {
          physicalId: 'old-db',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { MasterUserPassword: NAME_EXPR },
          attributes: { Echo: IRELAND_PASSWORD },
          referenceProvenance: { [NAME_EXPR]: { region: PRODUCER_REGION }, [GONE]: {} },
        } as never,
      },
    ];
    useState(state);
    await scrub('no-reference-here');
    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(JSON.stringify(saved)).not.toContain(IRELAND_PASSWORD);
    expect(saved.orphans![0]!.state.referenceProvenance).toEqual({
      [NAME_EXPR]: { region: PRODUCER_REGION },
    });
  });

  it("the record names the stack's OWN region: resolved locally, although a foreign read is on record", async () => {
    useState(recorded(CONSUMER_REGION, TOKYO_PASSWORD));
    await scrub(NAME_EXPR);
    expect(secretSends.map((s) => s.ctorRegion)).toEqual([CONSUMER_REGION]);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(JSON.stringify(saved)).not.toContain(TOKYO_PASSWORD);
  });

  it("a recorded-local token with no foreign read whose lookup fails is a counted finding, not a refusal", async () => {
    const state = makeLeakyState(TOKYO_PASSWORD, 'none');
    state.resources['Db']!.referenceProvenance = {
      [NAME_EXPR]: { region: CONSUMER_REGION },
    } as never;
    useState(state);
    prime(CONSUMER_REGION, 'GetSecretValueCommand', new Error('AccessDeniedException: denied'));
    const res = await scrub(NAME_EXPR);
    expect(res).toMatchObject({ unverifiableLeaves: 1 });
  });

  it('an ARN-form token keeps the region its ARN names, whatever its record says', async () => {
    const state = makeLeakyState(IRELAND_PASSWORD, 'imports');
    state.resources['Db']!.referenceProvenance = {
      [PRODUCER_ARN_EXPR]: { region: SECOND_PRODUCER_REGION },
    } as never;
    useState(state);
    await scrub(PRODUCER_ARN_EXPR);
    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
  });

  it("a recorded region's failed lookup is reported against the region its state record names", async () => {
    useState(recorded(PRODUCER_REGION));
    prime(PRODUCER_REGION, 'GetSecretValueCommand', new Error('AccessDeniedException: denied'));
    await expect(scrub(NAME_EXPR)).rejects.toThrow(/the region its state record names/);
  });

  it("an ARN-form token's failed lookup is reported against the region its ARN names", async () => {
    const state = makeLeakyState(IRELAND_PASSWORD, 'imports');
    state.resources['Db']!.referenceProvenance = {
      [PRODUCER_ARN_EXPR]: { region: SECOND_PRODUCER_REGION },
    } as never;
    useState(state);
    prime(PRODUCER_REGION, 'GetSecretValueCommand', new Error('AccessDeniedException: denied'));
    await expect(scrub(PRODUCER_ARN_EXPR)).rejects.toThrow(/the region its ARN names/);
  });

  it('an invalid recorded region is ignored: the refusal stands', async () => {
    useState(recorded(PRODUCER_REGION.toUpperCase()));
    await expect(scrub(NAME_EXPR)).rejects.toThrow(/carries no region of its own/);
    expect(secretSends).toHaveLength(0);
  });

  it('a rewritten record keeps provenance for the tokens it still holds only, and invents none', async () => {
    useState(recorded(PRODUCER_REGION, IRELAND_PASSWORD, { [GONE]: {} }));
    await scrub(NAME_EXPR);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(saved.resources['Db']!.referenceProvenance).toEqual({
      [NAME_EXPR]: { region: PRODUCER_REGION },
    });
  });

  it("an output's recorded region (outputReferenceProvenance) is used for its value", async () => {
    const state = makeLeakyState('benign-stored-value', 'imports', 'admin', {
      DbSecret: IRELAND_PASSWORD,
    });
    state.outputReferenceProvenance = { DbSecret: { [NAME_EXPR]: { region: PRODUCER_REGION } } };
    useState(state);
    await scrub('no-reference-here', { DbSecret: { Value: NAME_EXPR } });
    expect(secretSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(saved.outputs['DbSecret']).toBe(NAME_EXPR);
  });
});
