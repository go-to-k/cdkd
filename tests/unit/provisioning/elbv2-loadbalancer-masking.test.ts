import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateLoadBalancerCommand,
  DeleteLoadBalancerCommand,
  ModifyLoadBalancerAttributesCommand,
  SetSubnetsCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { SECRET_MASK, createSecretMasker } from '../../../src/deployment/secret-redaction.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { VERBOSE_POINTER } from '../../../src/utils/aws-failure-text.js';
import { isNameCollisionErrorFrom } from '../../../src/deployment/retryable-errors.js';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async () => {
  const actual =
    await vi.importActual<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>(
      '@aws-sdk/client-elastic-load-balancing-v2'
    );
  return {
    ...actual,
    ElasticLoadBalancingV2Client: vi.fn(() => ({
      send: (command: { constructor: { name: string }; input?: { Names?: unknown } }) =>
        // The by-name lookup before a create must report the name as free.
        command.input?.Names !== undefined
          ? Promise.reject(
              Object.assign(new Error('One or more resources not found'), {
                name:
                  command.constructor.name === 'DescribeTargetGroupsCommand'
                    ? 'TargetGroupNotFoundException'
                    : 'LoadBalancerNotFoundException',
              })
            )
          : mockSend(command),
      config: { region: () => Promise.resolve('us-east-1') },
    })),
    waitUntilLoadBalancerAvailable: vi.fn(async () => ({ state: 'SUCCESS' })),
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
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';

const logger = getLogger() as unknown as {
  debug: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
};

const LB_TYPE = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
const LB_ARN = 'arn:aws:elasticloadbalancing:us-east-1:111122223333:loadbalancer/app/lb/abc123';

/** A JSON document, not a scalar: its escaped quotes catch a mask applied after JSON.stringify. */
const SECRET_PLAINTEXT = '{"user":"elbv2-lb-2063","pass":"p\\x2fw#8f1c"}';
const SECRET_EXPR = '{{resolve:secretsmanager:elbv2-lb-2063:SecretString:doc::}}';

const maskSecrets = createSecretMasker(new Map([[SECRET_PLAINTEXT, SECRET_EXPR]]));

function awsRejection(prefix: string): Error {
  const err = new Error(`ValidationError: ${prefix} ${SECRET_PLAINTEXT} was rejected`);
  err.name = 'ValidationError';
  (err as unknown as Record<string, unknown>)['$metadata'] = {
    httpStatusCode: 400,
    requestId: 'req-elbv2-2063',
  };
  return err;
}

function debugLines(): string {
  return logger.debug.mock.calls.map((c) => String(c[0])).join('\n');
}

function warnLines(): string {
  return logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
}

function loggedLines(): string {
  return [...logger.debug.mock.calls, ...logger.warn.mock.calls]
    .map((c) => String(c[0]))
    .join('\n');
}

/** Walk the leaves: JSON.stringify escapes the secret, so searching serialized text would miss it. */
function payloadHasSecretLeaf(value: unknown): boolean {
  if (typeof value === 'string') return value === SECRET_PLAINTEXT;
  if (Array.isArray(value)) return value.some(payloadHasSecretLeaf);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(payloadHasSecretLeaf);
  }
  return false;
}

function expectPayloadCarriedThePlaintext(cls: abstract new (...args: never[]) => object): void {
  const call = mockSend.mock.calls.find((c) => c[0] instanceof cls);
  expect(call).toBeDefined();
  expect(payloadHasSecretLeaf((call![0] as { input: unknown }).input)).toBe(true);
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

/**
 * The secret is in both Tags and LoadBalancerAttributes because they go out on different AWS
 * calls.
 */
const LB_PROPERTIES: Record<string, unknown> = {
  Name: 'my-lb',
  Subnets: ['subnet-1', 'subnet-2'],
  Tags: [{ Key: 'owner', Value: SECRET_PLAINTEXT }],
  LoadBalancerAttributes: [{ Key: 'access_logs.s3.prefix', Value: SECRET_PLAINTEXT }],
};

describe('ELBv2Provider LoadBalancer secret masking (#2063)', () => {
  let provider: ELBv2Provider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ELBv2Provider();
  });

  describe('create path — thrown ProvisioningError', () => {
    function primeCreateRejection(): void {
      mockSend.mockImplementation((command: unknown) => {
        if (command instanceof CreateLoadBalancerCommand) {
          return Promise.reject(awsRejection('load balancer attribute'));
        }
        return Promise.resolve({});
      });
    }

    it('masks the AWS message the CreateLoadBalancer rejection carried', async () => {
      primeCreateRejection();

      const thrown = await captureThrow(() =>
        provider.create('Lb', LB_TYPE, LB_PROPERTIES, { maskSecrets })
      );

      expectPayloadCarriedThePlaintext(CreateLoadBalancerCommand);

      expect(thrown.message).toBe(`Failed to create LoadBalancer Lb: ValidationError. ${VERBOSE_POINTER}`);
      expect(debugLines()).toContain('Failed to create LoadBalancer Lb: ValidationError: load balancer attribute');
      expect(debugLines()).toContain(SECRET_MASK);
      expect(loggedLines()).not.toContain(SECRET_PLAINTEXT);
    });

    it('preserves the ORIGINAL error as `cause` so retry classification is untouched', async () => {
      primeCreateRejection();

      const thrown = await captureThrow(() =>
        provider.create('Lb', LB_TYPE, LB_PROPERTIES, { maskSecrets })
      );

      const cause = thrown.cause as Error & { $metadata?: { httpStatusCode?: number } };
      expect(cause).toBeInstanceOf(Error);
      expect(cause.$metadata?.httpStatusCode).toBe(400);
      // Deliberate: the cause is the original object; only rendered text is masked.
      expect(cause.message).toContain(SECRET_PLAINTEXT);
    });

    it('leaves the message untouched when the caller threads no masker', async () => {
      primeCreateRejection();

      const thrown = await captureThrow(() => provider.create('Lb', LB_TYPE, LB_PROPERTIES));

      expect(thrown.message).toBe(`Failed to create LoadBalancer Lb: ValidationError. ${VERBOSE_POINTER}`);
      expect(debugLines()).toContain('Failed to create LoadBalancer Lb');
      expect(debugLines()).toContain(SECRET_PLAINTEXT);
    });
  });

  describe('create path — partial-create cleanup warn', () => {
    it('masks the DeleteLoadBalancer cleanup failure message', async () => {
      mockSend.mockImplementation((command: unknown) => {
        if (command instanceof CreateLoadBalancerCommand) {
          return Promise.resolve({ LoadBalancers: [{ LoadBalancerArn: LB_ARN, DNSName: 'd' }] });
        }
        if (command instanceof ModifyLoadBalancerAttributesCommand) {
          return Promise.reject(awsRejection('load balancer attribute'));
        }
        if (command instanceof DeleteLoadBalancerCommand) {
          return Promise.reject(awsRejection('delete request for'));
        }
        return Promise.resolve({});
      });

      await expect(
        provider.create('Lb', LB_TYPE, LB_PROPERTIES, { maskSecrets })
      ).rejects.toThrow();

      const warned = warnLines();
      expect(warned).toContain('Failed to clean up partially-created LoadBalancer Lb');
      expect(warned).toContain(`: ValidationError. ${VERBOSE_POINTER} Manual deletion`);
      expect(warned).not.toContain(SECRET_PLAINTEXT);
      expect(debugLines()).toContain(
        `Failed to clean up partially-created LoadBalancer Lb (${LB_ARN}): ValidationError: delete request for ${SECRET_MASK}`
      );
      expect(loggedLines()).not.toContain(SECRET_PLAINTEXT);
    });

    it('still warns and rethrows the wiring failure when the cleanup rejects with an unconvertible value', async () => {
      mockSend.mockImplementation((command: unknown) => {
        if (command instanceof CreateLoadBalancerCommand) {
          return Promise.resolve({ LoadBalancers: [{ LoadBalancerArn: LB_ARN, DNSName: 'd' }] });
        }
        if (command instanceof ModifyLoadBalancerAttributesCommand) {
          return Promise.reject(awsRejection('load balancer attribute'));
        }
        if (command instanceof DeleteLoadBalancerCommand) {
          return Promise.reject(Object.create(null));
        }
        return Promise.resolve({});
      });

      const thrown = await captureThrow(() =>
        provider.create('Lb', LB_TYPE, LB_PROPERTIES, { maskSecrets })
      );

      expect(thrown.message).toBe(`Failed to create LoadBalancer Lb: ValidationError. ${VERBOSE_POINTER}`);
      expect(warnLines()).toContain(
        `Failed to clean up partially-created LoadBalancer Lb (${LB_ARN}): a non-Error value of type object. ${VERBOSE_POINTER} Manual deletion`
      );
    });

    it('keeps a cdkd-authored cleanup failure at warn, masked', async () => {
      mockSend.mockImplementation((command: unknown) => {
        if (command instanceof CreateLoadBalancerCommand) {
          return Promise.resolve({ LoadBalancers: [{ LoadBalancerArn: LB_ARN, DNSName: 'd' }] });
        }
        if (command instanceof ModifyLoadBalancerAttributesCommand) {
          return Promise.reject(awsRejection('load balancer attribute'));
        }
        if (command instanceof DeleteLoadBalancerCommand) {
          return Promise.reject(new Error(`socket hang up near ${SECRET_PLAINTEXT}`));
        }
        return Promise.resolve({});
      });

      await expect(
        provider.create('Lb', LB_TYPE, LB_PROPERTIES, { maskSecrets })
      ).rejects.toThrow();

      const warned = warnLines();
      expect(warned).toContain(
        `Failed to clean up partially-created LoadBalancer Lb (${LB_ARN}): socket hang up near ${SECRET_MASK}. Manual deletion`
      );
      expect(warned).not.toContain(VERBOSE_POINTER);
      expect(loggedLines()).not.toContain(SECRET_PLAINTEXT);
    });
  });

  describe('update path — thrown ProvisioningError from the outer catch in update()', () => {
    function primeUpdateRejection(command: unknown): void {
      mockSend.mockImplementation((sent: unknown) => {
        if (
          (command === ModifyLoadBalancerAttributesCommand &&
            sent instanceof ModifyLoadBalancerAttributesCommand) ||
          (command === SetSubnetsCommand && sent instanceof SetSubnetsCommand)
        ) {
          return Promise.reject(awsRejection('load balancer property'));
        }
        return Promise.resolve({});
      });
    }

    it('masks the AWS message a ModifyLoadBalancerAttributes rejection carried', async () => {
      primeUpdateRejection(ModifyLoadBalancerAttributesCommand);

      const thrown = await captureThrow(() =>
        provider.update('Lb', LB_ARN, LB_TYPE, LB_PROPERTIES, { Name: 'my-lb' }, { maskSecrets })
      );

      expectPayloadCarriedThePlaintext(ModifyLoadBalancerAttributesCommand);

      expect(thrown.message).toBe(`Failed to update ELBv2 resource Lb: ValidationError. ${VERBOSE_POINTER}`);
      expect(debugLines()).toContain('Failed to update ELBv2 resource Lb: ValidationError: load balancer property');
      expect(debugLines()).toContain(SECRET_MASK);
      expect(loggedLines()).not.toContain(SECRET_PLAINTEXT);
    });

    it('masks a SetSubnets rejection too (a different call in the same arm)', async () => {
      primeUpdateRejection(SetSubnetsCommand);

      const thrown = await captureThrow(() =>
        provider.update(
          'Lb',
          LB_ARN,
          LB_TYPE,
          { Name: 'my-lb', Subnets: [SECRET_PLAINTEXT] },
          { Name: 'my-lb', Subnets: ['subnet-old'] },
          { maskSecrets }
        )
      );

      expectPayloadCarriedThePlaintext(SetSubnetsCommand);

      expect(thrown.message).toBe(`Failed to update ELBv2 resource Lb: ValidationError. ${VERBOSE_POINTER}`);
      expect(debugLines()).toContain('Failed to update ELBv2 resource Lb: ValidationError: load balancer property');
      expect(debugLines()).toContain(SECRET_MASK);
      expect(loggedLines()).not.toContain(SECRET_PLAINTEXT);
    });

    it('leaves the message untouched when the caller threads no masker', async () => {
      primeUpdateRejection(ModifyLoadBalancerAttributesCommand);

      const thrown = await captureThrow(() =>
        provider.update('Lb', LB_ARN, LB_TYPE, LB_PROPERTIES, { Name: 'my-lb' })
      );

      expect(thrown.message).not.toContain(SECRET_PLAINTEXT);
      expect(debugLines()).toContain(SECRET_PLAINTEXT);
    });
  });

  describe('success-path debug lines', () => {
    // '07' is below MIN_NEEDLE_LENGTH and becomes '7' under Number(), so only masking the raw
    // value works.
    const NUMERIC_SECRET = '07';
    const numericMasker = createSecretMasker(
      new Map([[NUMERIC_SECRET, '{{resolve:secretsmanager:elbv2-cap:SecretString:units::}}']])
    );

    function debugLines(): string {
      return logger.debug.mock.calls.map((c) => String(c[0])).join('\n');
    }

    beforeEach(() => {
      mockSend.mockImplementation((command: unknown) => {
        if (command instanceof CreateLoadBalancerCommand) {
          return Promise.resolve({ LoadBalancers: [{ LoadBalancerArn: LB_ARN }] });
        }
        return Promise.resolve({});
      });
    });

    it('masks the capacity-reservation debug line on the CREATE path', async () => {
      await provider.create(
        'Lb',
        LB_TYPE,
        {
          Name: 'my-lb',
          Subnets: ['subnet-1'],
          MinimumLoadBalancerCapacity: { CapacityUnits: NUMERIC_SECRET },
        },
        { maskSecrets: numericMasker }
      );

      expect(debugLines()).toContain('Requested capacity reservation of');
      expect(debugLines()).toContain(SECRET_MASK);
      expect(debugLines()).not.toContain(`of ${NUMERIC_SECRET} LCU`);
    });

    it('leaves the CREATE-path capacity debug line raw when no masker is threaded', async () => {
      await provider.create('Lb', LB_TYPE, {
        Name: 'my-lb',
        Subnets: ['subnet-1'],
        MinimumLoadBalancerCapacity: { CapacityUnits: NUMERIC_SECRET },
      });

      expect(debugLines()).toContain(`of ${NUMERIC_SECRET} LCU`);
    });

    it('masks the capacity-reservation debug line on the UPDATE path', async () => {
      await provider.update(
        'Lb',
        LB_ARN,
        LB_TYPE,
        { Name: 'my-lb', MinimumLoadBalancerCapacity: { CapacityUnits: NUMERIC_SECRET } },
        { Name: 'my-lb' },
        { maskSecrets: numericMasker }
      );

      expect(debugLines()).toContain('Requested capacity reservation of');
      expect(debugLines()).toContain(SECRET_MASK);
      expect(debugLines()).not.toContain(`of ${NUMERIC_SECRET} LCU`);
    });

    it('leaves the UPDATE-path capacity debug line raw when no masker is threaded', async () => {
      await provider.update(
        'Lb',
        LB_ARN,
        LB_TYPE,
        { Name: 'my-lb', MinimumLoadBalancerCapacity: { CapacityUnits: NUMERIC_SECRET } },
        { Name: 'my-lb' }
      );

      expect(debugLines()).toContain(`of ${NUMERIC_SECRET} LCU`);
    });

    it('masks the EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic debug line', async () => {
      // 'on' is below MIN_NEEDLE_LENGTH, so only whole-value masking of the raw value can catch
      // it.
      const flagSecret = 'on';
      const flagMasker = createSecretMasker(
        new Map([[flagSecret, '{{resolve:secretsmanager:elbv2-pl:SecretString:flag::}}']])
      );

      await provider.create(
        'Lb',
        LB_TYPE,
        {
          Name: 'my-lb',
          Subnets: ['subnet-1'],
          SecurityGroups: ['sg-1'],
          EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic: flagSecret,
        },
        { maskSecrets: flagMasker }
      );

      expect(debugLines()).toContain(
        'Applied EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic='
      );
      expect(debugLines()).toContain(SECRET_MASK);
      expect(debugLines()).not.toContain(`=${flagSecret} for`);
    });
  });
});

describe('ELBv2Provider LoadBalancer wraps restate a name collision (#2319)', () => {
  let provider: ELBv2Provider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ELBv2Provider();
  });

  const conflict = (): Error =>
    Object.assign(new Error('A load balancer with the same name already exists'), {
      name: 'ConflictException',
      $fault: 'client',
      $metadata: { httpStatusCode: 409 },
    });

  it('restates it on the create path', async () => {
    mockSend.mockImplementation((command: unknown) =>
      command instanceof CreateLoadBalancerCommand
        ? Promise.reject(conflict())
        : Promise.resolve({})
    );

    const thrown = await captureThrow(() => provider.create('Lb', LB_TYPE, LB_PROPERTIES));

    expect(thrown.message).toBe(
      `Failed to create LoadBalancer Lb: ConflictException. ${VERBOSE_POINTER} AWS reports that it already exists.`
    );
    expect(isNameCollisionErrorFrom(thrown, 'Lb')).toBe(true);
  });

  it('restates it on the update path', async () => {
    mockSend.mockImplementation((command: unknown) =>
      command instanceof ModifyLoadBalancerAttributesCommand
        ? Promise.reject(conflict())
        : Promise.resolve({})
    );

    const thrown = await captureThrow(() =>
      provider.update('Lb', LB_ARN, LB_TYPE, LB_PROPERTIES, { Name: 'my-lb' })
    );

    expect(thrown.message).toBe(
      `Failed to update ELBv2 resource Lb: ConflictException. ${VERBOSE_POINTER} AWS reports that it already exists.`
    );
  });

  it('does not restate a wiring step failure after CreateLoadBalancer returned', async () => {
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof CreateLoadBalancerCommand) {
        return Promise.resolve({ LoadBalancers: [{ LoadBalancerArn: LB_ARN, DNSName: 'd' }] });
      }
      if (command instanceof ModifyLoadBalancerAttributesCommand) {
        return Promise.reject(conflict());
      }
      return Promise.resolve({});
    });

    const thrown = await captureThrow(() => provider.create('Lb', LB_TYPE, LB_PROPERTIES));

    expect(mockSend.mock.calls.some((c) => c[0] instanceof DeleteLoadBalancerCommand)).toBe(true);
    expect(thrown.message).toBe(`Failed to create LoadBalancer Lb: ConflictException. ${VERBOSE_POINTER}`);
    expect(isNameCollisionErrorFrom(thrown, 'Lb')).toBe(false);
  });
});
