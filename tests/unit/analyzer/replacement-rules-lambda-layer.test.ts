import { describe, it, expect } from 'vite-plus/test';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';

const LAYER = 'AWS::Lambda::LayerVersion';
const VERSION = 'AWS::Lambda::Version';

describe('ReplacementRulesRegistry — Lambda LayerVersion / Version immutability', () => {
  const registry = new ReplacementRulesRegistry();

  it('requires replacement when LayerVersion Content changes', () => {
    expect(
      registry.requiresReplacement(
        LAYER,
        'Content',
        { S3Key: 'old.zip' },
        { S3Key: 'new.zip' }
      )
    ).toBe(true);
  });

  it.each(['LayerName', 'Description', 'CompatibleRuntimes', 'CompatibleArchitectures', 'LicenseInfo'])(
    'requires replacement when LayerVersion %s changes',
    (prop) => {
      expect(registry.requiresReplacement(LAYER, prop, 'old', 'new')).toBe(true);
    }
  );

  it.each(['CodeSha256', 'Description', 'FunctionName', 'RuntimePolicy'])(
    'requires replacement when Version %s changes',
    (prop) => {
      expect(registry.requiresReplacement(VERSION, prop, 'old', 'new')).toBe(true);
    }
  );

  it('requires replacement when Version ProvisionedConcurrencyConfig changes', () => {
    expect(
      registry.requiresReplacement(
        VERSION,
        'ProvisionedConcurrencyConfig',
        { ProvisionedConcurrentExecutions: 1 },
        { ProvisionedConcurrentExecutions: 2 }
      )
    ).toBe(true);
  });

  it('does NOT require replacement for the in-place-mutable Version FunctionScalingConfig', () => {
    expect(
      registry.requiresReplacement(
        VERSION,
        'FunctionScalingConfig',
        { TrustedAIToolsActions: 'Disabled' },
        { TrustedAIToolsActions: 'Enabled' }
      )
    ).toBe(false);
  });
});
