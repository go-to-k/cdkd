/**
 * go-to-k/cdkd#7713: an empty `PerformanceInsightsKMSKeyId` is no key, as the
 * replacement rule judges it. Every SDK call building the member from the
 * declared value leaves `""` out, as it leaves an absent key out; a non-empty
 * key still goes out.
 */
import { describe, it, expect } from 'vite-plus/test';

import { declaredPerformanceInsightsKmsKeyId } from '../../../src/provisioning/providers/rds/performance-insights-key.js';
import {
  replicaCreateInput,
  replicaModifyAfterCreateInput,
} from '../../../src/provisioning/providers/rds/read-replica.js';

const KMS = 'arn:aws:kms:us-east-1:123456789012:key/aaaaaaaa-1111-2222-3333-444444444444';

const PARTS = {
  identifier: 'replica-1',
  source: { key: 'SourceDBInstanceIdentifier', value: 'source-1' },
  engine: 'postgres',
  currentRegion: 'us-east-1',
  tags: [],
  logExports: undefined,
} as const;

describe('an empty PerformanceInsightsKMSKeyId is no key (go-to-k/cdkd#7713)', () => {
  it('declaredPerformanceInsightsKmsKeyId', () => {
    expect(declaredPerformanceInsightsKmsKeyId({ PerformanceInsightsKMSKeyId: KMS })).toBe(KMS);
    expect(declaredPerformanceInsightsKmsKeyId({ PerformanceInsightsKMSKeyId: '' })).toBeUndefined();
    expect(declaredPerformanceInsightsKmsKeyId({ PerformanceInsightsKMSKeyId: null })).toBeUndefined();
    expect(declaredPerformanceInsightsKmsKeyId({})).toBeUndefined();
  });

  for (const [label, key, sent] of [
    ['an empty key is left out', '', false],
    ['a declared key goes out', KMS, true],
  ] as const) {
    it(`CreateDBInstanceReadReplica: ${label}`, () => {
      const input = replicaCreateInput(
        { EnablePerformanceInsights: true, PerformanceInsightsKMSKeyId: key },
        { ...PARTS, tags: [] }
      );
      if (sent) expect(input.PerformanceInsightsKMSKeyId).toBe(KMS);
      else expect(input).not.toHaveProperty('PerformanceInsightsKMSKeyId');
    });

    it(`the replica's after-create ModifyDBInstance: ${label}`, () => {
      const input = replicaModifyAfterCreateInput(
        { EnablePerformanceInsights: true, PerformanceInsightsKMSKeyId: key },
        'replica-1',
        'postgres'
      );
      if (sent) expect(input.PerformanceInsightsKMSKeyId).toBe(KMS);
      else expect(input).not.toHaveProperty('PerformanceInsightsKMSKeyId');
    });
  }
});
