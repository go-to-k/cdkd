/**
 * Pre-flight nested `required` check, the measured gate (issue #7908).
 *
 * CloudFormation enforces a nested `required` list either for a whole type
 * (`CFN_ENFORCED_TYPES`) or only on some paths of a type
 * (`CFN_ENFORCED_PATHS`). Re-measured on CREATE and UPDATE, no path was refused
 * on one phase and accepted on the other, so the check takes no phase.
 * The behaviors every case below varies:
 *
 * - Whether the block's path is on an enforced type, a listed path of a
 *   partly enforced type, or neither.
 * - The phase is not an input: the same template gives the same verdict.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  CFN_ENFORCED_PATHS,
  CFN_ENFORCED_TYPES,
  enforcedNestedRequired,
  findNestedRequiredViolations,
} from '../../../src/provisioning/nested-required.js';
import { NESTED_REQUIRED } from '../../../src/provisioning/nested-required.generated.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';

function violations(
  resourceType: string,
  properties: Record<string, unknown>
): Array<[string, readonly string[]]> {
  return findNestedRequiredViolations(resourceType, properties).map((v) => [v.path, v.missing]);
}

describe('the measured #7908 cases', () => {
  it('refuses EFS BackupPolicy without Status (CloudFormation: Model validation failed on create and update)', () => {
    expect(violations('AWS::EFS::FileSystem', { BackupPolicy: {} })).toEqual([
      ['BackupPolicy', ['Status']],
    ]);
  });

  it('passes an EFS tag missing Key/Value (CloudFormation reached the handler: InternalFailure)', () => {
    expect(NESTED_REQUIRED.get('AWS::EFS::FileSystem')?.get('FileSystemTags')).toEqual([
      'Key',
      'Value',
    ]);
    expect(violations('AWS::EFS::FileSystem', { FileSystemTags: [{}] })).toEqual([]);
  });

  it('refuses the two measured ECR structs and passes its tags', () => {
    expect(
      violations('AWS::ECR::Repository', {
        EncryptionConfiguration: {},
        ImageTagMutabilityExclusionFilters: [{}],
        Tags: [{}],
      })
    ).toEqual([
      ['EncryptionConfiguration', ['EncryptionType']],
      [
        'ImageTagMutabilityExclusionFilters[0]',
        ['ImageTagMutabilityExclusionFilterType', 'ImageTagMutabilityExclusionFilterValue'],
      ],
    ]);
  });

  it('refuses a KMS key tag missing both members (its one path is listed)', () => {
    expect(CFN_ENFORCED_TYPES.has('AWS::KMS::Key')).toBe(false);
    expect(CFN_ENFORCED_PATHS.get('AWS::KMS::Key')).toEqual(new Set(['Tags']));
    expect(violations('AWS::KMS::Key', { Tags: [{}] })).toEqual([['Tags[0]', ['Key', 'Value']]]);
  });

  it('refuses a Pipes source struct missing its members (every measured path is listed)', () => {
    expect(CFN_ENFORCED_TYPES.has('AWS::Pipes::Pipe')).toBe(false);
    // All 23 paths were measured; a path a later schema refresh adds is not listed.
    expect(CFN_ENFORCED_PATHS.get('AWS::Pipes::Pipe')?.size).toBe(23);
    expect(
      violations('AWS::Pipes::Pipe', { SourceParameters: { ActiveMQBrokerParameters: {} } })
    ).toEqual([['SourceParameters.ActiveMQBrokerParameters', ['Credentials', 'QueueName']]]);
  });

  it('refuses a listed Firehose path and passes an unlisted deeper one of the same destination', () => {
    expect(
      violations('AWS::KinesisFirehose::DeliveryStream', {
        S3DestinationConfiguration: {
          BucketARN: 'b',
          RoleARN: 'r',
          EncryptionConfiguration: { KMSEncryptionConfig: {} },
        },
        ExtendedS3DestinationConfiguration: {
          BucketARN: 'b',
          RoleARN: 'r',
          ProcessingConfiguration: { Processors: [{}] },
        },
      })
    ).toEqual([['S3DestinationConfiguration.EncryptionConfiguration.KMSEncryptionConfig', ['AWSKMSKeyARN']]]);
  });
});

/** A template holding the path's block present and empty, its ancestors as plain objects. */
function emptyBlockAt(path: string): Record<string, unknown> {
  return path
    .split('.')
    .reduceRight<Record<string, unknown>>((inner, segment) => ({ [segment]: inner }), {});
}

describe('population: every path of every table type', () => {
  it('lists only paths the generated table has, on types not enforced whole', () => {
    const stale: string[] = [];
    for (const [type, paths] of CFN_ENFORCED_PATHS) {
      if (CFN_ENFORCED_TYPES.has(type)) stale.push(`${type}: also enforced whole`);
      for (const path of paths) {
        if (!NESTED_REQUIRED.get(type)?.has(path)) stale.push(`${type} ${path}: not in the table`);
      }
    }
    expect(stale).toEqual([]);
  });

  it('refuses an empty block exactly when its type or path is measured enforced', () => {
    const wrong: string[] = [];
    const counts = { wholeType: 0, listedPath: 0, unchecked: 0 };
    for (const [type, table] of NESTED_REQUIRED) {
      for (const [path, required] of table) {
        const hit = findNestedRequiredViolations(type, emptyBlockAt(path)).find(
          (v) => v.path === path
        );
        const enforced = CFN_ENFORCED_TYPES.has(type)
          ? (counts.wholeType++, true)
          : CFN_ENFORCED_PATHS.get(type)?.has(path)
            ? (counts.listedPath++, true)
            : (counts.unchecked++, false);
        if (enforced && hit?.missing.join() !== required.join()) {
          wrong.push(`${type} ${path}: not refused`);
        }
        if (!enforced && hit) wrong.push(`${type} ${path}: refused without a measurement`);
        if (enforced !== (enforcedNestedRequired(type)?.has(path) ?? false)) {
          wrong.push(`${type} ${path}: enforcedNestedRequired disagrees`);
        }
      }
    }
    expect(wrong).toEqual([]);
    // Literal floors, not read from the sets: an emptied set fails here.
    expect(counts.listedPath).toBe(43);
    expect(counts.wholeType).toBeGreaterThanOrEqual(400);
    expect(counts.unchecked).toBeGreaterThan(0);
  });
});

describe('ProviderRegistry wiring', () => {
  it('validateResourceProperties refuses a listed path and passes an unlisted one', () => {
    const registry = new ProviderRegistry();
    (registry as unknown as { logger: Record<string, unknown> }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    const fs = { logicalId: 'Fs', resourceType: 'AWS::EFS::FileSystem' };
    expect(() =>
      registry.validateResourceProperties([{ ...fs, properties: { FileSystemTags: [{}] } }])
    ).not.toThrow();
    expect(() =>
      registry.validateResourceProperties([{ ...fs, properties: { BackupPolicy: {} } }])
    ).toThrow('Fs (AWS::EFS::FileSystem): BackupPolicy is missing required member Status');
  });
});
