import { describe, it, expect } from 'vite-plus/test';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';

const LAMBDA = 'AWS::Lambda::Function';

describe('ReplacementRulesRegistry — Lambda Function Architectures (explicit updateable)', () => {
  const registry = new ReplacementRulesRegistry();

  it('classifies Architectures explicitly (not via the createOnly fallback)', () => {
    expect(registry.isClassified(LAMBDA, 'Architectures')).toBe(true);
  });

  it('does NOT require replacement on an x86_64 -> arm64 Architectures change', () => {
    expect(
      registry.requiresReplacement(LAMBDA, 'Architectures', ['x86_64'], ['arm64'])
    ).toBe(false);
  });
});
