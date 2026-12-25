import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { NodeHttpHandler } from '@smithy/node-http-handler';

/**
 * Fake the leaf SDK clients, not `getAwsClients()`: tests assert the region each client is
 * constructed with.
 */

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

const { responses, secretsInstances, secretSends, ssmSends, cfnSends, makeFakeClientClass } =
  vi.hoisted(() => {
    const responses = new Map<string, unknown>();

    const makeFakeClientClass = (
      instances: { ctorConfig: FakeClientConfig }[],
      sends: FakeSend[],
      serviceLabel: string
    ): unknown =>
      class {
        readonly ctorConfig: FakeClientConfig;
        readonly config: { region: () => Promise<string> };
        private resolved?: Promise<string>;

        constructor(ctorConfig: FakeClientConfig = {}) {
          this.ctorConfig = ctorConfig;
          this.config = { region: () => this.resolveRegion() };
          instances.push(this);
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
          sends.push({ ctorRegion: this.ctorConfig.region, region, command: name, input: command.input });
          const response = responses.get(`${String(region)}|${name}`);
          if (response === undefined) {
            throw new Error(`no ${serviceLabel} response primed for ${String(region)}|${name}`);
          }
          return response;
        }
        destroy(): void {}
      };

    return {
      responses,
      secretsInstances: [] as { ctorConfig: FakeClientConfig }[],
      secretSends: [] as FakeSend[],
      ssmSends: [] as FakeSend[],
      cfnSends: [] as FakeSend[],
      makeFakeClientClass,
    };
  });

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    SecretsManagerClient: makeFakeClientClass(secretsInstances, secretSends, 'secretsmanager'),
  };
});

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    CloudFormationClient: makeFakeClientClass([], cfnSends, 'cloudformation'),
  };
});

const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const record =
    (level: string) =>
    (...args: unknown[]): void => {
      logLines.push(`${level} ${args.map(String).join(' ')}`);
    };
  const child = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    child: (): unknown => child,
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

vi.mock('@aws-sdk/client-ssm', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, SSMClient: makeFakeClientClass([], ssmSends, 'ssm') };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, STSClient: makeFakeClientClass([], [], 'sts') };
});

import { AwsClients, setAwsClients, resetAwsClients } from '../../../src/utils/aws-clients.js';
import {
  IntrinsicFunctionResolver,
  resetAccountInfoCache,
  type AbandonedResolution,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { resolveDynamicReferences } from '../../../src/deployment/intrinsic-resolver/dynamic-refs.js';
import type { ExportIndexStore } from '../../../src/state/export-index-store.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { StateImportEntry } from '../../../src/types/state.js';

const PLAIN_HANDLER = { requestHandler: expect.any(NodeHttpHandler), logger: expect.anything() };

const CONSUMER_REGION = 'ap-northeast-1';
const PRODUCER_REGION = 'eu-west-1';
const PROFILE = 'cdkd-lane-1934';

const SECRET_EXPRESSION = '{{resolve:secretsmanager:prod/db/cred:SecretString:password}}';
const PRODUCER_REGION_PASSWORD = 'ireland-password-1934';
const CONSUMER_REGION_PASSWORD = 'tokyo-password-1934';

function prime(region: string, command: string, response: unknown): void {
  responses.set(`${region}|${command}`, response);
}

function mockIndex(
  hits: Record<string, { value: unknown; producerStack: string; producerRegion: string }>
): ExportIndexStore {
  return {
    lookup: vi.fn(async (name: string) => hits[name]),
    loadCount: 1,
    patchEntry: vi.fn(async () => undefined),
  } as unknown as ExportIndexStore;
}

function mockBackend(
  stacks: Array<{ stackName: string; region: string; outputs: Record<string, unknown> }>
): S3StateBackend {
  return {
    listStacks: vi.fn(async () => stacks.map((s) => ({ stackName: s.stackName, region: s.region }))),
    getState: vi.fn(async (stackName: string, region: string) => {
      const found = stacks.find((s) => s.stackName === stackName && s.region === region);
      if (!found) return null;
      return {
        state: {
          version: 8,
          stackName: found.stackName,
          region: found.region,
          resources: {},
          outputs: found.outputs,
          lastModified: 1,
        },
        etag: 'e',
      };
    }),
  } as unknown as S3StateBackend;
}

function buildContext(overrides: Partial<ResolverContext> = {}): ResolverContext {
  return {
    template: { Resources: {} },
    resources: {},
    stackName: 'Consumer',
    ...overrides,
  };
}

describe('cross-stack reads re-resolve a REDACTED value (issue #1934)', () => {
  let savedRegion: string | undefined;

  beforeEach(() => {
    savedRegion = process.env['AWS_REGION'];
    delete process.env['AWS_REGION'];
    responses.clear();
    secretsInstances.length = 0;
    secretSends.length = 0;
    cfnSends.length = 0;
    ssmSends.length = 0;
    logLines.length = 0;
    resetAccountInfoCache();
    setAwsClients(new AwsClients({ region: CONSUMER_REGION, profile: PROFILE }));
    prime(PRODUCER_REGION, 'GetSecretValueCommand', {
      SecretString: JSON.stringify({ password: PRODUCER_REGION_PASSWORD }),
    });
    prime(CONSUMER_REGION, 'GetSecretValueCommand', {
      SecretString: JSON.stringify({ password: CONSUMER_REGION_PASSWORD }),
    });
  });

  afterEach(() => {
    resetAwsClients();
    if (savedRegion === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = savedRegion;
  });

  describe('Fn::ImportValue', () => {
    it('hands the consumer the RESOLVED secret, not the stored {{resolve:...}} token', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
      const recordedSecretValues = new Map<string, string>();

      const result = await resolver.resolve(
        { 'Fn::ImportValue': 'DbPassword' },
        buildContext({
          exportIndex: mockIndex({
            DbPassword: {
              value: SECRET_EXPRESSION,
              producerStack: 'Producer',
              producerRegion: CONSUMER_REGION,
            },
          }),
          stateBackend: mockBackend([]),
          recordedSecretValues,
          recordedImports: [] as StateImportEntry[],
        })
      );

      expect(result).toBe(CONSUMER_REGION_PASSWORD);
      expect(recordedSecretValues.get(CONSUMER_REGION_PASSWORD)).toBe(SECRET_EXPRESSION);
    });

    it('a PRODUCER output still holding `{{resolve:<plaintext>}}` is handed on as written, with or without the needle (issue #2743 known limit)', async () => {
      const leaked = `{{resolve:${CONSUMER_REGION_PASSWORD}}}`;
      for (const recordedSecretValues of [
        new Map<string, string>(),
        new Map([[CONSUMER_REGION_PASSWORD, SECRET_EXPRESSION]]),
      ]) {
        const result = await new IntrinsicFunctionResolver(CONSUMER_REGION).resolve(
          { 'Fn::ImportValue': 'Leaked' },
          buildContext({
            exportIndex: mockIndex({
              Leaked: { value: leaked, producerStack: 'Producer', producerRegion: CONSUMER_REGION },
            }),
            stateBackend: mockBackend([]),
            recordedSecretValues,
            recordedImports: [] as StateImportEntry[],
          })
        );

        expect(result).toBe(leaked);
      }
    });

    it('resolves it in the PRODUCER region, not the consumer region', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const result = await resolver.resolve(
        { 'Fn::ImportValue': 'DbPassword' },
        buildContext({
          exportIndex: mockIndex({
            DbPassword: {
              value: SECRET_EXPRESSION,
              producerStack: 'Producer',
              producerRegion: PRODUCER_REGION,
            },
          }),
          stateBackend: mockBackend([]),
        })
      );

      expect(result).toBe(PRODUCER_REGION_PASSWORD);
      expect(secretSends).toHaveLength(1);
      expect(secretSends[0]?.ctorRegion).toBe(PRODUCER_REGION);
      expect(secretsInstances).toHaveLength(1);
      expect(secretsInstances[0]?.ctorConfig).toEqual({
          ...PLAIN_HANDLER,
        region: PRODUCER_REGION,
        profile: PROFILE,
      });
    });

    for (const [label, producerRegion, expected] of [
      ['a CROSS-REGION producer', PRODUCER_REGION, PRODUCER_REGION_PASSWORD],
      ['a SAME-REGION producer', CONSUMER_REGION, CONSUMER_REGION_PASSWORD],
    ] as const) {
      it(`resolves through ${label} even with two producer regions on record`, async () => {
        const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
        const recordedSecretValues = new Map<string, string>();

        const result = await resolver.resolve(
          { 'Fn::ImportValue': 'DbPassword' },
          buildContext({
            recordedSecretValues,
            exportIndex: mockIndex({
              DbPassword: {
                value: SECRET_EXPRESSION,
                producerStack: 'Producer',
                producerRegion,
              },
            }),
            stateBackend: mockBackend([]),
            // Needs two distinct regions: a single one can never classify as `ambiguous`.
            producerRegions: [CONSUMER_REGION, PRODUCER_REGION],
          })
        );

        expect(result).toBe(expected);
        expect(recordedSecretValues.get(expected)).toBe(SECRET_EXPRESSION);
      });
    }

    it('an EMPTY producer region is UNKNOWN, so the refusal evidence is kept', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      await expect(
        resolver.resolve(
          { 'Fn::ImportValue': 'DbPassword' },
          buildContext({
            exportIndex: mockIndex({
              DbPassword: {
                value: SECRET_EXPRESSION,
                producerStack: 'Producer',
                producerRegion: '',
              },
            }),
            stateBackend: mockBackend([]),
            producerRegions: [CONSUMER_REGION, PRODUCER_REGION],
          })
        )
      ).rejects.toMatchObject({ code: 'DYNAMIC_REFERENCE_REGION_AMBIGUOUS' });
    });

    it('re-resolves on the index-MISS state.json scan path too', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const result = await resolver.resolve(
        { 'Fn::ImportValue': 'DbPassword' },
        buildContext({
          stateBackend: mockBackend([
            {
              stackName: 'Producer',
              region: PRODUCER_REGION,
              outputs: { DbPassword: SECRET_EXPRESSION },
            },
          ]),
        })
      );

      expect(result).toBe(PRODUCER_REGION_PASSWORD);
      expect(secretSends[0]?.ctorRegion).toBe(PRODUCER_REGION);
    });

    it('does not abandon a sibling KEY of a producer bag when one key cannot be fetched', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
      const abandonedResolutions: AbandonedResolution[] = [];

      const result = (await resolver.resolve(
        { 'Fn::ImportValue': 'Conn' },
        buildContext({
          abandonedResolutions,
          stateBackend: mockBackend([
            {
              stackName: 'Producer',
              region: PRODUCER_REGION,
              outputs: {
                Conn: {
                  A: '{{resolve:ssm-secure:/deleted/param}}',
                  B: SECRET_EXPRESSION,
                },
              },
            },
          ]),
        })
      )) as Record<string, unknown>;

      expect(
        result['B'],
        "the sibling key was abandoned: key 'A' could not be fetched and the producer-bag walk " +
          "stopped there, so 'B' was never resolved and its plaintext recorded no needle."
      ).toBe(PRODUCER_REGION_PASSWORD);
      expect(abandonedResolutions.length).toBeGreaterThan(0);
    });

    it('returns an ORDINARY imported value BY IDENTITY, with no lookup at all', async () => {
      // Keep `toBe` on a list: it proves the fast path returns the original reference, not a
      // rebuilt copy.
      const exported = ['arn:aws:s3:::producer-shared-bucket', 'us-east-1'];
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const result = await resolver.resolve(
        { 'Fn::ImportValue': 'BucketRef' },
        buildContext({
          exportIndex: mockIndex({
            BucketRef: {
              value: exported,
              producerStack: 'Producer',
              producerRegion: PRODUCER_REGION,
            },
          }),
          stateBackend: mockBackend([]),
        })
      );

      expect(result).toBe(exported);
      expect(secretSends).toHaveLength(0);
      expect(secretsInstances).toHaveLength(0);
    });

    it('keeps the expression on the DIFF path, fetching nothing', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const result = await resolver.resolve(
        { 'Fn::ImportValue': 'DbPassword' },
        buildContext({
          exportIndex: mockIndex({
            DbPassword: {
              value: SECRET_EXPRESSION,
              producerStack: 'Producer',
              producerRegion: PRODUCER_REGION,
            },
          }),
          stateBackend: mockBackend([]),
          skipDynamicReferences: true,
        })
      );

      expect(result).toBe(SECRET_EXPRESSION);
      expect(secretSends).toHaveLength(0);
    });

    it('returns a CloudFormation ListExports value VERBATIM', async () => {
      prime(CONSUMER_REGION, 'ListExportsCommand', {
        Exports: [{ Name: 'DbPassword', Value: SECRET_EXPRESSION, ExportingStackId: 'cfn-stack' }],
      });
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const result = await resolver.resolve(
        { 'Fn::ImportValue': 'DbPassword' },
        buildContext({ stateBackend: mockBackend([]) })
      );

      expect(result).toBe(SECRET_EXPRESSION);
      expect(cfnSends.map((s) => s.command)).toEqual(['ListExportsCommand']);
      expect(secretSends).toHaveLength(0);
    });

    it('SURFACES a failed re-resolution on the index arm instead of reporting the export missing', async () => {
      responses.delete(`${PRODUCER_REGION}|GetSecretValueCommand`);
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION, { cfnFallback: false });

      await expect(
        resolver.resolve(
          { 'Fn::ImportValue': 'DbPassword' },
          buildContext({
            exportIndex: mockIndex({
              DbPassword: {
                value: SECRET_EXPRESSION,
                producerStack: 'Producer',
                producerRegion: PRODUCER_REGION,
              },
            }),
            stateBackend: mockBackend([]),
          })
        )
      ).rejects.toThrow(/no secretsmanager response primed/);
    });

    it('SURFACES a failed re-resolution on the scan arm too', async () => {
      responses.delete(`${PRODUCER_REGION}|GetSecretValueCommand`);
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION, { cfnFallback: false });

      await expect(
        resolver.resolve(
          { 'Fn::ImportValue': 'DbPassword' },
          buildContext({
            stateBackend: mockBackend([
              {
                stackName: 'Producer',
                region: PRODUCER_REGION,
                outputs: { DbPassword: SECRET_EXPRESSION },
              },
            ]),
          })
        )
      ).rejects.toThrow(/no secretsmanager response primed/);
    });

    it('builds ONE producer-region resolver per foreign region', async () => {
      // Two different expressions, so the per-resolver value cache cannot collapse the second
      // lookup.
      const other = '{{resolve:secretsmanager:prod/api/cred:SecretString:password}}';
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
      const index = mockIndex({
        DbPassword: {
          value: SECRET_EXPRESSION,
          producerStack: 'Producer',
          producerRegion: PRODUCER_REGION,
        },
        ApiKey: { value: other, producerStack: 'Producer', producerRegion: PRODUCER_REGION },
      });
      const context = buildContext({ exportIndex: index, stateBackend: mockBackend([]) });

      await resolver.resolve({ 'Fn::ImportValue': 'DbPassword' }, context);
      await resolver.resolve({ 'Fn::ImportValue': 'ApiKey' }, context);

      expect(secretSends).toHaveLength(2);
      expect(secretsInstances).toHaveLength(1);
    });
  });

  describe('Fn::GetStackOutput (the sibling read path)', () => {
    it('re-resolves the producer output in the region the reference names', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION, { cfnFallback: false });
      const recordedSecretValues = new Map<string, string>();

      const result = await resolver.resolve(
        {
          'Fn::GetStackOutput': {
            StackName: 'Producer',
            OutputName: 'DbPassword',
            Region: PRODUCER_REGION,
          },
        },
        buildContext({
          stateBackend: mockBackend([
            {
              stackName: 'Producer',
              region: PRODUCER_REGION,
              outputs: { DbPassword: SECRET_EXPRESSION },
            },
          ]),
          recordedSecretValues,
        })
      );

      expect(result).toBe(PRODUCER_REGION_PASSWORD);
      expect(recordedSecretValues.get(PRODUCER_REGION_PASSWORD)).toBe(SECRET_EXPRESSION);
      expect(secretSends[0]?.ctorRegion).toBe(PRODUCER_REGION);
    });

    it('leaves an ORDINARY output untouched, with no lookup', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION, { cfnFallback: false });

      const result = await resolver.resolve(
        {
          'Fn::GetStackOutput': {
            StackName: 'Producer',
            OutputName: 'ApiUrl',
            Region: PRODUCER_REGION,
          },
        },
        buildContext({
          stateBackend: mockBackend([
            {
              stackName: 'Producer',
              region: PRODUCER_REGION,
              outputs: { ApiUrl: 'https://api.example.com' },
            },
          ]),
        })
      );

      expect(result).toBe('https://api.example.com');
      expect(secretSends).toHaveLength(0);
    });

    it('returns a CloudFormation DescribeStacks output VERBATIM', async () => {
      prime(PRODUCER_REGION, 'DescribeStacksCommand', {
        Stacks: [{ Outputs: [{ OutputKey: 'DbPassword', OutputValue: SECRET_EXPRESSION }] }],
      });
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const result = await resolver.resolve(
        {
          'Fn::GetStackOutput': {
            StackName: 'CfnProducer',
            OutputName: 'DbPassword',
            Region: PRODUCER_REGION,
          },
        },
        buildContext({ stateBackend: mockBackend([]) })
      );

      expect(result).toBe(SECRET_EXPRESSION);
      expect(cfnSends.map((s) => s.command)).toEqual(['DescribeStacksCommand']);
      expect(secretSends).toHaveLength(0);
    });
  });

  describe('the value walk', () => {
    it('descends a LIST-valued output, which state.outputs deliberately keeps as an array', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const result = await resolver.resolve(
        { 'Fn::ImportValue': 'Creds' },
        buildContext({
          exportIndex: mockIndex({
            Creds: {
              value: ['static-user', SECRET_EXPRESSION],
              producerStack: 'Producer',
              producerRegion: PRODUCER_REGION,
            },
          }),
          stateBackend: mockBackend([]),
        })
      );

      expect(result).toEqual(['static-user', PRODUCER_REGION_PASSWORD]);
    });

    it('resolves a token EMBEDDED in surrounding text', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const result = await resolver.resolve(
        { 'Fn::ImportValue': 'DbUrl' },
        buildContext({
          exportIndex: mockIndex({
            DbUrl: {
              value: `postgres://admin:${SECRET_EXPRESSION}@db.example.com:5432/app`,
              producerStack: 'Producer',
              producerRegion: PRODUCER_REGION,
            },
          }),
          stateBackend: mockBackend([]),
        })
      );

      expect(result).toBe(
        `postgres://admin:${PRODUCER_REGION_PASSWORD}@db.example.com:5432/app`
      );
    });

    it('descends an OBJECT-valued output', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const result = await resolver.resolve(
        { 'Fn::ImportValue': 'DbCreds' },
        buildContext({
          exportIndex: mockIndex({
            DbCreds: {
              value: { user: 'admin', password: SECRET_EXPRESSION },
              producerStack: 'Producer',
              producerRegion: PRODUCER_REGION,
            },
          }),
          stateBackend: mockBackend([]),
        })
      );

      expect(result).toEqual({ user: 'admin', password: PRODUCER_REGION_PASSWORD });
    });

    it('keeps an own `__proto__` key as DATA, without touching the prototype', async () => {
      // Use `JSON.parse`, not a literal: it makes `__proto__` an ordinary own property.
      const exported = JSON.parse(
        `{"__proto__": ${JSON.stringify(SECRET_EXPRESSION)}, "user": "admin"}`
      ) as Record<string, unknown>;
      expect(Object.getOwnPropertyNames(exported)).toContain('__proto__');

      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
      const result = (await resolver.resolve(
        { 'Fn::ImportValue': 'Weird' },
        buildContext({
          exportIndex: mockIndex({
            Weird: { value: exported, producerStack: 'Producer', producerRegion: PRODUCER_REGION },
          }),
          stateBackend: mockBackend([]),
        })
      )) as Record<string, unknown>;

      expect(Object.getOwnPropertyNames(result)).toContain('__proto__');
      expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toBe(
        PRODUCER_REGION_PASSWORD
      );
      expect(Object.getPrototypeOf(result)).not.toBe(String.prototype);
      expect(result['user']).toBe('admin');
    });
  });

  describe('the log lines stay non-disclosing', () => {
    it('prints the EXPRESSION, never the plaintext, for Fn::ImportValue', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const result = await resolver.resolve(
        { 'Fn::ImportValue': 'DbPassword' },
        buildContext({
          exportIndex: mockIndex({
            DbPassword: {
              value: SECRET_EXPRESSION,
              producerStack: 'Producer',
              producerRegion: PRODUCER_REGION,
            },
          }),
          stateBackend: mockBackend([]),
        })
      );

      expect(result).toBe(PRODUCER_REGION_PASSWORD);
      const line = logLines.find((l) => l.includes('Resolved Fn::ImportValue: DbPassword'));
      expect(line).toBeDefined();
      expect(line).toContain('from index: Producer');
      expect(line).toContain('redacted dynamic reference');
      expect(logLines.join('\n')).not.toContain(PRODUCER_REGION_PASSWORD);
      expect(logLines.join('\n')).not.toContain(SECRET_EXPRESSION);
    });

    it('prints the EXPRESSION, never the plaintext, for Fn::GetStackOutput', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION, { cfnFallback: false });

      const result = await resolver.resolve(
        {
          'Fn::GetStackOutput': {
            StackName: 'Producer',
            OutputName: 'DbPassword',
            Region: PRODUCER_REGION,
          },
        },
        buildContext({
          stateBackend: mockBackend([
            {
              stackName: 'Producer',
              region: PRODUCER_REGION,
              outputs: { DbPassword: SECRET_EXPRESSION },
            },
          ]),
        })
      );

      expect(result).toBe(PRODUCER_REGION_PASSWORD);
      const line = logLines.find((l) => l.includes('Resolved Fn::GetStackOutput'));
      expect(line).toBeDefined();
      expect(line).toContain('OutputName=DbPassword');
      expect(line).toContain('redacted dynamic reference');
      expect(logLines.join('\n')).not.toContain(PRODUCER_REGION_PASSWORD);
      expect(logLines.join('\n')).not.toContain(SECRET_EXPRESSION);
    });

    it("masks the re-resolution's own ORIGIN line, which embeds the resolved export name", async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION, { cfnFallback: false });
      const recordedSecretValues = new Map<string, string>();

      const result = await resolver.resolve(
        { 'Fn::ImportValue': SECRET_EXPRESSION },
        buildContext({
          recordedSecretValues,
          stateBackend: mockBackend([
            {
              stackName: 'Producer',
              region: PRODUCER_REGION,
              outputs: { [CONSUMER_REGION_PASSWORD]: SECRET_EXPRESSION },
            },
          ]),
        })
      );

      expect(result).toBe(PRODUCER_REGION_PASSWORD);
      expect(recordedSecretValues.get(CONSUMER_REGION_PASSWORD)).toBe(SECRET_EXPRESSION);
      const line = logLines.find((l) => l.includes('Re-resolving dynamic reference(s) in'));
      expect(line).toBeDefined();
      expect(line).toContain("Fn::ImportValue '");
      expect(line).toContain('producer Producer');
      expect(line).toContain('***');
      expect(logLines.join('\n')).not.toContain(CONSUMER_REGION_PASSWORD);
    });

    it('masks the DescribeStacks-fallback failure, which names the resolved stack name', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
      const recordedSecretValues = new Map<string, string>();

      // CloudFormation is left unprimed so `DescribeStacks` fails with a non-ValidationError.
      const err = await resolver
        .resolve(
          {
            'Fn::GetStackOutput': { StackName: SECRET_EXPRESSION, OutputName: 'DbPassword' },
          },
          buildContext({ recordedSecretValues, stateBackend: mockBackend([]) })
        )
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect(recordedSecretValues.get(CONSUMER_REGION_PASSWORD)).toBe(SECRET_EXPRESSION);
      const warned = logLines.filter((l) => l.startsWith('warn')).join('\n');
      expect(warned).toContain('DescribeStacks fallback failed for stack');
      expect(warned).toContain('***');
      expect(warned).toContain('cloudformation:DescribeStacks');
      expect(logLines.join('\n')).not.toContain(CONSUMER_REGION_PASSWORD);
    });
  });

  describe("the `Available outputs` enumeration is bounded (issue #2133 review)", () => {
    const LEAKED_KEY = 'leaked-export-key-plaintext-2133';

    it('masks a key the caller recorded as a secret, and still names the others', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION, { cfnFallback: false });

      const err = (await resolver
        .resolve(
          {
            'Fn::GetStackOutput': {
              StackName: 'Producer',
              OutputName: 'Missing',
              Region: PRODUCER_REGION,
            },
          },
          buildContext({
            recordedSecretValues: new Map([[LEAKED_KEY, SECRET_EXPRESSION]]),
            stateBackend: mockBackend([
              {
                stackName: 'Producer',
                region: PRODUCER_REGION,
                outputs: { [LEAKED_KEY]: 'v', Other: 'y' },
              },
            ]),
          })
        )
        .catch((e: unknown) => e)) as Error;

      expect(err.message).toContain('Available outputs:');
      expect(err.message).toContain('Other');
      expect(err.message).toContain('***');
      expect(err.message).not.toContain(LEAKED_KEY);
    });

    it('caps the list, so one error cannot dump a producer key space', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION, { cfnFallback: false });
      const outputs: Record<string, unknown> = {};
      for (let i = 0; i < 14; i++) outputs[`Out${i}`] = 'v';

      const err = (await resolver
        .resolve(
          {
            'Fn::GetStackOutput': {
              StackName: 'Producer',
              OutputName: 'Missing',
              Region: PRODUCER_REGION,
            },
          },
          buildContext({
            stateBackend: mockBackend([
              { stackName: 'Producer', region: PRODUCER_REGION, outputs },
            ]),
          })
        )
        .catch((e: unknown) => e)) as Error;

      expect(err.message).toContain('Out0');
      expect(err.message).toContain('Out9');
      expect(err.message).not.toContain('Out10');
      expect(err.message).toContain('(+4 more)');
    });
  });

  describe('the producer-region resolver', () => {
    it('binds a producer region even when the consumer resolver was given NONE', async () => {
      // `AWS_REGION` must be the PRODUCER region, or a comparison against `resolverRegion` also
      // passes.
      process.env['AWS_REGION'] = PRODUCER_REGION;
      const resolver = new IntrinsicFunctionResolver();

      const result = await resolver.resolve(
        { 'Fn::ImportValue': 'DbPassword' },
        buildContext({
          exportIndex: mockIndex({
            DbPassword: {
              value: SECRET_EXPRESSION,
              producerStack: 'Producer',
              producerRegion: PRODUCER_REGION,
            },
          }),
          stateBackend: mockBackend([]),
        })
      );

      expect(result).toBe(PRODUCER_REGION_PASSWORD);
      expect(secretsInstances).toHaveLength(1);
      expect(secretsInstances[0]?.ctorConfig.region).toBe(PRODUCER_REGION);
    });

    it('does NOT pin the producer region verdict into the process-global store', async () => {
      const ssmExpression = '{{resolve:ssm:/shared/db/password}}';
      prime(PRODUCER_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'ireland-secret', Type: 'SecureString' },
      });
      prime(CONSUMER_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'tokyo-public-config', Type: 'String' },
      });

      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
      const context = buildContext({
        exportIndex: mockIndex({
          Shared: {
            value: ssmExpression,
            producerStack: 'Producer',
            producerRegion: PRODUCER_REGION,
          },
        }),
        stateBackend: mockBackend([]),
      });

      await expect(
        resolver.resolve({ 'Fn::ImportValue': 'Shared' }, context)
      ).resolves.toBe('ireland-secret');

      const diffResult = await resolveDynamicReferences(resolver, ssmExpression, {
        ...context,
        skipDynamicReferences: true,
      });

      expect(diffResult).toBe('tokyo-public-config');
      expect(ssmSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION, CONSUMER_REGION]);
    });
  });
});
