import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-apigatewayv2', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    ApiGatewayV2Client: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

const warned: string[] = [];

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((message: string) => {
      warned.push(message);
    }),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { ApiGatewayV2Provider } from '../../../src/provisioning/providers/apigatewayv2-provider.js';
import {
  createSecretMasker,
  SECRET_MASK,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';

const SECRET_PLAINTEXT = 'issue1997-apigwv2-source-plaintext';
const SECRET_EXPR = '{{resolve:secretsmanager:apigw/src:SecretString:v::}}';

function secretBag(): RecordedSecretValues {
  return new Map([[SECRET_PLAINTEXT, SECRET_EXPR]]);
}

/** A non-string `Destination` is what makes the entry undeliverable and reaches the warning. */
function undeliverable(destination: unknown, source: unknown): Record<string, unknown> {
  return { '500': { ResponseParameters: [{ Destination: destination, Source: source }] } };
}

const log = (): string => warned.join('\n');

describe('ApiGatewayV2Provider - resolved secrets in the ResponseParameters warning (issue #1997)', () => {
  let provider: ApiGatewayV2Provider;

  beforeEach(() => {
    vi.clearAllMocks();
    warned.length = 0;
    provider = new ApiGatewayV2Provider();
    mockSend.mockResolvedValue({ IntegrationId: 'issue1997int' });
  });

  const CREATE_PROPS = (rp: Record<string, unknown>): Record<string, unknown> => ({
    ApiId: 'issue1997api',
    IntegrationType: 'HTTP_PROXY',
    IntegrationUri: 'https://example.com',
    ResponseParameters: rp,
  });

  describe('create', () => {
    it('masks a resolved secret in the Source half of the warning', async () => {
      await provider.create(
        'MyIntegration',
        'AWS::ApiGatewayV2::Integration',
        CREATE_PROPS(undeliverable({ Ref: 'NotAString' }, SECRET_PLAINTEXT)),
        { maskSecrets: createSecretMasker(secretBag()) }
      );

      expect(log()).toContain('cdkd cannot deliver');
      expect(log()).not.toContain(SECRET_PLAINTEXT);
      expect(log()).toContain(SECRET_MASK);
    });

    it('masks a resolved secret in the Destination half of the warning', async () => {
      await provider.create(
        'MyIntegration',
        'AWS::ApiGatewayV2::Integration',
        CREATE_PROPS(undeliverable({ Ref: SECRET_PLAINTEXT }, undefined)),
        { maskSecrets: createSecretMasker(secretBag()) }
      );

      expect(log()).toContain('cdkd cannot deliver');
      expect(log()).not.toContain(SECRET_PLAINTEXT);
      expect(log()).toContain(SECRET_MASK);
    });

    it('masks a secret NESTED inside a non-string Destination', async () => {
      const NESTED = 'issue1997-apigwv2-nested-plaintext';
      const bag: RecordedSecretValues = new Map([
        [NESTED, '{{resolve:secretsmanager:apigw/nested:SecretString:v::}}'],
      ]);

      await provider.create(
        'MyIntegration',
        'AWS::ApiGatewayV2::Integration',
        CREATE_PROPS(undeliverable({ Ref: NESTED }, 'x')),
        { maskSecrets: createSecretMasker(bag) }
      );

      expect(log()).toContain('cdkd cannot deliver');
      expect(log()).not.toContain(NESTED);
      expect(log()).toContain(SECRET_MASK);
    });

    it('masks a NESTED secret that JSON escaping would otherwise hide', async () => {
      const NESTED_ESCAPED = 'a"b-issue1997-apigwv2-nested';
      const bag: RecordedSecretValues = new Map([
        [NESTED_ESCAPED, '{{resolve:secretsmanager:apigw/nesteddoc:SecretString:v::}}'],
      ]);

      await provider.create(
        'MyIntegration',
        'AWS::ApiGatewayV2::Integration',
        CREATE_PROPS(undeliverable({ Ref: NESTED_ESCAPED }, 'x')),
        { maskSecrets: createSecretMasker(bag) }
      );

      expect(log()).toContain('cdkd cannot deliver');
      expect(log()).not.toContain(NESTED_ESCAPED);
      expect(log()).not.toContain(JSON.stringify(NESTED_ESCAPED).slice(1, -1));
      expect(log()).toContain(SECRET_MASK);
    });

    it('masks a SHORT secret nested inside a non-string Destination', async () => {
      const SHORT = 'zq7';
      const bag: RecordedSecretValues = new Map([
        [SHORT, '{{resolve:secretsmanager:apigw/nestedpin:SecretString:v::}}'],
      ]);

      await provider.create(
        'MyIntegration',
        'AWS::ApiGatewayV2::Integration',
        CREATE_PROPS(undeliverable({ Ref: SHORT }, 'x')),
        { maskSecrets: createSecretMasker(bag) }
      );

      expect(log()).toContain('cdkd cannot deliver');
      expect(log()).not.toContain(`"${SHORT}"`);
      expect(log()).toContain(`"${SECRET_MASK}"`);
    });

    it('masks a 3-character status-code key, which the sink cannot reach', async () => {
      const SHORT_CODE = '503';
      const bag: RecordedSecretValues = new Map([
        [SHORT_CODE, '{{resolve:secretsmanager:apigw/code:SecretString:v::}}'],
      ]);

      await provider.create(
        'MyIntegration',
        'AWS::ApiGatewayV2::Integration',
        CREATE_PROPS({
          [SHORT_CODE]: { ResponseParameters: [{ Destination: 42, Source: 'x' }] },
        }),
        { maskSecrets: createSecretMasker(bag) }
      );

      expect(log()).toContain('cdkd cannot deliver');
      // Asserted in its quoted position so three digits cannot match elsewhere in the line.
      expect(log()).not.toContain(`ResponseParameters['${SHORT_CODE}']`);
      expect(log()).toContain(`ResponseParameters['${SECRET_MASK}']`);
    });

    it('masks a resolved secret in the status-code key', async () => {
      await provider.create(
        'MyIntegration',
        'AWS::ApiGatewayV2::Integration',
        CREATE_PROPS({
          [SECRET_PLAINTEXT]: { ResponseParameters: [{ Destination: 42, Source: 'x' }] },
        }),
        { maskSecrets: createSecretMasker(secretBag()) }
      );

      expect(log()).toContain('cdkd cannot deliver');
      expect(log()).not.toContain(SECRET_PLAINTEXT);
      expect(log()).toContain(SECRET_MASK);
    });

    it('masks a secret that JSON escaping would otherwise hide', async () => {
      const ESCAPED = 'a"b-issue1997-apigwv2-escaped';
      const bag: RecordedSecretValues = new Map([
        [ESCAPED, '{{resolve:secretsmanager:apigw/doc:SecretString:v::}}'],
      ]);

      await provider.create(
        'MyIntegration',
        'AWS::ApiGatewayV2::Integration',
        CREATE_PROPS(undeliverable({ Ref: 'NotAString' }, ESCAPED)),
        { maskSecrets: createSecretMasker(bag) }
      );

      expect(log()).toContain('cdkd cannot deliver');
      expect(log()).not.toContain(ESCAPED);
      expect(log()).not.toContain(JSON.stringify(ESCAPED).slice(1, -1));
      expect(log()).toContain(SECRET_MASK);
    });

    it('masks a SHORT secret, which only the value-level pass can reach', async () => {
      const SHORT = 'zq7';
      const bag: RecordedSecretValues = new Map([
        [SHORT, '{{resolve:secretsmanager:apigw/pin:SecretString:v::}}'],
      ]);

      await provider.create(
        'MyIntegration',
        'AWS::ApiGatewayV2::Integration',
        CREATE_PROPS(undeliverable({ Ref: 'NotAString' }, SHORT)),
        { maskSecrets: createSecretMasker(bag) }
      );

      expect(log()).toContain('cdkd cannot deliver');
      // Asserted quoted so three characters cannot match inside another word.
      expect(log()).not.toContain(`"${SHORT}"`);
      expect(log()).toContain(`"${SECRET_MASK}"`);
    });

    it('masks a NUMERIC secret through the sink, which the scalar mask declines', async () => {
      const NUMERIC = '40399';
      const bag: RecordedSecretValues = new Map([
        [NUMERIC, '{{resolve:secretsmanager:apigw/num:SecretString:v::}}'],
      ]);

      await provider.create(
        'MyIntegration',
        'AWS::ApiGatewayV2::Integration',
        CREATE_PROPS(undeliverable({ Ref: 'NotAString' }, Number(NUMERIC))),
        { maskSecrets: createSecretMasker(bag) }
      );

      expect(log()).toContain('cdkd cannot deliver');
      expect(log()).not.toContain(NUMERIC);
      expect(log()).toContain(SECRET_MASK);
    });

    it('leaves the warning unmasked when the caller passes no context', async () => {
      await provider.create(
        'MyIntegration',
        'AWS::ApiGatewayV2::Integration',
        CREATE_PROPS(undeliverable({ Ref: 'NotAString' }, SECRET_PLAINTEXT))
      );

      expect(log()).toContain('cdkd cannot deliver');
      expect(log()).toContain(SECRET_PLAINTEXT);
      expect(log()).not.toContain(SECRET_MASK);
    });

    it('does not mangle a non-secret value when a masker IS supplied', async () => {
      await provider.create(
        'MyIntegration',
        'AWS::ApiGatewayV2::Integration',
        CREATE_PROPS(undeliverable({ Ref: 'NotAString' }, 'plain-public-value')),
        { maskSecrets: createSecretMasker(secretBag()) }
      );

      expect(log()).toContain('"plain-public-value"');
      expect(log()).not.toContain(SECRET_MASK);
    });

    it('does not throw for a context that carries no masker', async () => {
      await expect(
        provider.create(
          'MyIntegration',
          'AWS::ApiGatewayV2::Integration',
          CREATE_PROPS(undeliverable({ Ref: 'NotAString' }, SECRET_PLAINTEXT)),
          { replayingState: true }
        )
      ).resolves.toBeDefined();
      expect(log()).toContain('cdkd cannot deliver');
    });
  });

  describe('update', () => {
    it('masks a resolved secret in the Source half of the warning', async () => {
      await provider.update(
        'MyIntegration',
        'issue1997int',
        'AWS::ApiGatewayV2::Integration',
        { ApiId: 'issue1997api', ResponseParameters: undeliverable({ Ref: 'X' }, SECRET_PLAINTEXT) },
        { ApiId: 'issue1997api' },
        { maskSecrets: createSecretMasker(secretBag()) }
      );

      expect(log()).toContain('cdkd cannot deliver');
      expect(log()).not.toContain(SECRET_PLAINTEXT);
      expect(log()).toContain(SECRET_MASK);
    });

    it('leaves the warning unmasked when the caller passes no context', async () => {
      await provider.update(
        'MyIntegration',
        'issue1997int',
        'AWS::ApiGatewayV2::Integration',
        { ApiId: 'issue1997api', ResponseParameters: undeliverable({ Ref: 'X' }, SECRET_PLAINTEXT) },
        { ApiId: 'issue1997api' }
      );

      expect(log()).toContain('cdkd cannot deliver');
      expect(log()).toContain(SECRET_PLAINTEXT);
    });
  });
});
