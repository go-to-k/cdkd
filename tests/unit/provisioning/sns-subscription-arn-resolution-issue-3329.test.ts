import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSnsSend } = vi.hoisted(() => ({ mockSnsSend: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sns: { send: mockSnsSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => child,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import type { ResolverContext } from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const TYPE = 'AWS::SNS::Subscription';
const TOPIC_ARN = 'arn:aws:sns:us-east-1:111122223333:my-topic';
const SUB_ARN = `${TOPIC_ARN}:8b2c9f1e-0000-4d3a-9c11-7f6e5d4c3b2a`;
const PROPS = {
  TopicArn: TOPIC_ARN,
  Protocol: 'sqs',
  Endpoint: 'arn:aws:sqs:us-east-1:111122223333:my-queue',
};

const mkContext = (physicalId: string, attributes: Record<string, unknown>): ResolverContext => {
  const template: CloudFormationTemplate = {
    Resources: { Sub: { Type: TYPE, Properties: {} } },
  };
  return {
    template,
    resources: {
      Sub: { physicalId, resourceType: TYPE, properties: {}, attributes, dependencies: [] },
    },
  };
};

describe('issue #3329 — SNS subscription Arn resolves from cache, and non-ARNs stay loud', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSnsSend.mockReset();
    resolver = new IntrinsicFunctionResolver();
  });

  it('resolves Fn::GetAtt Arn from the create record', async () => {
    mockSnsSend.mockResolvedValueOnce({ SubscriptionArn: SUB_ARN });
    const result = await new SNSSubscriptionProvider().create('Sub', TYPE, PROPS);

    const context = mkContext(result.physicalId, result.attributes ?? {});
    await expect(resolver.resolve({ 'Fn::GetAtt': ['Sub', 'Arn'] }, context)).resolves.toBe(SUB_ARN);
  });

  it('answers under --strict-getatt, which the fallback cannot', async () => {
    // --strict-getatt is the only discriminator: the physical id is the ARN, so the fallback
    // returns the same string without caching.
    mockSnsSend.mockResolvedValueOnce({ SubscriptionArn: SUB_ARN });
    const result = await new SNSSubscriptionProvider().create('Sub', TYPE, PROPS);
    const strict = new IntrinsicFunctionResolver(undefined, { strictGetAtt: true });

    const cached = mkContext(result.physicalId, result.attributes ?? {});
    await expect(strict.resolve({ 'Fn::GetAtt': ['Sub', 'Arn'] }, cached)).resolves.toBe(SUB_ARN);

    const uncached = mkContext(result.physicalId, {});
    await expect(strict.resolve({ 'Fn::GetAtt': ['Sub', 'Arn'] }, uncached)).rejects.toThrow();
  });

  it('still resolves when nothing was cached — the fallback answers an ARN-shaped physicalId', async () => {
    mockSnsSend.mockResolvedValueOnce({});
    const result = await new SNSSubscriptionProvider().create('Sub', TYPE, PROPS);

    expect(result.attributes).toEqual({});
    const context = mkContext(result.physicalId, result.attributes ?? {});
    await expect(resolver.resolve({ 'Fn::GetAtt': ['Sub', 'Arn'] }, context)).resolves.toBe(
      `${TOPIC_ARN}:Sub`
    );
  });

  it('REFUSES a "pending confirmation" response rather than serving it silently', async () => {
    mockSnsSend.mockResolvedValueOnce({ SubscriptionArn: 'pending confirmation' });
    const result = await new SNSSubscriptionProvider().create('Sub', TYPE, PROPS);

    expect(result.attributes).toEqual({});
    const context = mkContext(result.physicalId, result.attributes ?? {});
    await expect(
      resolver.resolve({ 'Fn::GetAtt': ['Sub', 'Arn'] }, context)
    ).rejects.toThrow(/is not an ARN/);
  });

  it('REFUSES an imported PendingConfirmation id rather than serving it silently', async () => {
    const imported = await new SNSSubscriptionProvider().import({
      logicalId: 'Sub',
      resourceType: TYPE,
      stackName: 'TestStack',
      region: 'us-east-1',
      properties: PROPS,
      knownPhysicalId: 'PendingConfirmation',
    });

    expect(imported?.attributes).toEqual({});
    const context = mkContext(imported!.physicalId, imported!.attributes ?? {});
    await expect(
      resolver.resolve({ 'Fn::GetAtt': ['Sub', 'Arn'] }, context)
    ).rejects.toThrow(/is not an ARN/);
  });
});
