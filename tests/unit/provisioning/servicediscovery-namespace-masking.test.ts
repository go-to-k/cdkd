import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreatePrivateDnsNamespaceCommand,
  CreateHttpNamespaceCommand,
  CreatePublicDnsNamespaceCommand,
  UpdatePrivateDnsNamespaceCommand,
  UpdateHttpNamespaceCommand,
  UpdatePublicDnsNamespaceCommand,
  UpdateServiceCommand,
  GetOperationCommand,
  TagResourceCommand,
} from '@aws-sdk/client-servicediscovery';
import {
  MIN_NEEDLE_LENGTH,
  SECRET_MASK,
  createSecretMasker,
} from '../../../src/deployment/secret-redaction.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { VERBOSE_POINTER } from '../../../src/utils/aws-failure-text.js';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-servicediscovery', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-servicediscovery')>(
    '@aws-sdk/client-servicediscovery'
  );
  return {
    ...actual,
    ServiceDiscoveryClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const logger: Record<string, unknown> = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  logger['child'] = () => logger;
  return { getLogger: () => logger };
});

import { getLogger } from '../../../src/utils/logger.js';
import { ServiceDiscoveryProvider } from '../../../src/provisioning/providers/servicediscovery-provider.js';

const logger = getLogger() as unknown as {
  debug: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
};

const PRIVATE_DNS = 'AWS::ServiceDiscovery::PrivateDnsNamespace';
const HTTP_NS = 'AWS::ServiceDiscovery::HttpNamespace';
const PUBLIC_DNS = 'AWS::ServiceDiscovery::PublicDnsNamespace';
const SERVICE = 'AWS::ServiceDiscovery::Service';

/** Must stay a JSON document: a scalar cannot tell mask-then-stringify from stringify-then-mask. */
const SECRET_PLAINTEXT = '{"user":"cloudmap-ns-2063","pass":"q\\x2fz#3a9d"}';
const SECRET_EXPR = '{{resolve:secretsmanager:cloudmap-ns-2063:SecretString:doc::}}';

const maskSecrets = createSecretMasker(new Map([[SECRET_PLAINTEXT, SECRET_EXPR]]));

function awsRejection(): Error {
  const err = new Error(`InvalidInput: namespace description ${SECRET_PLAINTEXT} is not permitted`);
  err.name = 'InvalidInput';
  (err as unknown as Record<string, unknown>)['$metadata'] = {
    httpStatusCode: 400,
    requestId: 'req-sd-ns-2063',
  };
  return err;
}

function failedOperation(errorMessage?: string): Record<string, unknown> {
  return {
    Operation: {
      Status: 'FAIL',
      ErrorMessage: errorMessage ?? `InvalidInput: value ${SECRET_PLAINTEXT} was rejected`,
    },
  };
}

function payloadHasSecretLeaf(value: unknown): boolean {
  if (typeof value === 'string') return value === SECRET_PLAINTEXT;
  if (Array.isArray(value)) return value.some(payloadHasSecretLeaf);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(payloadHasSecretLeaf);
  }
  return false;
}

/**
 * Walk the leaves: JSON.stringify escapes the secret's quotes, so a substring search on it would
 * miss.
 */
function expectPayloadCarriedThePlaintext(cls: abstract new (...args: never[]) => object): void {
  const call = mockSend.mock.calls.find((c) => c[0] instanceof cls);
  expect(call).toBeDefined();
  expect(payloadHasSecretLeaf((call![0] as { input: unknown }).input)).toBe(true);
}

function debugLine(prefix: string): string {
  const line = logger.debug.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith(prefix));
  expect(line).toBeDefined();
  return line!;
}

function loggedLines(): string {
  return [...logger.debug.mock.calls, ...logger.warn.mock.calls]
    .map((c) => String(c[0]))
    .join('\n');
}

async function captureThrow(fn: () => Promise<unknown>): Promise<ProvisioningError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ProvisioningError);
    return error as ProvisioningError;
  }
  throw new Error('expected the provider call to reject, but it resolved');
}

function primeSubmitRejection(cls: abstract new (...args: never[]) => object): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof cls) return Promise.reject(awsRejection());
    return Promise.resolve({});
  });
}

function primeOperationFailure(errorMessage?: string): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof GetOperationCommand)
      return Promise.resolve(failedOperation(errorMessage));
    return Promise.resolve({ OperationId: 'op-1' });
  });
}

const NAMESPACE_CREATE_ARMS = [
  {
    label: 'PrivateDnsNamespace',
    submit: CreatePrivateDnsNamespaceCommand,
    type: PRIVATE_DNS,
    props: { Name: 'ns.local', Vpc: 'vpc-1', Description: SECRET_PLAINTEXT },
    sentence: 'Failed to create private DNS namespace Ns',
  },
  {
    label: 'HttpNamespace',
    submit: CreateHttpNamespaceCommand,
    type: HTTP_NS,
    props: { Name: 'ns-http', Description: SECRET_PLAINTEXT },
    sentence: 'Failed to create HTTP namespace Ns',
  },
  {
    label: 'PublicDnsNamespace',
    submit: CreatePublicDnsNamespaceCommand,
    type: PUBLIC_DNS,
    props: { Name: 'ns.example.com', Description: SECRET_PLAINTEXT },
    sentence: 'Failed to create public DNS namespace Ns',
  },
] as const;

const NAMESPACE_UPDATE_ARMS = [
  {
    label: 'PrivateDnsNamespace',
    submit: UpdatePrivateDnsNamespaceCommand,
    type: PRIVATE_DNS,
    sentence: 'Failed to update private DNS namespace Ns',
  },
  {
    label: 'HttpNamespace',
    submit: UpdateHttpNamespaceCommand,
    type: HTTP_NS,
    sentence: 'Failed to update HTTP namespace Ns',
  },
  {
    label: 'PublicDnsNamespace',
    submit: UpdatePublicDnsNamespaceCommand,
    type: PUBLIC_DNS,
    sentence: 'Failed to update public DNS namespace Ns',
  },
] as const;

describe('ServiceDiscoveryProvider namespace secret masking (#2063)', () => {
  let provider: ServiceDiscoveryProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ServiceDiscoveryProvider();
  });

  describe('create arms — thrown ProvisioningError from the arm`s own catch', () => {
    for (const arm of NAMESPACE_CREATE_ARMS) {
      it(`masks the AWS message on ${arm.label}`, async () => {
        primeSubmitRejection(arm.submit);

        const thrown = await captureThrow(() =>
          provider.create('Ns', arm.type, arm.props, { maskSecrets })
        );

        expectPayloadCarriedThePlaintext(arm.submit);

        expect(thrown.message).toBe(`${arm.sentence}: InvalidInput. ${VERBOSE_POINTER}`);
        const line = debugLine(`${arm.sentence}: InvalidInput: `);
        expect(line).toContain(SECRET_MASK);
        expect(line).not.toContain(SECRET_PLAINTEXT);
      });

      it(`leaves ${arm.label} untouched when the caller threads no masker`, async () => {
        primeSubmitRejection(arm.submit);

        const thrown = await captureThrow(() => provider.create('Ns', arm.type, arm.props));

        expect(thrown.message).toBe(`${arm.sentence}: InvalidInput. ${VERBOSE_POINTER}`);
        expect(debugLine(`${arm.sentence}: InvalidInput: `)).toContain(SECRET_PLAINTEXT);
      });
    }
  });

  describe('update arms — thrown ProvisioningError from the arm`s own catch', () => {
    for (const arm of NAMESPACE_UPDATE_ARMS) {
      it(`masks the AWS message on ${arm.label}`, async () => {
        primeSubmitRejection(arm.submit);

        const thrown = await captureThrow(() =>
          provider.update(
            'Ns',
            'ns-abc',
            arm.type,
            { Description: SECRET_PLAINTEXT },
            { Description: 'old' },
            { maskSecrets }
          )
        );

        expectPayloadCarriedThePlaintext(arm.submit);

        expect(thrown.message).toBe(`${arm.sentence}: InvalidInput. ${VERBOSE_POINTER}`);
        const line = debugLine(`${arm.sentence}: InvalidInput: `);
        expect(line).toContain(SECRET_MASK);
        expect(line).not.toContain(SECRET_PLAINTEXT);
      });

      it(`leaves ${arm.label} untouched when the caller threads no masker`, async () => {
        primeSubmitRejection(arm.submit);

        const thrown = await captureThrow(() =>
          provider.update(
            'Ns',
            'ns-abc',
            arm.type,
            { Description: SECRET_PLAINTEXT },
            { Description: 'old' }
          )
        );

        expect(thrown.message).toBe(`${arm.sentence}: InvalidInput. ${VERBOSE_POINTER}`);
        expect(debugLine(`${arm.sentence}: InvalidInput: `)).toContain(SECRET_PLAINTEXT);
      });
    }

    it('masks a TagResource rejection carrying a resolved tag value', async () => {
      mockSend.mockImplementation((command: unknown) => {
        if (command instanceof TagResourceCommand) return Promise.reject(awsRejection());
        if (command instanceof GetOperationCommand) {
          return Promise.resolve({ Operation: { Status: 'SUCCESS', Targets: { NAMESPACE: 'ns' } } });
        }
        return Promise.resolve({ OperationId: 'op-1', Namespace: { Arn: 'arn:ns' } });
      });

      const thrown = await captureThrow(() =>
        provider.update(
          'Ns',
          'ns-abc',
          HTTP_NS,
          { Tags: [{ Key: 'owner', Value: SECRET_PLAINTEXT }] },
          {},
          { maskSecrets }
        )
      );

      expectPayloadCarriedThePlaintext(TagResourceCommand);

      expect(thrown.message).toBe(
        `Failed to update HTTP namespace Ns: InvalidInput. ${VERBOSE_POINTER}`
      );
      const line = debugLine('Failed to update HTTP namespace Ns: InvalidInput: ');
      expect(line).toContain(SECRET_MASK);
      expect(line).not.toContain(SECRET_PLAINTEXT);
    });
  });

  describe('pollOperation — the operation`s own ErrorMessage', () => {
    const OPERATION_ARMS = [
      { label: 'create PrivateDnsNamespace', run: (ctx?: object) =>
          provider.create('Ns', PRIVATE_DNS, { Name: 'ns.local', Vpc: 'vpc-1' }, ctx) },
      { label: 'create HttpNamespace', run: (ctx?: object) =>
          provider.create('Ns', HTTP_NS, { Name: 'ns-http' }, ctx) },
      { label: 'create PublicDnsNamespace', run: (ctx?: object) =>
          provider.create('Ns', PUBLIC_DNS, { Name: 'ns.example.com' }, ctx) },
      { label: 'update PrivateDnsNamespace', run: (ctx?: object) =>
          provider.update('Ns', 'ns-abc', PRIVATE_DNS, { Description: 'a' }, { Description: 'b' }, ctx) },
      { label: 'update HttpNamespace', run: (ctx?: object) =>
          provider.update('Ns', 'ns-abc', HTTP_NS, { Description: 'a' }, { Description: 'b' }, ctx) },
      { label: 'update PublicDnsNamespace', run: (ctx?: object) =>
          provider.update('Ns', 'ns-abc', PUBLIC_DNS, { Description: 'a' }, { Description: 'b' }, ctx) },
      { label: 'update Service', run: (ctx?: object) =>
          provider.update('Svc', 'srv-1', SERVICE, { Description: 'a' }, { Description: 'b' }, ctx) },
    ] as const;

    for (const arm of OPERATION_ARMS) {
      it(`masks the FAILED operation message on ${arm.label}`, async () => {
        primeOperationFailure();

        const thrown = await captureThrow(() => arm.run({ maskSecrets }));

        expect(mockSend.mock.calls.some((c) => c[0] instanceof GetOperationCommand)).toBe(true);
        expect(thrown.message).toMatch(/^Operation failed for (Ns|Svc): /);
        expect(thrown.message).toContain(VERBOSE_POINTER);
        expect(thrown.message).not.toContain('InvalidInput');
        expect(thrown.message).not.toContain(SECRET_PLAINTEXT);

        const line = debugLine('Operation failed for ');
        expect(line).toContain(SECRET_MASK);
        expect(loggedLines()).not.toContain(SECRET_PLAINTEXT);
      });

      it(`leaves ${arm.label} untouched when the caller threads no masker`, async () => {
        primeOperationFailure();

        const thrown = await captureThrow(() => arm.run());

        expect(thrown.message).toContain('Operation failed for');
        expect(thrown.message).not.toContain(SECRET_PLAINTEXT);
        expect(debugLine('Operation failed for ')).toContain(SECRET_PLAINTEXT);
      });
    }

    // ErrorMessage must be exactly a sub-MIN_NEEDLE_LENGTH secret: only masking the raw value
    // catches it, never the assembled sentence.
    it('masks a sub-MIN_NEEDLE_LENGTH secret that IS the whole ErrorMessage', async () => {
      const shortSecret = 'a9d';
      expect(shortSecret.length).toBeLessThan(MIN_NEEDLE_LENGTH);
      const shortMasker = createSecretMasker(
        new Map([[shortSecret, '{{resolve:secretsmanager:cloudmap-short:SecretString:k::}}']])
      );

      const assembled = `Operation failed for Ns: ${shortSecret}`;
      expect(shortMasker(assembled)).toBe(assembled);

      primeOperationFailure(shortSecret);

      const thrown = await captureThrow(() =>
        provider.create('Ns', HTTP_NS, { Name: 'ns-http' }, { maskSecrets: shortMasker })
      );

      expect(thrown.message).toBe(`Operation failed for Ns: ${VERBOSE_POINTER}`);
      expect(debugLine('Operation failed for Ns: ')).toBe(`Operation failed for Ns: ${SECRET_MASK}`);
    });
  });
});
