import { describe, it, expect } from 'vite-plus/test';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';

describe('ReplacementRulesRegistry — AWS::CodeCommit::Repository (in-place rename)', () => {
  const registry = new ReplacementRulesRegistry();

  it.each(['RepositoryName', 'RepositoryDescription', 'KmsKeyId', 'Tags'])(
    'does NOT require replacement when %s changes',
    (prop) => {
      expect(
        registry.requiresReplacement('AWS::CodeCommit::Repository', prop, 'old', 'new')
      ).toBe(false);
    }
  );
});
