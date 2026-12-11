import { describe, it, expect } from 'vite-plus/test';
import { coerceBool } from '../../../src/provisioning/providers/ecs/task-definition-to-cfn.js';
import { convertDockerVolumeConfiguration } from '../../../src/provisioning/providers/ecs/convert-task-definition.js';
import { toSdkCrawlerTargets } from '../../../src/provisioning/providers/glue/crawler-targets.js';
import {
  canonicalizeConfigurationsForDrift,
  encryptionToSdk,
} from '../../../src/provisioning/providers/s3-directory-bucket/configurations.js';
import { toBoolean } from '../../../src/provisioning/providers/fsx-filesystem/shared.js';

// go-to-k/cdkd#8016: the private boolean readers that matched only `'true'` /
// `'false'` read a CloudFormation boolean in any case, as `coerceCfnBoolean`.

const refuse = (path: string, expected: string): never => {
  throw new Error(`${path} must be ${expected}`);
};

describe('private boolean readers in any case (go-to-k/cdkd#8016)', () => {
  it.each([
    ['True', true],
    ['FALSE', false],
    ['false', false],
  ] as const)('ECS coerceBool / DockerVolumeConfiguration.Autoprovision %j', (value, want) => {
    const ecs = { coerceBool: (v: unknown) => coerceBool.call(ecs as never, v) };
    expect(coerceBool.call(ecs as never, value)).toBe(want);
    expect(convertDockerVolumeConfiguration.call(ecs as never, { Autoprovision: value })?.autoprovision).toBe(
      want
    );
  });

  it.each([
    ['True', true],
    ['FALSE', false],
  ] as const)('Glue crawler DynamoDBTargets[].ScanAll %j', (value, want) => {
    const out = toSdkCrawlerTargets({ DynamoDBTargets: [{ Path: 't', ScanAll: value }] });
    expect(out.DynamoDBTargets?.[0]?.scanAll).toBe(want);
  });

  it.each([
    ['True', true],
    ['FALSE', false],
  ] as const)('S3 directory bucket BucketKeyEnabled %j is sent as the boolean', (value, want) => {
    const out = encryptionToSdk(
      {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' }, BucketKeyEnabled: value },
        ],
      },
      refuse
    );
    expect(out?.Rules?.[0]?.BucketKeyEnabled).toBe(want);
  });

  it('S3 directory bucket drift drops a BucketKeyEnabled "True" its algorithm implies', () => {
    const out = canonicalizeConfigurationsForDrift({
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' }, BucketKeyEnabled: 'True' },
        ],
      },
    });
    expect(out).toEqual({
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' } }],
      },
    });
  });

  it.each([
    ['True', true],
    ['TRUE', true],
    ['False', false],
  ] as const)('FSx toBoolean %j', (value, want) => {
    expect(toBoolean(value)).toBe(want);
  });
});
