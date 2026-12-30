import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { sentUnshownDriftKeys } from '../../../src/cli/commands/drift/revert-deploy-sent.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import { markUnappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const resourceType = 'AWS::S3::Bucket';
const { realAws } = loadProviderRegistries();
const capture = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-registry-scalar-types.json', import.meta.url), 'utf8')
);
const lists = Object.keys(capture.types).flatMap(type =>
  Object.keys(capture.types[type]).flatMap(key => {
    const item = capture.types[type][key]['[]'];
    const bucket = type === resourceType || type === 'AWS::S3Express::DirectoryBucket';
    return item?.Id === 's' && (bucket || item.Prefix === 's' || item.Destination?.Prefix === 's')
      ? [{ type, key, tags: item.TagFilters !== undefined }]
      : [];
  })
);

it('exercises every top-level configuration list with an Id and prefix', () => {
  expect(lists.length).toBeGreaterThanOrEqual(6);
  expect(new Set(lists.map(row => row.type)).size).toBeGreaterThanOrEqual(2);
});

describe.each(lists)('$type $key', ({ type: resourceType, key, tags }) => {
  const entry = (Id: string, Prefix: string) => {
    if (key === 'InventoryConfigurations')
      return {
        Id,
        Enabled: false,
        OptionalFields: [],
        IncludedObjectVersions: 'All',
        ScheduleFrequency: 'Daily',
        Destination: { Prefix, BucketArn: 'arn:aws:s3:::bucket', Format: 'CSV' },
      };
    if (key === 'IntelligentTieringConfigurations')
      return {
        Id,
        Prefix,
        Status: 'Enabled',
        TagFilters: [],
        Tierings: [{ AccessTier: 'ARCHIVE_ACCESS', Days: 100 }],
      };
    if (key === 'AnalyticsConfigurations')
      return {
        Id,
        Prefix,
        TagFilters: [],
        StorageClassAnalysis:
          Id === 'alpha'
            ? {}
            : {
                DataExport: {
                  OutputSchemaVersion: 'V_1',
                  Destination: {
                    BucketArn: 'arn:aws:s3:::bucket',
                    Format: 'CSV',
                    Prefix: 'analysis/',
                  },
                },
              },
      };
    return { Id, Prefix, ...(tags && { TagFilters: [] }) };
  };
  const a = entry('alpha', 'keep/');
  const z = entry('zulu', 'new/');
  const before = { [key]: [entry('zulu', 'old/'), a] };
  const sent = { [key]: [z, a] };
  const read = {
    [key]: [a, z].map(({ Id, ...rest }) => {
      const item: Record<string, unknown> = { Id, ...rest };
      if (Id === 'alpha') delete item['StorageClassAnalysis'];
      delete item['TagFilters'];
      delete item['OptionalFields'];
      return item;
    }),
  };
  const outside = { [key]: [a, entry('zulu', 'hand/')] };
  const changes = calculateResourceDrift(read, outside, { resourceType });
  const outcome = {
    kind: 'drifted' as const,
    logicalId: 'Data',
    resourceType,
    changes,
    awsProperties: outside,
    secrets: new Map(),
    maskedPaths: new Set<string>(),
    uncertifiedPaths: [],
    secretsIncomplete: false,
    notComparedCause: undefined,
  };
  const base: ResourceState = {
    resourceType,
    physicalId: 'bucket',
    properties: sent,
    observedProperties: read,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  };

  it.each(['sdk', 'cc-api'] as const)(
    'recognizes the write and verifies a revert on %s',
    async (provisionedBy) => {
      const route = realAws.getProviderFor({ resourceType, provisionedBy });
      const record = { ...base, provisionedBy };
      await markUnappliedSentKeys(
        { warn: () => {} },
        route,
        'Data',
        record,
        { ...base, properties: before, observedProperties: before },
        read
      );
      expect(record.sentUnshownKeys).toBeUndefined();
      expect(record.unsettledProperties).toBeUndefined();
      expect(calculateResourceDrift(sent, read, { resourceType })).toEqual([]);
      expect(sentDiffPaths(sent, read, [key], route.provider, resourceType, sent)).toEqual([]);
      for (const live of [outside, { [key]: [a] }, { [key]: [a, z, z] }, { [key]: [a, a] }]) {
        expect(sentDiffPaths(sent, live, [key], route.provider, resourceType, sent)).toEqual([key]);
      }
    }
  );

  it('recognizes a pre-fix snapshot only when it shows the whole write', () => {
    const marked = { ...base, sentUnshownKeys: [key] };
    expect(changes.map((change) => change.path)).toEqual([key]);
    expect(sentUnshownDriftKeys(marked, outcome)).toEqual([]);
    for (const observedProperties of [
      undefined,
      before,
      outside,
      { [key]: [a] },
      { [key]: [a, a] },
      { [key]: [a, '***'] },
    ]) {
      expect(sentUnshownDriftKeys({ ...marked, observedProperties }, outcome)).toEqual([key]);
    }
    const masked = entry('zulu', '***');
    expect(
      sentUnshownDriftKeys(
        {
          ...marked,
          properties: { [key]: [masked, a] },
          observedProperties: { [key]: [a, masked] },
        },
        outcome
      )
    ).toEqual([key]);
  });

  it('preserves literal prefixes even when they look like JSON documents', async () => {
    const properties = { [key]: [entry('zulu', '[2024]'), a] };
    const observedProperties = { [key]: [a, entry('zulu', '[ 2024 ]')] };
    const record = { ...base, properties, observedProperties };
    expect(
      calculateResourceDrift(properties, observedProperties, { resourceType }).map((d) => d.path)
    ).toEqual([key]);
    const route = realAws.getProviderFor(record);
    await markUnappliedSentKeys(
      { warn: () => {} },
      route,
      'Data',
      record,
      { ...base, properties: before, observedProperties: before },
      observedProperties
    );
    expect(record.sentUnshownKeys).toEqual([key]);
    expect(sentUnshownDriftKeys({ ...record, sentUnshownKeys: [key] }, outcome)).toEqual([key]);
  });
});

it('detects the removal of a real DataExport next to an empty StorageClassAnalysis', () => {
  const alpha = { Id: 'alpha', StorageClassAnalysis: {} };
  const zulu = {
    Id: 'zulu',
    StorageClassAnalysis: {
      DataExport: {
        OutputSchemaVersion: 'V_1',
        Destination: { BucketArn: 'arn:aws:s3:::bucket', Format: 'CSV' },
      },
    },
  };
  expect(
    calculateResourceDrift(
      { AnalyticsConfigurations: [zulu, alpha] },
      { AnalyticsConfigurations: [{ Id: 'alpha' }, { Id: 'zulu' }] },
      { resourceType }
    )
  ).toHaveLength(1);
});

it('keeps CORS rule priority and nested list order significant', () => {
  for (const make of [
    (ids: string[]) => ({ CorsConfiguration: { CorsRules: ids.map((Id) => ({ Id })) } }),
    (ids: string[]) => ({ InventoryConfigurations: [{ Id: 'export', OptionalFields: ids }] }),
  ]) {
    expect(
      calculateResourceDrift(make(['Size', 'ETag']), make(['ETag', 'Size']), { resourceType })
    ).not.toEqual([]);
  }
});
