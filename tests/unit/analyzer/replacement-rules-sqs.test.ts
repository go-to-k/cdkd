import { describe, it, expect } from 'vite-plus/test';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';

describe('ReplacementRulesRegistry — AWS::SQS::Queue', () => {
  const registry = new ReplacementRulesRegistry();

  it('classifies ContentBasedDeduplication as an in-place UPDATE (no replacement)', () => {
    expect(
      registry.requiresReplacement('AWS::SQS::Queue', 'ContentBasedDeduplication', true, false)
    ).toBe(false);
  });

  it('pins ContentBasedDeduplication as explicitly classified (fallback never overrides)', () => {
    expect(registry.isClassified('AWS::SQS::Queue', 'ContentBasedDeduplication')).toBe(true);
  });

  it.each(['QueueName', 'FifoQueue'])(
    'still requires replacement when %s changes',
    (prop) => {
      expect(registry.requiresReplacement('AWS::SQS::Queue', prop, 'old', 'new')).toBe(true);
    }
  );

  it.each([
    'DelaySeconds',
    'MaximumMessageSize',
    'MessageRetentionPeriod',
    'ReceiveMessageWaitTimeSeconds',
    'VisibilityTimeout',
    'RedrivePolicy',
    'Tags',
  ])('does NOT require replacement when %s changes', (prop) => {
    expect(registry.requiresReplacement('AWS::SQS::Queue', prop, 'old', 'new')).toBe(false);
  });
});
