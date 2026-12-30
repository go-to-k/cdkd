/**
 * go-to-k/cdkd#8644: a Firehose stream declaring the legacy write-only
 * `S3DestinationConfiguration` reads back only as
 * `ExtendedS3DestinationConfiguration`; the write-only re-add (#809) sent both
 * and Firehose refused every update.
 *
 * go-to-k/cdkd#8645: every Cognito user pool reads back `AcrConfiguration` with
 * each level at its default; re-sent, a `LITE` pool refuses it as step-up
 * authentication, so every update failed.
 *
 * Both measured on us-east-1 (2026-12-19): the same patch plus the `remove`
 * these tests expect succeeded.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudFormationSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: vi.fn(async () => 'us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => child,
  };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { withCcReadBackDefaultRemovals } from '../../../src/provisioning/cc-read-back-default-paths.js';
import {
  COGNITO_ACR_LEVEL_KEYS,
  COGNITO_DEFAULT_ACR_CONFIGURATION,
} from '../../../src/provisioning/cognito-acr-levels.js';
import { customAcrLevels } from '../../../src/provisioning/providers/cognito/shared.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

type Bag = Record<string, unknown>;

const WRITE_ONLY: Record<string, string[]> = {
  'AWS::KinesisFirehose::DeliveryStream': ['/properties/S3DestinationConfiguration'],
  'AWS::Cognito::UserPool': ['/properties/EnabledMfas'],
  'AWS::AppSync::Resolver': [
    '/properties/CodeS3Location',
    '/properties/RequestMappingTemplateS3Location',
    '/properties/ResponseMappingTemplateS3Location',
  ],
};

function patchSent(): JsonPatchOp[] {
  const updates = mockCloudControlSend.mock.calls
    .map((c) => c[0] as { constructor: { name: string }; input: Record<string, string> })
    .filter((cmd) => cmd.constructor.name === 'UpdateResourceCommand');
  expect(updates).toHaveLength(1);
  return JSON.parse(updates[0]!.input['PatchDocument']!) as JsonPatchOp[];
}

async function update(type: string, previous: Bag, desired: Bag, live: Bag): Promise<JsonPatchOp[]> {
  mockCloudControlSend.mockReset();
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'UpdateResourceCommand':
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'id' } });
      case 'GetResourceCommand':
        return Promise.resolve({
          ResourceDescription: { Identifier: 'id', Properties: JSON.stringify(live) },
        });
      default:
        return Promise.resolve({});
    }
  });
  mockCloudFormationSend.mockResolvedValue({
    Schema: JSON.stringify({
      properties: {},
      writeOnlyProperties: WRITE_ONLY[type] ?? [],
      readOnlyProperties: [],
    }),
  });
  await new CloudControlProvider().update('R', 'id', type, desired, previous);
  return patchSent();
}

beforeEach(() => {
  vi.clearAllMocks();
  clearWriteOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
});

describe('Firehose legacy S3DestinationConfiguration on Cloud Control (go-to-k/cdkd#8644)', () => {
  const FIREHOSE = 'AWS::KinesisFirehose::DeliveryStream';
  const S3 = { BucketARN: 'arn:aws:s3:::b', RoleARN: 'arn:aws:iam::123456789012:role/r' };
  const tags = (v: string) => [{ Key: 'k', Value: v }];
  // The read model of a stream created with S3DestinationConfiguration (measured).
  const live = {
    DeliveryStreamName: 's',
    DeliveryStreamType: 'DirectPut',
    ExtendedS3DestinationConfiguration: { ...S3, Prefix: '', CompressionFormat: 'UNCOMPRESSED' },
    Tags: tags('v1'),
  };
  const destinationOps = (patch: JsonPatchOp[]) =>
    patch.filter((op) => /DestinationConfiguration/.test(op.path));

  it('sends a tag change with the re-added S3DestinationConfiguration and the read-back ExtendedS3DestinationConfiguration removed', async () => {
    const previous = { DeliveryStreamName: 's', S3DestinationConfiguration: S3, Tags: tags('v1') };
    const desired = { ...previous, Tags: tags('v2') };
    expect(destinationOps(await update(FIREHOSE, previous, desired, live))).toEqual([
      { op: 'add', path: '/S3DestinationConfiguration', value: S3 },
      { op: 'remove', path: '/ExtendedS3DestinationConfiguration' },
    ]);
  });

  it('names what a move to the legacy shape leaves in effect, and nothing else (#9856)', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = vi.mocked(getLogger().warn);
    const kept = () => warn.mock.calls.map(String).filter((line) => line.includes('in effect'));
    const move = (extra: Bag) =>
      update(
        FIREHOSE,
        { DeliveryStreamName: 's', ExtendedS3DestinationConfiguration: { ...S3, ...extra } },
        { DeliveryStreamName: 's', S3DestinationConfiguration: S3 },
        live
      );
    await move({ ProcessingConfiguration: { Enabled: true } });
    expect(kept()).toHaveLength(1);
    expect(kept()[0]).toContain('leaves ProcessingConfiguration of the previous');
    warn.mockClear();
    await move({ ProcessingConfiguration: { Enabled: false } });
    await move({});
    expect(kept()).toEqual([]);
  });

  it('leaves a stream declaring ExtendedS3DestinationConfiguration alone', async () => {
    const previous = {
      DeliveryStreamName: 's',
      ExtendedS3DestinationConfiguration: S3,
      Tags: tags('v1'),
    };
    const desired = { ...previous, Tags: tags('v2') };
    expect(destinationOps(await update(FIREHOSE, previous, desired, live))).toEqual([]);
  });
});

// The #8644 class sweep: a resolver refuses the same three pairs as an
// AppSync function (#8046), measured 2026-12-19.
describe('AppSync resolver read-back Code beside CodeS3Location (go-to-k/cdkd#8644 sweep)', () => {
  it('sends a data source change with the re-added CodeS3Location and the read-back Code removed', async () => {
    const previous = {
      ApiId: 'api',
      TypeName: 'Query',
      FieldName: 'a',
      DataSourceName: 'dsa',
      Kind: 'UNIT',
      CodeS3Location: 's3://b/code.js',
    };
    const desired = { ...previous, DataSourceName: 'dsb' };
    const live = { ...previous, Code: 'export function request(ctx) { return {}; }' };
    delete (live as Bag)['CodeS3Location'];
    const patch = await update('AWS::AppSync::Resolver', previous, desired, live);
    expect(patch.filter((op) => /^\/Code/.test(op.path))).toEqual([
      { op: 'add', path: '/CodeS3Location', value: 's3://b/code.js' },
      { op: 'remove', path: '/Code' },
    ]);
  });
});

describe('LITE Cognito user pool read-back AcrConfiguration on Cloud Control (go-to-k/cdkd#8645)', () => {
  const POOL = 'AWS::Cognito::UserPool';
  const REMOVE_ACR = { op: 'remove', path: '/AcrConfiguration' };
  // The read model of a pool created without AcrConfiguration (measured, key order as AWS returned it).
  const DEFAULT_ACR = {
    Level4: { AcrValue: 'urn:cognito:loa:4' },
    Level2: { AcrValue: 'urn:cognito:loa:2' },
    Level3: { AcrValue: 'urn:cognito:loa:3' },
    Level1: { AcrValue: 'urn:cognito:loa:1' },
  };
  const base = { UserPoolName: 'p', UserPoolTier: 'LITE' };
  const acrOps = (patch: JsonPatchOp[]) => patch.filter((op) => op.path.startsWith('/AcrConfiguration'));

  it('removes the undeclared default AcrConfiguration from a tag update of a LITE pool', async () => {
    const previous = { ...base, UserPoolTags: { k: 'v1' } };
    const desired = { ...base, UserPoolTags: { k: 'v2' } };
    const live = { ...previous, AcrConfiguration: DEFAULT_ACR };
    expect(acrOps(await update(POOL, previous, desired, live))).toEqual([REMOVE_ACR]);
  });

  it('removes it from a move to LITE as well', async () => {
    const previous = { ...base, UserPoolTier: 'ESSENTIALS' };
    const live = { ...previous, AcrConfiguration: DEFAULT_ACR };
    expect(acrOps(await update(POOL, previous, base, live))).toEqual([REMOVE_ACR]);
  });

  it('sends a declared AcrConfiguration and keeps a custom level set out of band', async () => {
    const custom = { ...DEFAULT_ACR, Level1: { AcrValue: 'gold' } };
    const declared = { ...base, UserPoolTier: 'ESSENTIALS', AcrConfiguration: custom };
    expect(
      acrOps(
        await update(POOL, declared, { ...declared, UserPoolTags: { k: 'v' } }, {
          ...declared,
          AcrConfiguration: custom,
        })
      )
    ).toEqual([]);
    const undeclared = { ...base, UserPoolTier: 'ESSENTIALS' };
    expect(
      acrOps(
        await update(POOL, undeclared, { ...undeclared, UserPoolTags: { k: 'v' } }, {
          ...undeclared,
          AcrConfiguration: custom,
        })
      )
    ).toEqual([]);
  });

  it('removes it on drift --revert only while the template leaves it undeclared', () => {
    const live = { ...base, AcrConfiguration: DEFAULT_ACR, UserPoolTags: { k: 'oob' } };
    const desired = { ...live, UserPoolTags: { k: 'v' } };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/UserPoolTags/k', value: 'v' }];
    expect(
      withCcReadBackDefaultRemovals(POOL, patch, desired, live, true, {
        declaredSetProperties: new Set(['UserPoolName', 'UserPoolTier']),
      })
    ).toEqual([...patch, REMOVE_ACR]);
    expect(
      withCcReadBackDefaultRemovals(POOL, patch, desired, live, true, {
        declaredSetProperties: new Set(['UserPoolName', 'AcrConfiguration']),
      })
    ).toBe(patch);
  });

  // Both routes draw one line: the SDK provider writes only custom levels
  // (`customAcrLevels`), and the Cloud Control route drops the read-back block
  // exactly when it holds none.
  it('agrees with the SDK provider on every default/custom mix of the four levels', () => {
    let cases = 0;
    for (let mask = 0; mask < 1 << COGNITO_ACR_LEVEL_KEYS.length; mask++) {
      const acr = Object.fromEntries(
        COGNITO_ACR_LEVEL_KEYS.map((level, i) => [
          level,
          mask & (1 << i) ? { AcrValue: `custom-${level}` } : { AcrValue: `urn:cognito:loa:${i + 1}` },
        ])
      );
      const live = { ...base, AcrConfiguration: acr };
      const patch: JsonPatchOp[] = [{ op: 'add', path: '/UserPoolTags', value: { k: 'v' } }];
      const removed = withCcReadBackDefaultRemovals(POOL, patch, base, live).some(
        (op) => op.path === '/AcrConfiguration'
      );
      expect(removed, JSON.stringify(acr)).toBe(customAcrLevels(acr) === undefined);
      cases++;
    }
    expect(cases).toBe(16);
    expect(customAcrLevels(COGNITO_DEFAULT_ACR_CONFIGURATION)).toBeUndefined();
  });
});
