import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8190 (recurrence of #8078 at the drift --revert entry point):
// a revert's desired bag is the recorded read model, so a whole-object op it
// writes (`add /StorageLensConfiguration`) carries the read model's undeclared
// `Include.Regions: []`, which S3 Control refuses (400, measured). The empty
// member below an op of a read-back bag is removed as any other; the op's own
// value at its path, a template bag's op value, and the read-only
// `StorageLensArn` Cloud Control needs echoed are sent as written.

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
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
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  clearRemovableMembersCache,
  removableMembersOf,
  withUndeclaredEmptyMembersRemoved,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { appliedModel } from '../../../src/provisioning/cc-patch-model.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

const TYPE = 'AWS::S3::StorageLens';
const ARN = 'arn:aws:s3:us-east-1:123456789012:storage-lens/cdkd-x';
const BUCKET = 'arn:aws:s3:::cdkd-bucket';

// AWS::S3::StorageLens's registry schema, trimmed to the paths below
// (us-east-1, 2026-12-12).
const SCHEMA = {
  properties: {
    StorageLensConfiguration: { $ref: '#/definitions/StorageLensConfiguration' },
    Tags: { type: 'array', items: { $ref: '#/definitions/Tag' } },
  },
  required: ['StorageLensConfiguration'],
  definitions: {
    StorageLensConfiguration: {
      type: 'object',
      properties: {
        Id: { type: 'string' },
        IsEnabled: { type: 'boolean' },
        AccountLevel: { $ref: '#/definitions/AccountLevel' },
        Include: { $ref: '#/definitions/BucketsAndRegions' },
        Exclude: { $ref: '#/definitions/BucketsAndRegions' },
        PrefixDelimiter: { type: 'string' },
        StorageLensArn: { type: 'string' },
      },
      required: ['Id', 'AccountLevel', 'IsEnabled'],
    },
    AccountLevel: {
      type: 'object',
      properties: { BucketLevel: { type: 'object' } },
      required: ['BucketLevel'],
    },
    BucketsAndRegions: {
      type: 'object',
      properties: {
        Buckets: { type: 'array', items: { type: 'string' } },
        Regions: { type: 'array', items: { type: 'string' } },
      },
    },
    Tag: {
      type: 'object',
      properties: { Key: { type: 'string' }, Value: { type: 'string' } },
      required: ['Key', 'Value'],
    },
  },
  readOnlyProperties: ['/properties/StorageLensConfiguration/StorageLensArn'],
  createOnlyProperties: ['/properties/StorageLensConfiguration/Id'],
};
const REMOVABLE = removableMembersOf(SCHEMA);

/** The read model, as `cdkd drift` recorded it after the deploy (the issue's repro). */
function readModel(isEnabled: boolean): Record<string, unknown> {
  return {
    StorageLensConfiguration: {
      Id: 'cdkd-x',
      IsEnabled: isEnabled,
      AccountLevel: { BucketLevel: {} },
      Include: { Buckets: [BUCKET], Regions: [] },
      StorageLensArn: ARN,
    },
  };
}
const OBSERVED = readModel(true);
const DRIFTED = readModel(false);
const WHOLE: JsonPatchOp = {
  op: 'add',
  path: '/StorageLensConfiguration',
  value: OBSERVED['StorageLensConfiguration'],
};
const REMOVE_REGIONS: JsonPatchOp = {
  op: 'remove',
  path: '/StorageLensConfiguration/Include/Regions',
};

describe('withUndeclaredEmptyMembersRemoved below an op (go-to-k/cdkd#8190)', () => {
  it('removes the read model empty member inside a read-back whole-object op', () => {
    const sent = withUndeclaredEmptyMembersRemoved([WHOLE], OBSERVED, DRIFTED, REMOVABLE, true);
    expect(sent).toEqual([WHOLE, REMOVE_REGIONS]);
    // The request Cloud Control builds: no Regions, the read-only Arn echoed.
    const model = appliedModel(DRIFTED, sent) as Record<string, Record<string, unknown>>;
    expect(model['StorageLensConfiguration']).toEqual({
      Id: 'cdkd-x',
      IsEnabled: true,
      AccountLevel: { BucketLevel: {} },
      Include: { Buckets: [BUCKET] },
      StorageLensArn: ARN,
    });
  });

  it('does the same below a nested op', () => {
    const op: JsonPatchOp = {
      op: 'replace',
      path: '/StorageLensConfiguration/Include',
      value: { Buckets: [BUCKET], Regions: [] },
    };
    expect(withUndeclaredEmptyMembersRemoved([op], OBSERVED, DRIFTED, REMOVABLE, true)).toEqual([
      op,
      REMOVE_REGIONS,
    ]);
  });

  it('sends a read-back op value at its own path as written', () => {
    const op: JsonPatchOp = { op: 'replace', path: '/StorageLensConfiguration/Include/Regions', value: [] };
    expect(withUndeclaredEmptyMembersRemoved([op], OBSERVED, DRIFTED, REMOVABLE, true)).toEqual([op]);
  });

  it('sends the empty member a revert undoes: AWS now holds it non-empty', () => {
    const live = readModel(false);
    (live['StorageLensConfiguration'] as { Include: { Regions: string[] } }).Include.Regions = [
      'us-east-1',
    ];
    expect(withUndeclaredEmptyMembersRemoved([WHOLE], OBSERVED, live, REMOVABLE, true)).toEqual([
      WHOLE,
    ]);
  });

  it('leaves a reordered list below a read-back op alone: elements match by index', () => {
    const ALL = (): boolean => true;
    const rules = [
      { Name: 'A', Values: [] },
      { Name: 'B', Values: [] },
    ];
    const op: JsonPatchOp = { op: 'replace', path: '/Rules', value: rules };
    // AWS holds the list reordered, A now non-empty: index 0's [] is B's.
    const live = { Rules: [{ Name: 'B', Values: [] }, { Name: 'A', Values: ['x'] }] };
    expect(withUndeclaredEmptyMembersRemoved([op], { Rules: rules }, live, ALL, true)).toEqual([op]);
    // The same list in place: the undeclared empty members go.
    const same = { Rules: [{ Name: 'A', Values: [] }, { Name: 'B', Values: [] }] };
    expect(withUndeclaredEmptyMembersRemoved([op], { Rules: rules }, same, ALL, true)).toEqual([
      op,
      { op: 'remove', path: '/Rules/0/Values' },
      { op: 'remove', path: '/Rules/1/Values' },
    ]);
  });

  it('sends a template bag op value as written: a declared [] is the template (#8062)', () => {
    expect(withUndeclaredEmptyMembersRemoved([WHOLE], OBSERVED, DRIFTED, REMOVABLE)).toEqual([WHOLE]);
    expect(withUndeclaredEmptyMembersRemoved([WHOLE], {}, DRIFTED, REMOVABLE)).toEqual([WHOLE]);
  });

  it('keeps an empty member below a read-back op that the schema guard protects', () => {
    // A create-only `Id` and a read-only `StorageLensArn` held empty stay.
    const config = { ...(OBSERVED['StorageLensConfiguration'] as object), Id: '', StorageLensArn: '' };
    const desired = { StorageLensConfiguration: config };
    const op: JsonPatchOp = { ...WHOLE, value: config };
    expect(withUndeclaredEmptyMembersRemoved([op], desired, DRIFTED, REMOVABLE, true)).toEqual([
      op,
      REMOVE_REGIONS,
    ]);
  });
});

describe('CloudControlProvider.update of a StorageLens by drift --revert (go-to-k/cdkd#8190)', () => {
  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'cdkd-x', ResourceModel: JSON.stringify(OBSERVED) },
          });
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: { Identifier: 'cdkd-x', Properties: JSON.stringify(DRIFTED) },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  it('sends IsEnabled back without the undeclared Include.Regions, the Arn kept', async () => {
    await new CloudControlProvider().update('Lens', 'cdkd-x', TYPE, OBSERVED, DRIFTED, {
      desiredFromAwsReadback: true,
    });
    const [patch, ...rest] = sentPatches();
    expect(rest).toEqual([]);
    const model = appliedModel(DRIFTED, patch!) as Record<string, Record<string, unknown>>;
    const config = model['StorageLensConfiguration']!;
    expect(config['IsEnabled']).toBe(true);
    expect(config['Include']).toEqual({ Buckets: [BUCKET] });
    expect(config['StorageLensArn']).toBe(ARN);
  });
});
