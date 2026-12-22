import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/**
 * Fake the SDK client classes, not `getAwsClients()`: the test must observe which region each
 * client asks.
 */

interface FakeClientConfig {
  region?: string;
}

interface FakeSend {
  ctorRegion: string | undefined;
  region: string | undefined;
  command: string;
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

      async send(command: { constructor: { name: string } }): Promise<unknown> {
        let region: string | undefined;
        try {
          region = await this.resolveRegion();
        } catch {
          region = undefined;
        }
        const name = command.constructor.name;
        sends.push({ ctorRegion: this.ctorConfig.region, region, command: name });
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
    secretSends: [] as FakeSend[],
    ssmSends: [] as FakeSend[],
    makeFakeClientClass,
  };
});

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, SecretsManagerClient: makeFakeClientClass(secretSends, 'secretsmanager') };
});

vi.mock('@aws-sdk/client-ssm', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, SSMClient: makeFakeClientClass(ssmSends, 'ssm') };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, STSClient: makeFakeClientClass([], 'sts') };
});

import { AwsClients, setAwsClients, resetAwsClients } from '../../../src/utils/aws-clients.js';
import {
  IntrinsicFunctionResolver,
  resetAccountInfoCache,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { resolveDynamicReferences } from '../../../src/deployment/intrinsic-resolver/dynamic-refs.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const CONSUMER_REGION = 'ap-northeast-1';
const PRODUCER_REGION = 'eu-west-1';

const REF_NAME = 'prod/db/cred';
const PRODUCER_ARN = `arn:aws:secretsmanager:${PRODUCER_REGION}:111122223333:secret:${REF_NAME}-AbCdEf`;
const CONSUMER_ARN = `arn:aws:secretsmanager:${CONSUMER_REGION}:111122223333:secret:${REF_NAME}-AbCdEf`;

const TOKYO_VALUE = 'tokyo-value-2134';
const IRELAND_VALUE = 'ireland-value-2134';

beforeEach(() => {
  responses.clear();
  secretSends.length = 0;
  ssmSends.length = 0;
  resetAccountInfoCache();
  responses.set(`${CONSUMER_REGION}|GetSecretValueCommand`, {
    SecretString: JSON.stringify({ password: TOKYO_VALUE }),
  });
  responses.set(`${PRODUCER_REGION}|GetSecretValueCommand`, {
    SecretString: JSON.stringify({ password: IRELAND_VALUE }),
  });
  responses.set(`${CONSUMER_REGION}|GetCallerIdentityCommand`, {
    Account: '111122223333',
    Arn: 'arn:aws:iam::111122223333:user/test',
  });
  responses.set(`${PRODUCER_REGION}|GetCallerIdentityCommand`, {
    Account: '111122223333',
    Arn: 'arn:aws:iam::111122223333:user/test',
  });
  setAwsClients(new AwsClients({ region: CONSUMER_REGION }));
});

afterEach(() => {
  resetAwsClients();
  resetAccountInfoCache();
});

const TEMPLATE = { Resources: {} } as unknown as CloudFormationTemplate;

function ctx(overrides: Partial<ResolverContext> = {}): ResolverContext {
  return { template: TEMPLATE, resources: {}, ...overrides };
}

/** No fallback to `s.region`: it can resolve from AWS_REGION and hide an unpinned client. */
function askedRegions(): Array<string | undefined> {
  return secretSends
    .filter((s) => s.command === 'GetSecretValueCommand')
    .map((s) => s.ctorRegion);
}

const SHAPES = [
  {
    key: 'literal',
    build: (arn: string): unknown => `{{resolve:secretsmanager:${arn}:SecretString:password}}`,
  },
  {
    key: 'assembled-sub',
    build: (arn: string): unknown => ({
      'Fn::Sub': [
        '{{resolve:secretsmanager:${TargetArn}:SecretString:password}}',
        { TargetArn: arn },
      ],
    }),
  },
  {
    key: 'assembled-join',
    build: (arn: string): unknown => ({
      'Fn::Join': ['', ['{{resolve:secretsmanager:', arn, ':SecretString:password}}']],
    }),
  },
] as const;

describe('the region a reference resolves in is decided AFTER assembly (issue #2134)', () => {
  describe('a FOREIGN ARN routes to the region it names, in every shape', () => {
    for (const shape of SHAPES) {
      it(`${shape.key}: resolves in the ARN's region, not the stack's`, async () => {
        const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

        const out = await resolver.resolve(shape.build(PRODUCER_ARN), ctx());

        expect(out).toBe(IRELAND_VALUE);
        expect(out).not.toBe(TOKYO_VALUE);
        expect(askedRegions()).toEqual([PRODUCER_REGION]);
      });
    }
  });

  it("logs a SHORT secret the region-pinned sibling resolved masked on the Resolved Fn::Join line (issue #3100)", async () => {
    // The secret is deliberately 2 chars, below the needle floor, so only the log twin can mask
    // it.
    responses.set(`${PRODUCER_REGION}|GetSecretValueCommand`, {
      SecretString: JSON.stringify({ password: 'x5' }),
    });
    const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
    const debug = vi.spyOn(
      (resolver as unknown as { logger: { debug: (message: string) => void } }).logger,
      'debug'
    );
    const recordedSecretValues = new Map<string, string>();

    const out = await resolver.resolve(
      {
        'Fn::Join': [
          '',
          ['port:{{resolve:secretsmanager:', PRODUCER_ARN, ':SecretString:password}}'],
        ],
      },
      ctx({ recordedSecretValues })
    );

    expect(out).toBe('port:x5');
    expect(askedRegions()).toEqual([PRODUCER_REGION]);
    expect(recordedSecretValues.has('x5')).toBe(true);
    const joinLines = debug.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith('Resolved Fn::Join: '));
    expect(joinLines).toEqual(['Resolved Fn::Join: port:***']);
  });

  it('a PUBLIC value the region-pinned sibling resolved prints on the consumer’s Join line (issue #3100)', async () => {
    responses.set(`${PRODUCER_REGION}|GetParameterCommand`, {
      Parameter: { Value: 'ireland-host', Type: 'String' },
    });
    const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
    const debug = vi.spyOn(
      (resolver as unknown as { logger: { debug: (message: string) => void } }).logger,
      'debug'
    );

    const out = await resolver.resolve(
      {
        'Fn::Join': [
          '',
          [`host:{{resolve:ssm:arn:aws:ssm:${PRODUCER_REGION}:111122223333:parameter/app/host}}`],
        ],
      },
      ctx({ recordedSecretValues: new Map<string, string>() })
    );

    expect(out).toBe('host:ireland-host');
    expect(ssmSends.map((s) => s.ctorRegion)).toEqual([PRODUCER_REGION]);
    const joinLines = debug.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith('Resolved Fn::Join: '));
    expect(joinLines).toEqual(['Resolved Fn::Join: host:ireland-host']);
  });

  it('a twin the region-pinned sibling registers is visible to the consumer’s Join (issue #3100)', async () => {
    responses.set(`${PRODUCER_REGION}|GetSecretValueCommand`, {
      SecretString: JSON.stringify({ password: 'x5' }),
    });
    const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
    const debug = vi.spyOn(
      (resolver as unknown as { logger: { debug: (message: string) => void } }).logger,
      'debug'
    );
    const recordedSecretValues = new Map<string, string>();
    const sibling = (
      resolver as unknown as {
        resolverForProducerRegion: (region: string) => IntrinsicFunctionResolver;
      }
    ).resolverForProducerRegion(PRODUCER_REGION);

    const imported = await resolveDynamicReferences(sibling,
      `port:{{resolve:secretsmanager:${PRODUCER_ARN}:SecretString:password}}`,
      ctx({ recordedSecretValues })
    );
    expect(imported).toBe('port:x5');

    await resolver.resolve(
      { 'Fn::Join': ['', ['outer:', { 'Fn::Select': [0, [imported]] }]] },
      ctx({ recordedSecretValues })
    );

    const joinLines = debug.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith('Resolved Fn::Join: '));
    expect(joinLines).toEqual(['Resolved Fn::Join: outer:port:***']);
  });

  describe("an OWN-REGION ARN stays on the stack's own resolver, in every shape", () => {
    for (const shape of SHAPES) {
      it(`${shape.key}: resolves locally`, async () => {
        const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

        const out = await resolver.resolve(shape.build(CONSUMER_ARN), ctx());

        expect(out).toBe(TOKYO_VALUE);
        expect(askedRegions()).toEqual([CONSUMER_REGION]);
      });
    }
  });

  describe('a NAME-FORM reference is refused only when the evidence says a boundary was crossed', () => {
    const NAME_FORM = `{{resolve:secretsmanager:${REF_NAME}:SecretString:password}}`;

    it('refuses when a foreign producer region is on record', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      await expect(
        resolver.resolve(NAME_FORM, ctx({ producerRegions: [PRODUCER_REGION] }))
      ).rejects.toThrow(/without a region/);

      expect(askedRegions()).toEqual([]);
    });

    it('resolves locally when the only producer region on record is the stack own', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const out = await resolver.resolve(NAME_FORM, ctx({ producerRegions: [CONSUMER_REGION] }));

      expect(out).toBe(TOKYO_VALUE);
      expect(askedRegions()).toEqual([CONSUMER_REGION]);
    });

    it('resolves locally when NO evidence is supplied -- the `cdkd deploy` shape', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const out = await resolver.resolve(NAME_FORM, ctx());

      expect(out).toBe(TOKYO_VALUE);
      expect(askedRegions()).toEqual([CONSUMER_REGION]);
    });

    it('is refused in an ASSEMBLED shape too, which the raw-leaf pre-pass could not see', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      await expect(
        resolver.resolve(
          {
            'Fn::Sub': [
              '{{resolve:secretsmanager:${TargetName}:SecretString:password}}',
              { TargetName: REF_NAME },
            ],
          },
          ctx({ producerRegions: [PRODUCER_REGION] })
        )
      ).rejects.toThrow(/without a region/);
      expect(askedRegions()).toEqual([]);
    });
  });

  describe('the delegation terminates', () => {
    it('asks the foreign region exactly once, not once per level', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);

      const out = await resolver.resolve(SHAPES[1].build(PRODUCER_ARN), ctx());

      expect(out).toBe(IRELAND_VALUE);
      expect(askedRegions()).toEqual([PRODUCER_REGION]);
    });

    it('CONTROL: a LOCAL reference appearing twice is fetched once per occurrence', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
      const expr = SHAPES[0].build(CONSUMER_ARN);

      const out = await resolver.resolve({ 'Fn::Join': ['|', [expr, expr]] }, ctx());

      expect(out).toBe(`${TOKYO_VALUE}|${TOKYO_VALUE}`);
      expect(askedRegions()).toEqual([CONSUMER_REGION, CONSUMER_REGION]);
    });

    it('delegating adds no round trips beyond what the local path costs', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
      const expr = SHAPES[0].build(PRODUCER_ARN);

      const out = await resolver.resolve({ 'Fn::Join': ['|', [expr, expr]] }, ctx());

      expect(out).toBe(`${IRELAND_VALUE}|${IRELAND_VALUE}`);
      expect(askedRegions()).toEqual([PRODUCER_REGION, PRODUCER_REGION]);
      expect(askedRegions()).not.toContain(CONSUMER_REGION);
    });
  });

  describe('the comparison path is unaffected', () => {
    it('a NAME-FORM reference with evidence is SKIPPED, not refused (placement fence)', async () => {
      // Only a name-form ref WITH evidence shows the classifier sits below the
      // `skipDynamicReferences` skip.
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
      const expr = `{{resolve:secretsmanager:${REF_NAME}:SecretString:password}}`;

      const out = await resolver.resolve(
        expr,
        ctx({ skipDynamicReferences: true, producerRegions: [PRODUCER_REGION] })
      );

      expect(out).toBe(expr);
      expect(askedRegions()).toEqual([]);
    });

    it('skips a foreign reference rather than refusing or routing it', async () => {
      const resolver = new IntrinsicFunctionResolver(CONSUMER_REGION);
      const expr = SHAPES[0].build(PRODUCER_ARN);

      const out = await resolver.resolve(
        expr,
        ctx({ skipDynamicReferences: true, producerRegions: [PRODUCER_REGION] })
      );

      expect(out).toBe(expr);
      expect(askedRegions()).toEqual([]);
    });
  });
});
