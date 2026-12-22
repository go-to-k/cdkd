import { describe, it, expect } from 'vite-plus/test';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  STATE_SCHEMA_VERSIONS_READABLE,
  type ResourceState,
  type StackState,
} from '../../../src/types/state.js';

describe('State schema v10 — observedBaselineRefused (#2944)', () => {
  it('current schema version is at least 10 (subsequent bumps may carry this forward)', () => {
    expect(STATE_SCHEMA_VERSION_CURRENT).toBeGreaterThanOrEqual(10);
  });

  it('readers accept every prior version + v10', () => {
    for (const v of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      expect(STATE_SCHEMA_VERSIONS_READABLE).toContain(v);
    }
  });

  it('a v9 state blob (no observedBaselineRefused) deserializes cleanly and reads as NOT refused', () => {
    const v9Blob = JSON.stringify({
      version: 9,
      stackName: 'LegacyV9Stack',
      region: 'us-east-1',
      resources: {
        Bucket: {
          physicalId: 'legacy-v9-bucket',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'legacy-v9-bucket' },
        },
      },
      outputs: {},
      exportNames: [],
      lastModified: 1717024800000,
    });
    const parsed = JSON.parse(v9Blob) as StackState;
    expect(parsed.version).toBe(9);
    expect(parsed.resources['Bucket']!.observedBaselineRefused).toBeUndefined();
    expect(parsed.resources['Bucket']!.observedBaselineRefused === true).toBe(false);
  });

  it('a v9 record and a v10 record with the field absent are indistinguishable to a reader', () => {
    const record = (): ResourceState => ({
      physicalId: 'p',
      resourceType: 'AWS::S3::Bucket',
      properties: {},
    });
    const v9: StackState = {
      version: 9,
      stackName: 'S',
      region: 'us-east-1',
      resources: { R: record() },
      outputs: {},
      lastModified: 0,
    };
    const v10: StackState = { ...v9, version: 10, resources: { R: record() } };

    expect(v9.resources['R']!.observedBaselineRefused === true).toBe(
      v10.resources['R']!.observedBaselineRefused === true
    );
  });

  it('a REFUSED record survives the JSON round trip as `true`', () => {
    const state: StackState = {
      version: 10,
      stackName: 'Imported',
      region: 'us-east-1',
      resources: {
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { MasterUserPassword: 'dev-placeholder' },
          observedBaselineRefused: true,
        },
      },
      outputs: {},
      lastModified: 0,
    };
    const round = JSON.parse(JSON.stringify(state)) as StackState;
    expect(round.resources['Db']!.observedBaselineRefused).toBe(true);
    expect(round.resources['Db']!.observedProperties).toBeUndefined();
  });

  it('an ABSENT field does not materialize on the wire (a `delete` clears it for real)', () => {
    const cleared: ResourceState = {
      physicalId: 'p',
      resourceType: 'AWS::S3::Bucket',
      properties: {},
      observedBaselineRefused: true,
    };
    delete cleared.observedBaselineRefused;
    const serialized = JSON.stringify(cleared);
    expect(serialized).not.toContain('observedBaselineRefused');
    const round = JSON.parse(serialized) as ResourceState;
    expect(Object.hasOwn(round, 'observedBaselineRefused')).toBe(false);
  });
});
