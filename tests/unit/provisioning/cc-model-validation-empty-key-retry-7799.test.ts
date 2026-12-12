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
  clearRemovableMembersCache,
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

  // go-to-k/cdkd#8078: the live model is read once BEFORE the send, and the
  // undeclared empty members it holds are removed up front. The refusal retry
  // below is exercised with that read failed (`undefined`), as under a
  // throttled GetResource, and over values the pre-send pass leaves alone.
  const afterFailedPreRead = (model: Record<string, unknown>) =>
    vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(model);

  it('reads once before the send and sends the patch as is when nothing is empty', async () => {
    const send = vi.fn().mockResolvedValue('ok');
    const readLiveModel = vi.fn().mockResolvedValue({ Tags: [{ Key: 'a', Value: 'b' }] });
    await expect(
      sendWithEmptyKeyRetry({ patch: PATCH, desired: {}, send, readLiveModel, onRetry: vi.fn() })
    ).resolves.toBe('ok');
    expect(send.mock.calls.map(([p]) => p)).toEqual([PATCH]);
    expect(readLiveModel).toHaveBeenCalledTimes(1);
  });

  it('removes the undeclared empty members before the first send (go-to-k/cdkd#8078)', async () => {
    const send = vi.fn().mockResolvedValue('ok');
    await expect(
      sendWithEmptyKeyRetry({
        patch: PATCH,
        desired: {},
        send,
        readLiveModel: () => Promise.resolve({ Tags: [], Name: '' }),
        removable: () => Promise.resolve(() => true),
        onRetry: vi.fn(),
      })
    ).resolves.toBe('ok');
    expect(send.mock.calls.map(([p]) => p)).toEqual([
      [...PATCH, { op: 'remove', path: '/Tags' }, { op: 'remove', path: '/Name' }],
    ]);
  });

  it('re-sends once with the remove and reports it', async () => {
    const send = vi.fn().mockRejectedValueOnce(validation(TAGS_MSG)).mockResolvedValueOnce('ok');
    const onRetry = vi.fn();
    await expect(
      sendWithEmptyKeyRetry({
        patch: PATCH,
        desired: {},
        send,
        readLiveModel: afterFailedPreRead({ Tags: [] }),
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
        readLiveModel: afterFailedPreRead({ Tags: [], Name: '' }),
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

  it('never reads again for any other error', async () => {
    const other = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    const readLiveModel = vi.fn().mockResolvedValue(undefined);
    await expect(
      sendWithEmptyKeyRetry({
        patch: PATCH,
        desired: {},
        send: vi.fn().mockRejectedValue(other),
        readLiveModel,
        onRetry: vi.fn(),
      })
    ).rejects.toBe(other);
    // The pre-send read alone.
    expect(readLiveModel).toHaveBeenCalledTimes(1);
  });
});

describe('CloudControlProvider.update wiring (go-to-k/cdkd#7799)', () => {
  // An unlisted type: nothing in CC_READ_BACK_EMPTY_KEYS reads it up front.
  const TYPE = 'AWS::Logs::LogGroup';
  const LIVE = { LogGroupName: 'grp', RetentionInDays: 1, Tags: [] };
  let updateOutcomes: Array<'refuse' | 'refuse-name' | 'ok'>;
  // The first GetResource is refused (the pre-send read fails; a throttle
  // would be retried, go-to-k/cdkd#8073), so the refusal retry removes the member.
  let preReadRefused: boolean;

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
    preReadRefused = false;
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        properties: {
          LogGroupName: { type: 'string' },
          RetentionInDays: { type: 'integer' },
          Tags: { type: 'array' },
        },
      }),
    });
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
          if (preReadRefused) {
            preReadRefused = false;
            return Promise.reject(
              Object.assign(new Error('not authorized to perform cloudformation:GetResource'), {
                name: 'AccessDeniedException',
              })
            );
          }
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

  it('sends one UpdateResource, already without the live empty Tags (go-to-k/cdkd#8078)', async () => {
    await run();
    expect(sentPatches()).toEqual([
      [
        { op: 'add', path: '/RetentionInDays', value: 7 },
        { op: 'remove', path: '/Tags' },
      ],
    ]);
    expect(callsBeforeFirstUpdate().filter((n) => n === 'GetResourceCommand')).toHaveLength(1);
  });

  it('re-sends the patch once with remove /Tags after the refusal, then succeeds', async () => {
    preReadRefused = true;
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
    preReadRefused = true;
    updateOutcomes = ['refuse', 'refuse-name'];
    await expect(run()).rejects.toThrow('#/Name: expected minLength: 1, actual: 0');
    expect(sentPatches()).toHaveLength(2);
  });
});

describe('--remove-protection flip patches (go-to-k/cdkd#7799 sibling sites)', () => {
  const TYPE = 'AWS::DSQL::Cluster';
  const ENTRY = { property: 'DeletionProtectionEnabled', offValue: false, onValue: true };
  let refuseFirst: boolean;
  let preReadRefused: boolean;

  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

  beforeEach(() => {
    vi.clearAllMocks();
    refuseFirst = false;
    preReadRefused = false;
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        properties: { DeletionProtectionEnabled: { type: 'boolean' }, Tags: { type: 'array' } },
      }),
    });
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
          if (preReadRefused) {
            preReadRefused = false;
            return Promise.reject(
              Object.assign(new Error('not authorized to perform cloudformation:GetResource'), {
                name: 'AccessDeniedException',
              })
            );
          }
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

  it('flips off with one UpdateResource, already without the live empty Tags (go-to-k/cdkd#8078)', async () => {
    await expect(new CloudControlProvider().disableCcProtection('C', 'c1', TYPE, ENTRY)).resolves.toBe(
      true
    );
    expect(sentPatches()).toEqual([
      [
        { op: 'add', path: '/DeletionProtectionEnabled', value: false },
        { op: 'remove', path: '/Tags' },
      ],
    ]);
  });

  it('re-sends the flip-off once with remove /Tags after the refusal', async () => {
    preReadRefused = true;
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
    preReadRefused = true;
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
