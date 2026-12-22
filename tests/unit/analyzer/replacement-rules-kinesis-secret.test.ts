import { describe, it, expect } from 'vite-plus/test';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';

const KINESIS = 'AWS::Kinesis::Stream';
const SECRET = 'AWS::SecretsManager::Secret';

describe('ReplacementRulesRegistry — Kinesis Stream / SecretsManager Secret Name immutability', () => {
  const registry = new ReplacementRulesRegistry();

  it('requires replacement when Kinesis stream Name changes', () => {
    expect(registry.requiresReplacement(KINESIS, 'Name', 'stream-v1', 'stream-v2')).toBe(true);
  });

  it('requires replacement when Secret Name changes', () => {
    expect(registry.requiresReplacement(SECRET, 'Name', 'secret-v1', 'secret-v2')).toBe(true);
  });

  it.each(['RetentionPeriodHours', 'ShardCount', 'StreamModeDetails', 'StreamEncryption', 'Tags'])(
    'does NOT require replacement when Kinesis stream %s changes (in-place)',
    (prop) => {
      expect(registry.requiresReplacement(KINESIS, prop, 'old', 'new')).toBe(false);
    }
  );

  it.each(['Description', 'KmsKeyId', 'SecretString', 'GenerateSecretString', 'ReplicaRegions', 'Tags'])(
    'does NOT require replacement when Secret %s changes (in-place)',
    (prop) => {
      expect(registry.requiresReplacement(SECRET, prop, 'old', 'new')).toBe(false);
    }
  );
});
