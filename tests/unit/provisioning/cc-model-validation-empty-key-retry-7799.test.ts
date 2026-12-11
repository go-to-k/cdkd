import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#7799: Cloud Control's own model validation refusing an update
// over a top-level key its read model spells empty is re-sent once with that
// key removed, decided per refusal instead of per measured type.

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
  emptyKeyRetryPatch,
  parseEmptyValueRefusal,
  sendWithEmptyKeyRetry,
  type EmptyValueRefusal,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

function validation(message: string): Error {
  return Object.assign(new Error(message), { name: 'ValidationException' });
}

const TAGS_MSG = 'Model validation failed (#/Tags: expected minimum item count: 1, found: 0)';
const NAME_MSG = 'Model validation failed (#/Name: expected minLength: 1, actual: 0)';
const PROPS_MSG = 'Model validation failed (#/Labels: expected minimum property count: 1, found: 0)';
const PATTERN_MSG =
  'Model validation failed (#/Description: failed validation constraint for keyword [pattern])';

describe('parseEmptyValueRefusal', () => {
  it.each([
    [TAGS_MSG, { key: 'Tags', constraint: 'minItems' }],
    [NAME_MSG, { key: 'Name', constraint: 'minLength' }],
    [PROPS_MSG, { key: 'Labels', constraint: 'minProperties' }],
    [PATTERN_MSG, { key: 'Description', constraint: 'pattern' }],
    [
      'Model validation failed (#/Tags: expected minimum item count: 2, found: 0)',
      { key: 'Tags', constraint: 'minItems' },
    ],
  ])('reads %s', (message, expected) => {
    expect(parseEmptyValueRefusal(validation(message))).toEqual(expected);
  });

  it.each([
    // A nested pointer: not a top-level key (parseModelValidationRefusal reads it, #8033).
    'Model validation failed (#/Config/Name: expected minLength: 1, actual: 0)',
    // A non-empty value too short / too few items: not an empty read-back.
    'Model validation failed (#/Name: expected minLength: 3, actual: 2)',
    'Model validation failed (#/Tags: expected minimum item count: 2, found: 1)',
    // Other constraints and shapes.
    'Model validation failed (#/Mode: failed validation constraint for keyword [enum])',
    'Model validation failed (#: required key [Name] not found)',
    'Model validation failed (#: 2 schema violations found)',
    'Model validation failed (#/Tags: expected minimum item count: 1, found: 0)\n#/Name: x',
    'Model validation failed (#/Tags: expected type: JSONArray, found: JSONObject)',
    'Model validation failed (#/: expected minLength: 1, actual: 0)',
    'Something else (#/Tags: expected minimum item count: 1, found: 0)',
  ])('ignores %s', (message) => {
    expect(parseEmptyValueRefusal(validation(message))).toBeUndefined();
  });

  it('ignores another error class carrying the same text', () => {
    expect(parseEmptyValueRefusal(new Error(TAGS_MSG))).toBeUndefined();
    expect(
      parseEmptyValueRefusal(Object.assign(new Error(TAGS_MSG), { name: 'InvalidRequestException' }))
    ).toBeUndefined();
    expect(parseEmptyValueRefusal(undefined)).toBeUndefined();
    expect(parseEmptyValueRefusal('ValidationException')).toBeUndefined();
  });
});

describe('emptyKeyRetryPatch', () => {
  const CHANGE: JsonPatchOp[] = [{ op: 'replace', path: '/MessageTtlSeconds', value: 120 }];
  const tags: EmptyValueRefusal = { key: 'Tags', constraint: 'minItems' };
  const REMOVE_TAGS: JsonPatchOp = { op: 'remove', path: '/Tags' };

  it.each([
    [{ key: 'Tags', constraint: 'minItems' }, []],
    [{ key: 'Name', constraint: 'minLength' }, ''],
    [{ key: 'Labels', constraint: 'minProperties' }, {}],
    [{ key: 'Description', constraint: 'pattern' }, ''],
  ] as Array<[EmptyValueRefusal, unknown]>)(
    'appends remove for %o over a live empty value the template omits',
    (refusal, empty) => {
      expect(emptyKeyRetryPatch(CHANGE, {}, { [refusal.key]: empty }, refusal)).toEqual([
        ...CHANGE,
        { op: 'remove', path: `/${refusal.key}` },
      ]);
    }
  );

  it('removes when the desired bag holds the same empty value (drift --revert)', () => {
    expect(emptyKeyRetryPatch(CHANGE, { Tags: [] }, { Tags: [] }, tags)).toEqual([
      ...CHANGE,
      REMOVE_TAGS,
    ]);
  });

  it('turns an add / replace OF the same empty value into the remove', () => {
    for (const op of ['add', 'replace'] as const) {
      expect(
        emptyKeyRetryPatch([...CHANGE, { op, path: '/Tags', value: [] }], { Tags: [] }, { Tags: [] }, tags)
      ).toEqual([...CHANGE, REMOVE_TAGS]);
    }
  });

  it('does not retry when the live value is not empty, or not the constraint\'s empty shape', () => {
    expect(emptyKeyRetryPatch(CHANGE, {}, { Tags: [{ Key: 'a', Value: 'b' }] }, tags)).toBeUndefined();
    expect(emptyKeyRetryPatch(CHANGE, {}, { Tags: {} }, tags)).toBeUndefined();
    expect(emptyKeyRetryPatch(CHANGE, {}, { Tags: '' }, tags)).toBeUndefined();
    expect(
      emptyKeyRetryPatch(CHANGE, {}, { Labels: [] }, { key: 'Labels', constraint: 'minProperties' })
    ).toBeUndefined();
    expect(
      emptyKeyRetryPatch(CHANGE, {}, { Labels: null }, { key: 'Labels', constraint: 'minProperties' })
    ).toBeUndefined();
    expect(
      emptyKeyRetryPatch(CHANGE, {}, { Name: [] }, { key: 'Name', constraint: 'minLength' })
    ).toBeUndefined();
  });

  it('does not retry a [pattern] refusal over a non-empty live string', () => {
    expect(
      emptyKeyRetryPatch(CHANGE, {}, { Description: 'x' }, { key: 'Description', constraint: 'pattern' })
    ).toBeUndefined();
  });

  it('does not retry when the live model lacks the key, or could not be read', () => {
    expect(emptyKeyRetryPatch(CHANGE, {}, { Other: [] }, tags)).toBeUndefined();
    expect(emptyKeyRetryPatch(CHANGE, {}, undefined, tags)).toBeUndefined();
  });

  it('does not retry when the template declares a non-empty value', () => {
    expect(emptyKeyRetryPatch(CHANGE, { Tags: [{ Key: 'a', Value: 'b' }] }, { Tags: [] }, tags)).toBeUndefined();
    expect(emptyKeyRetryPatch(CHANGE, { Tags: {} }, { Tags: [] }, tags)).toBeUndefined();
  });

  it('does not retry when the patch has another op on the key or below it', () => {
    const live = { Tags: [] };
    for (const op of [
      { op: 'remove', path: '/Tags' },
      { op: 'add', path: '/Tags', value: [{ Key: 'a', Value: 'b' }] },
      { op: 'add', path: '/Tags/0', value: { Key: 'a', Value: 'b' } },
      { op: 'replace', path: '/Tags', value: {} },
    ] as JsonPatchOp[]) {
      expect(emptyKeyRetryPatch([...CHANGE, op], {}, live, tags)).toBeUndefined();
    }
  });

  it('does not mistake a key sharing the refused key as a prefix', () => {
    expect(
      emptyKeyRetryPatch(
        [...CHANGE, { op: 'add', path: '/TagsExtra', value: 1 }],
        {},
        { Tags: [] },
        tags
      )
    ).toEqual([...CHANGE, { op: 'add', path: '/TagsExtra', value: 1 }, REMOVE_TAGS]);
  });
});

describe('sendWithEmptyKeyRetry', () => {
  const PATCH: JsonPatchOp[] = [{ op: 'replace', path: '/MessageTtlSeconds', value: 120 }];

  it('makes no read on the happy path', async () => {
    const send = vi.fn().mockResolvedValue('ok');
    const readLiveModel = vi.fn();
    await expect(
      sendWithEmptyKeyRetry({ patch: PATCH, desired: {}, send, readLiveModel, onRetry: vi.fn() })
    ).resolves.toBe('ok');
    expect(send).toHaveBeenCalledTimes(1);
    expect(readLiveModel).not.toHaveBeenCalled();
  });

  it('re-sends once with the remove and reports it', async () => {
    const send = vi.fn().mockRejectedValueOnce(validation(TAGS_MSG)).mockResolvedValueOnce('ok');
    const onRetry = vi.fn();
    await expect(
      sendWithEmptyKeyRetry({
        patch: PATCH,
        desired: {},
        send,
        readLiveModel: () => Promise.resolve({ Tags: [] }),
        onRetry,
      })
    ).resolves.toBe('ok');
    expect(send.mock.calls.map(([p]) => p)).toEqual([PATCH, [...PATCH, { op: 'remove', path: '/Tags' }]]);
    expect(onRetry).toHaveBeenCalledWith([{ path: ['Tags'], exact: true, empty: 'list' }]);
  });

  it('propagates the retry\'s own refusal, without a third send', async () => {
    const second = validation(NAME_MSG);
    const send = vi.fn().mockRejectedValueOnce(validation(TAGS_MSG)).mockRejectedValueOnce(second);
    await expect(
      sendWithEmptyKeyRetry({
        patch: PATCH,
        desired: {},
        send,
        readLiveModel: () => Promise.resolve({ Tags: [], Name: '' }),
        onRetry: vi.fn(),
      })
    ).rejects.toBe(second);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('propagates the original error when no retry applies or the read fails', async () => {
    for (const readLiveModel of [
      () => Promise.resolve({ Tags: [{ Key: 'a', Value: 'b' }] }),
      () => Promise.resolve(undefined),
      () => Promise.reject(new Error('read failed')),
    ]) {
      const refusal = validation(TAGS_MSG);
      const send = vi.fn().mockRejectedValueOnce(refusal);
      await expect(
        sendWithEmptyKeyRetry({ patch: PATCH, desired: {}, send, readLiveModel, onRetry: vi.fn() })
      ).rejects.toBe(refusal);
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it('never reads for any other error', async () => {
    const other = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    const readLiveModel = vi.fn();
    await expect(
      sendWithEmptyKeyRetry({
        patch: PATCH,
        desired: {},
        send: vi.fn().mockRejectedValue(other),
        readLiveModel,
        onRetry: vi.fn(),
      })
    ).rejects.toBe(other);
    expect(readLiveModel).not.toHaveBeenCalled();
  });
});

describe('CloudControlProvider.update wiring (go-to-k/cdkd#7799)', () => {
  // An unlisted type: nothing in CC_READ_BACK_EMPTY_KEYS reads it up front.
  const TYPE = 'AWS::Logs::LogGroup';
  const LIVE = { LogGroupName: 'grp', RetentionInDays: 1, Tags: [] };
  let updateOutcomes: Array<'refuse' | 'refuse-name' | 'ok'>;

  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);
  // Calls made before the first UpdateResource: the happy path's cost.
  const callsBeforeFirstUpdate = (): string[] => {
    const names = mockCloudControlSend.mock.calls.map(([c]) => commandName(c));
    const first = names.indexOf('UpdateResourceCommand');
    return names.slice(0, first);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    updateOutcomes = [];
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify({}) });
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand': {
          const outcome = updateOutcomes.shift() ?? 'ok';
          if (outcome === 'refuse') return Promise.reject(validation(TAGS_MSG));
          if (outcome === 'refuse-name') return Promise.reject(validation(NAME_MSG));
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
        }
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent: {
              OperationStatus: 'SUCCESS',
              Identifier: 'grp',
              ResourceModel: JSON.stringify({ ...LIVE, RetentionInDays: 7 }),
            },
          });
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: { Identifier: 'grp', Properties: JSON.stringify(LIVE) },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  const run = () =>
    new CloudControlProvider().update(
      'Grp',
      'grp',
      TYPE,
      { LogGroupName: 'grp', RetentionInDays: 7 },
      { LogGroupName: 'grp', RetentionInDays: 1 }
    );

  it('sends one UpdateResource and reads nothing before it on the happy path', async () => {
    await run();
    expect(sentPatches()).toEqual([[{ op: 'add', path: '/RetentionInDays', value: 7 }]]);
    expect(callsBeforeFirstUpdate()).not.toContain('GetResourceCommand');
  });

  it('re-sends the patch once with remove /Tags after the refusal, then succeeds', async () => {
    updateOutcomes = ['refuse'];
    await expect(run()).resolves.toMatchObject({ physicalId: 'grp', wasReplaced: false });
    expect(sentPatches()).toEqual([
      [{ op: 'add', path: '/RetentionInDays', value: 7 }],
      [
        { op: 'add', path: '/RetentionInDays', value: 7 },
        { op: 'remove', path: '/Tags' },
      ],
    ]);
  });

  it('fails with the retry\'s refusal when Cloud Control refuses it too', async () => {
    updateOutcomes = ['refuse', 'refuse-name'];
    await expect(run()).rejects.toThrow('#/Name: expected minLength: 1, actual: 0');
    expect(sentPatches()).toHaveLength(2);
  });
});

describe('--remove-protection flip patches (go-to-k/cdkd#7799 sibling sites)', () => {
  const TYPE = 'AWS::DSQL::Cluster';
  const ENTRY = { property: 'DeletionProtectionEnabled', offValue: false, onValue: true };
  let refuseFirst: boolean;

  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

  beforeEach(() => {
    vi.clearAllMocks();
    refuseFirst = false;
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          if (refuseFirst) {
            refuseFirst = false;
            return Promise.reject(validation(TAGS_MSG));
          }
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'c1' } });
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: {
              Identifier: 'c1',
              Properties: JSON.stringify({ DeletionProtectionEnabled: true, Tags: [] }),
            },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  it('flips off with one UpdateResource and no read when Cloud Control accepts it', async () => {
    await expect(new CloudControlProvider().disableCcProtection('C', 'c1', TYPE, ENTRY)).resolves.toBe(
      true
    );
    expect(sentPatches()).toEqual([[{ op: 'add', path: '/DeletionProtectionEnabled', value: false }]]);
    expect(mockCloudControlSend.mock.calls.map(([c]) => commandName(c))).not.toContain(
      'GetResourceCommand'
    );
  });

  it('re-sends the flip-off once with remove /Tags after the refusal', async () => {
    refuseFirst = true;
    await expect(new CloudControlProvider().disableCcProtection('C', 'c1', TYPE, ENTRY)).resolves.toBe(
      true
    );
    expect(sentPatches()).toEqual([
      [{ op: 'add', path: '/DeletionProtectionEnabled', value: false }],
      [
        { op: 'add', path: '/DeletionProtectionEnabled', value: false },
        { op: 'remove', path: '/Tags' },
      ],
    ]);
  });

  it('re-sends the re-enable once with remove /Tags after the refusal', async () => {
    refuseFirst = true;
    await new CloudControlProvider().reEnableCcProtection('C', 'c1', TYPE, ENTRY);
    expect(sentPatches()).toEqual([
      [{ op: 'add', path: '/DeletionProtectionEnabled', value: true }],
      [
        { op: 'add', path: '/DeletionProtectionEnabled', value: true },
        { op: 'remove', path: '/Tags' },
      ],
    ]);
  });
});
