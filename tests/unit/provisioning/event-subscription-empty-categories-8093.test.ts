import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8093: an event subscription declaring neither `SourceType` nor
// `EventCategories` reads back `EventCategories: []` from Cloud Control. An
// update flipping `Enabled` sent that empty list back beside the unset
// `SourceType`, and AWS refused it on every type of the family: "If
// SourceType is null, Categories must also be null" (measured on DMS,
// DocumentDB, RDS and Neptune, us-east-1, 2026-12-12, before #8128).
// CloudFormation applies the same change. #8128 (#8078) removes undeclared
// empty read-back members before every Cloud Control update; this pins it on
// the four measured types.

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
import { clearRemovableMembersCache } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:Topic';
const TAG = { type: 'object', properties: { Key: { type: 'string' }, Value: { type: 'string' } } };

interface Case {
  type: string;
  /** The registry schema's members (DescribeType, us-east-1, 2026-12-12), trimmed to the shape the guard reads. */
  schema: Record<string, unknown>;
  /** The measured Cloud Control read model after a create with only SnsTopicArn and Enabled: false. */
  live: Record<string, unknown>;
  /** The read-back empty members the update must remove (optional, not create-only, undeclared). */
  removed: string[];
  /** Read-back empty members that are create-only, so they stay (AWS accepted them live). */
  kept: string[];
}

const props = (tags: boolean): Record<string, unknown> => ({
  SourceType: { type: 'string' },
  EventCategories: { type: 'array', items: { type: 'string' } },
  Enabled: { type: 'boolean' },
  SubscriptionName: { type: 'string' },
  SnsTopicArn: { type: 'string' },
  SourceIds: { type: 'array', items: { type: 'string' } },
  ...(tags ? { Tags: { type: 'array', items: { $ref: '#/definitions/Tag' } } } : {}),
});
const schema = (tags: boolean, createOnly: string[], tagRequired = ['Key', 'Value']): Record<string, unknown> => ({
  properties: props(tags),
  definitions: { Tag: { ...TAG, required: tagRequired } },
  required: ['SnsTopicArn'],
  createOnlyProperties: createOnly.map((p) => `/properties/${p}`),
});

const CASES: Case[] = [
  {
    type: 'AWS::DMS::EventSubscription',
    schema: schema(true, ['SubscriptionName', 'SourceIds']),
    live: { EventCategories: [], Enabled: false, SubscriptionName: 's', SnsTopicArn: TOPIC, SourceIds: [], Tags: [] },
    removed: ['EventCategories', 'Tags'],
    kept: ['SourceIds'],
  },
  {
    type: 'AWS::DocDB::EventSubscription',
    schema: schema(false, ['SnsTopicArn', 'SubscriptionName']),
    live: { Enabled: false, EventCategories: [], SnsTopicArn: TOPIC, SubscriptionName: 's', SourceIds: [] },
    removed: ['EventCategories', 'SourceIds'],
    kept: [],
  },
  {
    type: 'AWS::RDS::EventSubscription',
    schema: schema(true, ['SubscriptionName', 'SnsTopicArn'], ['Key']),
    live: { Enabled: false, EventCategories: [], SnsTopicArn: TOPIC, SubscriptionName: 's', SourceIds: [] },
    removed: ['EventCategories', 'SourceIds'],
    kept: [],
  },
  {
    type: 'AWS::Neptune::EventSubscription',
    schema: schema(true, ['SnsTopicArn', 'SubscriptionName']),
    live: { Enabled: false, EventCategories: [], SnsTopicArn: TOPIC, SubscriptionName: 's', SourceIds: [], Tags: [] },
    removed: ['EventCategories', 'SourceIds', 'Tags'],
    kept: [],
  },
];

const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
const sentPatches = (): JsonPatchOp[][] =>
  mockCloudControlSend.mock.calls
    .map(([c]) => c as { input: { PatchDocument?: string } })
    .filter((c) => commandName(c) === 'UpdateResourceCommand')
    .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

/** The model Cloud Control would hand the handler: the patch applied over the read model (top-level paths only). */
const sentModel = (live: Record<string, unknown>, patch: readonly JsonPatchOp[]): Record<string, unknown> => {
  const model: Record<string, unknown> = { ...live };
  for (const op of patch) {
    const key = op.path.slice(1);
    expect(key).not.toContain('/');
    if (op.op === 'remove') delete model[key];
    else model[key] = op.value;
  }
  return model;
};

describe.each(CASES)('$type with no SourceType / EventCategories (go-to-k/cdkd#8093)', (c) => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(c.schema) });
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 's', ResourceModel: JSON.stringify(c.live) },
          });
        case 'GetResourceCommand':
          return Promise.resolve({ ResourceDescription: { Identifier: 's', Properties: JSON.stringify(c.live) } });
        default:
          return Promise.resolve({});
      }
    });
  });

  const assertSent = (enabled: boolean): void => {
    const [patch, ...rest] = sentPatches();
    expect(rest).toEqual([]);
    const model = sentModel(c.live, patch!);
    // The refused shape: an EventCategories list beside an unset SourceType.
    expect(model).not.toHaveProperty('EventCategories');
    expect(model).not.toHaveProperty('SourceType');
    expect(model['Enabled']).toBe(enabled);
    for (const key of c.removed) expect(model).not.toHaveProperty(key);
    for (const key of c.kept) expect(model[key]).toEqual([]);
    expect(model['SnsTopicArn']).toBe(TOPIC);
  };

  it('flips Enabled false -> true without re-sending the read-back EventCategories: []', async () => {
    const before = { SnsTopicArn: TOPIC, Enabled: false };
    await new CloudControlProvider().update('Sub', 's', c.type, { ...before, Enabled: true }, before);
    assertSent(true);
  });

  it('does the same on drift --revert, whose desired bag is the read-back', async () => {
    await new CloudControlProvider().update(
      'Sub',
      's',
      c.type,
      c.live,
      { ...c.live, Enabled: true },
      { desiredFromAwsReadback: true }
    );
    assertSent(false);
  });
});
