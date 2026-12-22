import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const warnSpy = vi.hoisted(() => vi.fn());
const send = vi.hoisted(() => vi.fn());

const stubClient = vi.hoisted(
  () => () => ({ send, config: { region: () => Promise.resolve('us-east-1') } })
);

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    acm: stubClient(),
    iam: stubClient(),
    sns: stubClient(),
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => child,
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { ACMCertificateProvider } from '../../../src/provisioning/providers/acm-certificate-provider.js';
import { IAMManagedPolicyProvider } from '../../../src/provisioning/providers/iam-managed-policy-provider.js';
import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import { GetSubscriptionAttributesCommand } from '@aws-sdk/client-sns';
import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import {
  isMarkedNonRetryable,
  isRetryableTransientError,
  isThrottlingError,
} from '../../../src/deployment/retryable-errors.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const SKIP_REASON = 'malformed physicalId in state — no delete issued';

function stubCreate(provider: ResourceProvider, physicalId: string): void {
  vi.spyOn(provider, 'create').mockResolvedValue({ physicalId, attributes: {} });
}

function warnings(): string[] {
  return warnSpy.mock.calls.map((call) => String(call[0]));
}

describe('create-then-delete REPLACE paths announce a skipped delete (issue #1778)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    send.mockReset();
  });

  const cases: Array<{
    name: string;
    build: () => ResourceProvider;
    resourceType: string;
    oldPhysicalId: string;
    newPhysicalId: string;
    properties: Record<string, unknown>;
    previousProperties: Record<string, unknown>;
    orphanWording: string;
  }> = [
    {
      name: 'AWS::CertificateManager::Certificate',
      build: () => new ACMCertificateProvider(),
      resourceType: 'AWS::CertificateManager::Certificate',
      oldPhysicalId: 'arn:aws:acm:us-east-1:123456789012:certificate/old',
      newPhysicalId: 'arn:aws:acm:us-east-1:123456789012:certificate/new',
      properties: { DomainName: 'new.example.com', ValidationMethod: 'DNS' },
      previousProperties: { DomainName: 'old.example.com', ValidationMethod: 'DNS' },
      orphanWording: 'The old certificate may be orphaned',
    },
    {
      name: 'AWS::IAM::ManagedPolicy',
      build: () => new IAMManagedPolicyProvider(),
      resourceType: 'AWS::IAM::ManagedPolicy',
      oldPhysicalId: 'arn:aws:iam::123456789012:policy/OldPolicy',
      newPhysicalId: 'arn:aws:iam::123456789012:policy/NewPolicy',
      properties: { ManagedPolicyName: 'NewPolicy' },
      previousProperties: { ManagedPolicyName: 'OldPolicy' },
      orphanWording: 'The old policy may be orphaned',
    },
    {
      name: 'AWS::IAM::Role',
      build: () => new IAMRoleProvider(),
      resourceType: 'AWS::IAM::Role',
      oldPhysicalId: 'OldRole',
      newPhysicalId: 'NewRole',
      properties: { RoleName: 'NewRole' },
      previousProperties: { RoleName: 'OldRole' },
      orphanWording: 'The old role may be orphaned',
    },
  ];

  for (const c of cases) {
    it(`${c.name}: a skipped delete warns that the old resource may be orphaned`, async () => {
      const provider = c.build();
      stubCreate(provider, c.newPhysicalId);
      const deleteSpy = vi
        .spyOn(provider, 'delete')
        .mockResolvedValue({ outcome: 'skipped', reason: SKIP_REASON });

      const result = await provider.update(
        'MyResource',
        c.oldPhysicalId,
        c.resourceType,
        c.properties,
        c.previousProperties
      );

      expect(result.wasReplaced).toBe(true);
      expect(result.physicalId).toBe(c.newPhysicalId);
      expect(deleteSpy).toHaveBeenCalledTimes(1);

      const orphanWarnings = warnings().filter((m) => m.includes(c.orphanWording));
      expect(orphanWarnings).toHaveLength(1);
      expect(orphanWarnings[0]).toContain(SKIP_REASON);
      expect(orphanWarnings[0]).toContain(c.oldPhysicalId);
    });

    it(`${c.name}: INVERTED CONTROL — a successful delete replaces with no orphan warning`, async () => {
      const provider = c.build();
      stubCreate(provider, c.newPhysicalId);
      const deleteSpy = vi.spyOn(provider, 'delete').mockResolvedValue(undefined);

      const result = await provider.update(
        'MyResource',
        c.oldPhysicalId,
        c.resourceType,
        c.properties,
        c.previousProperties
      );

      expect(result.wasReplaced).toBe(true);
      expect(result.physicalId).toBe(c.newPhysicalId);
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(warnings().filter((m) => m.includes(c.orphanWording))).toHaveLength(0);
    });

    it(`${c.name}: an explicit 'deleted' outcome is not mistaken for a skip`, async () => {
      const provider = c.build();
      stubCreate(provider, c.newPhysicalId);
      const deleteSpy = vi.spyOn(provider, 'delete').mockResolvedValue({ outcome: 'deleted' });

      const result = await provider.update(
        'MyResource',
        c.oldPhysicalId,
        c.resourceType,
        c.properties,
        c.previousProperties
      );

      expect(result.wasReplaced).toBe(true);
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(warnings().filter((m) => m.includes(c.orphanWording))).toHaveLength(0);
    });
  }
});

describe('SNS subscription delete-then-create REPLACE aborts on a skipped delete (issue #1778)', () => {
  const TOPIC = 'arn:aws:sns:us-east-1:123456789012:MyTopic';
  const OLD_ARN = `${TOPIC}:11111111-1111-1111-1111-111111111111`;
  const NEW_ARN = `${TOPIC}:22222222-2222-2222-2222-222222222222`;
  const PROPS = { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:1:q' };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    send.mockReset();
  });

  it('throws instead of creating a second live subscription', async () => {
    send.mockImplementation((command: unknown) =>
      Promise.resolve(
        command instanceof GetSubscriptionAttributesCommand
          ? { Attributes: { ...PROPS, Endpoint: `${PROPS.Endpoint}-old` } }
          : undefined
      )
    );
    const provider = new SNSSubscriptionProvider();
    const createSpy = vi.spyOn(provider, 'create');
    vi.spyOn(provider, 'delete').mockResolvedValue({ outcome: 'skipped', reason: SKIP_REASON });

    // Match the message too: createSpy calls through, and real create() rejects with the same
    // error class.
    await expect(
      provider.update('MySub', OLD_ARN, 'AWS::SNS::Subscription', PROPS, PROPS)
    ).rejects.toThrow(/deliver every message twice/);

    expect(createSpy).not.toHaveBeenCalled();
    expect(send.mock.calls.map(([c]) => c instanceof GetSubscriptionAttributesCommand)).toEqual([true]);
  });

  it('the error names the old subscription and the duplicate-delivery consequence, and points at both repairs', async () => {
    const provider = new SNSSubscriptionProvider();
    vi.spyOn(provider, 'create').mockResolvedValue({ physicalId: NEW_ARN, attributes: {} });
    vi.spyOn(provider, 'delete').mockResolvedValue({ outcome: 'skipped', reason: SKIP_REASON });

    const error = await provider
      .update('MySub', OLD_ARN, 'AWS::SNS::Subscription', PROPS, PROPS)
      .then(
        () => undefined,
        (err: unknown) => err
      );

    expect(error).toBeInstanceOf(ProvisioningError);
    const message = (error as Error).message;
    expect(message).toContain('MySub');
    expect(message).toContain('deliver every message twice');
    expect(message).toContain('state record');
    expect(message).toContain('remove the old subscription in AWS');

    expect(message).not.toContain(SKIP_REASON);
    expect(message).not.toContain(OLD_ARN);
    expect((error as ProvisioningError).physicalId).toBe(OLD_ARN);
    expect(warnings().some((m) => m.includes(SKIP_REASON) && m.includes(OLD_ARN))).toBe(true);
  });

  it('a PendingConfirmation-adopted subscription still replaces normally', async () => {
    // delete() is deliberately not mocked, so the real PendingConfirmation arm runs.
    const provider = new SNSSubscriptionProvider();
    const createSpy = vi
      .spyOn(provider, 'create')
      .mockResolvedValue({ physicalId: NEW_ARN, attributes: {} });

    const result = await provider.update(
      'MySub',
      'PendingConfirmation',
      'AWS::SNS::Subscription',
      PROPS,
      PROPS
    );

    expect(result).toEqual({
      physicalId: NEW_ARN,
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      attributes: {},
    });
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(warnings().some((m) => m.includes('Cannot replace SNS subscription'))).toBe(false);
  });

  it('INVERTED CONTROL — a successful delete replaces the subscription normally', async () => {
    const provider = new SNSSubscriptionProvider();
    const createSpy = vi
      .spyOn(provider, 'create')
      .mockResolvedValue({ physicalId: NEW_ARN, attributes: {} });
    vi.spyOn(provider, 'delete').mockResolvedValue(undefined);

    const result = await provider.update(
      'MySub',
      OLD_ARN,
      'AWS::SNS::Subscription',
      PROPS,
      PROPS
    );

    expect(result).toEqual({
      physicalId: NEW_ARN,
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      attributes: {},
    });
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['does not exist', 'the recorded subscription does not exist in state'],
    ['Rate exceeded', 'Rate exceeded while decoding the recorded physicalId'],
    ['because it is in use', 'not deleted because it is in use by another record'],
    ['DependencyViolation', 'DependencyViolation on the recorded physicalId'],
  ])('a hostile %s reason does not make the abort look retryable', async (_pattern, reason) => {
    const provider = new SNSSubscriptionProvider();
    vi.spyOn(provider, 'create').mockResolvedValue({ physicalId: NEW_ARN, attributes: {} });
    vi.spyOn(provider, 'delete').mockResolvedValue({ outcome: 'skipped', reason });

    const error = await provider
      .update('MySub', OLD_ARN, 'AWS::SNS::Subscription', PROPS, PROPS)
      .then(
        () => undefined,
        (err: unknown) => err
      );

    expect(error).toBeInstanceOf(ProvisioningError);
    const message = (error as Error).message;
    expect(message).not.toContain(reason);
    expect(isThrottlingError(error)).toBe(false);
    expect(isRetryableTransientError(error, message)).toBe(false);
    expect(warnings().some((m) => m.includes(reason))).toBe(true);
  });

  it.each([
    ['MyDependencyViolationSub', 'a composite logical id containing a pattern'],
    ['DependencyViolation', 'a logical id that IS a pattern'],
  ])('%s (%s) still classifies non-retryable', async (hostileLogicalId) => {
    const provider = new SNSSubscriptionProvider();
    vi.spyOn(provider, 'create').mockResolvedValue({ physicalId: NEW_ARN, attributes: {} });
    vi.spyOn(provider, 'delete').mockResolvedValue({ outcome: 'skipped', reason: SKIP_REASON });

    const error = await provider
      .update(hostileLogicalId, OLD_ARN, 'AWS::SNS::Subscription', PROPS, PROPS)
      .then(
        () => undefined,
        (err: unknown) => err
      );

    expect(error).toBeInstanceOf(ProvisioningError);
    const message = (error as Error).message;
    expect(message).toContain(hostileLogicalId);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(isRetryableTransientError(error, message)).toBe(false);
  });

  it.each([
    ['does not exist', 'arn:aws:sns:us-east-1:123456789012:MyTopic:does not exist'],
    ['Rate exceeded', 'Rate exceeded'],
    ['DependencyViolation', 'DependencyViolation'],
  ])('a hostile %s physicalId does not make the abort look retryable', async (_p, hostileId) => {
    const provider = new SNSSubscriptionProvider();
    vi.spyOn(provider, 'create').mockResolvedValue({ physicalId: NEW_ARN, attributes: {} });
    vi.spyOn(provider, 'delete').mockResolvedValue({ outcome: 'skipped', reason: SKIP_REASON });

    const error = await provider
      .update('MySub', hostileId, 'AWS::SNS::Subscription', PROPS, PROPS)
      .then(
        () => undefined,
        (err: unknown) => err
      );

    expect(error).toBeInstanceOf(ProvisioningError);
    const message = (error as Error).message;
    expect(message).not.toContain(hostileId);
    expect(isThrottlingError(error)).toBe(false);
    expect(isRetryableTransientError(error, message)).toBe(false);
    expect((error as ProvisioningError).physicalId).toBe(hostileId);
    expect(warnings().some((m) => m.includes(hostileId))).toBe(true);
  });

  it('a THROWN delete aborts too, without creating the duplicate (issue #1967)', async () => {
    const provider = new SNSSubscriptionProvider();
    const createSpy = vi
      .spyOn(provider, 'create')
      .mockResolvedValue({ physicalId: NEW_ARN, attributes: {} });
    vi.spyOn(provider, 'delete').mockRejectedValue(
      new ProvisioningError(
        'Failed to delete SNS subscription MySub: boom',
        'AWS::SNS::Subscription',
        'MySub'
      )
    );

    const error = await provider
      .update('MySub', OLD_ARN, 'AWS::SNS::Subscription', PROPS, PROPS)
      .then(
        () => undefined,
        (err: unknown) => err
      );

    expect(error).toBeInstanceOf(ProvisioningError);
    expect(createSpy).not.toHaveBeenCalled();
    expect(warnings().some((m) => m.includes('Failed to delete old subscription'))).toBe(true);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(isRetryableTransientError(error, (error as Error).message)).toBe(false);
  });
});
