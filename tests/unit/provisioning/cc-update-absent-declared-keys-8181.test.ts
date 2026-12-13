/**
 * go-to-k/cdkd#8181: a Cloud Control update refused for a top-level required
 * key the READ model never returns (`AWS::IAM::VirtualMFADevice` `Users`) is
 * re-sent once with the declared, unchanged value; a `drift --revert` removal
 * of a key the live model lacks warns.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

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
  absentDeclaredKeyAdds,
  absentDeclaredKeyResender,
  requiredTopLevelKeysNamedIn,
  type AbsentKeySchema,
} from '../../../src/provisioning/cloud-control/update-absent-declared-keys.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearRemovableMembersCache } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';

const MFA = 'AWS::IAM::VirtualMFADevice';
/** The measured refusal text (#8171 lane, us-east-1, 2026-12-12). */
const USERS_REFUSAL = 'Model validation failed (#: required key [Users] not found)';
const validation = (text: string): Error =>
  Object.assign(new Error(text), { name: 'ValidationException' });
const failed = (text: string, logicalId = 'R'): Error =>
  Object.assign(new Error(`UPDATE failed for ${logicalId}: ${text}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: 'UPDATE',
  });

/** The MFA device's read model, as measured: no Users, no Tags. */
const MFA_LIVE = {
  Path: '/',
  SerialNumber: 'arn:aws:iam::123456789012:mfa/dev',
  VirtualMfaDeviceName: 'dev',
};
const MFA_SCHEMA: AbsentKeySchema = {
  createOnly: [['Base32StringSeed'], ['Path'], ['VirtualMfaDeviceName']],
  readOnly: [['SerialNumber']],
};

describe('requiredTopLevelKeysNamedIn (go-to-k/cdkd#8181)', () => {
  it('reads the synchronous refusal and the FAILED event alike', () => {
    expect(requiredTopLevelKeysNamedIn(validation(USERS_REFUSAL))).toEqual(['Users']);
    expect(requiredTopLevelKeysNamedIn(failed(USERS_REFUSAL))).toEqual(['Users']);
  });

  it('names every top-level key, once each', () => {
    const text =
      'Model validation failed (#: required key [A] not found\n#: required key [B] not found\n#: required key [A] not found)';
    expect(requiredTopLevelKeysNamedIn(validation(text))).toEqual(['A', 'B']);
  });

  it('ignores a nested member, other errors, and a logical id spelling the text', () => {
    expect(
      requiredTopLevelKeysNamedIn(
        validation('Model validation failed (#/Config: required key [Users] not found)')
      )
    ).toEqual([]);
    expect(requiredTopLevelKeysNamedIn(Object.assign(new Error(USERS_REFUSAL), { name: 'X' }))).toEqual([]);
    expect(
      requiredTopLevelKeysNamedIn(
        Object.assign(new Error(USERS_REFUSAL), {
          name: 'CloudControlOperationFailedError',
          ccOperation: 'CREATE',
        })
      )
    ).toEqual([]);
    expect(requiredTopLevelKeysNamedIn(failed('timed out', USERS_REFUSAL))).toEqual([]);
    expect(requiredTopLevelKeysNamedIn('text')).toEqual([]);
    // A pointer glued to a name is not the top level.
    expect(
      requiredTopLevelKeysNamedIn(validation('Model validation failed (A#: required key [Users] not found)'))
    ).toEqual([]);
  });
});

describe('absentDeclaredKeyAdds: every predicate (go-to-k/cdkd#8181)', () => {
  const desired = { Users: ['u'], Tags: [{ Key: 'k', Value: 'v2' }] };
  const base = {
    patch: [{ op: 'replace', path: '/Tags', value: desired.Tags }] as JsonPatchOp[],
    desired,
    previous: { Users: ['u'], Tags: [{ Key: 'k', Value: 'v' }] },
    live: MFA_LIVE,
    writeOnly: new Set<string>(),
    schema: MFA_SCHEMA,
  };

  it('re-adds a declared, unchanged key the live model lacks', () => {
    expect(absentDeclaredKeyAdds(['Users'], base)).toEqual([
      { op: 'add', path: '/Users', value: ['u'] },
    ]);
  });

  it.each([
    ['a changed value', { previous: { Users: ['other'] } }],
    ['a key the previous side lacks', { previous: {} }],
    ['an undeclared key', { desired: { Tags: desired.Tags } }],
    ['an empty declared value', { desired: { Users: [] }, previous: { Users: [] } }],
    ['a key the live model holds', { live: { ...MFA_LIVE, Users: ['u'] } }],
    ['a failed live read', { live: undefined }],
    ['a failed schema lookup', { schema: undefined }],
    ['a key the patch writes', { patch: [{ op: 'add', path: '/Users/0', value: 'u' }] }],
    ['a write-only key', { writeOnly: new Set(['Users']) }],
    ['a key over a create-only path', { schema: { ...MFA_SCHEMA, createOnly: [['Users', 'x']] } }],
    ['a read-only key', { schema: { ...MFA_SCHEMA, readOnly: [['Users']] } }],
  ] as const)('re-adds nothing for %s', (_name, override) => {
    expect(absentDeclaredKeyAdds(['Users'], { ...base, ...override } as typeof base)).toBeUndefined();
  });

  it('re-adds nothing when ANY named key fails a predicate', () => {
    expect(absentDeclaredKeyAdds(['Users', 'Path'], base)).toBeUndefined();
  });
});

describe('absentDeclaredKeyResender: one extra send at most (go-to-k/cdkd#8181)', () => {
  const make = (send: (patch: readonly JsonPatchOp[]) => Promise<string>) => {
    const onResend = vi.fn();
    const wrapped = absentDeclaredKeyResender({
      desired: { Users: ['u'], Other: 'o', Tags: [] },
      previous: { Users: ['u'], Other: 'o', Tags: [{ Key: 'k', Value: 'v' }] },
      writeOnly: new Set(),
      schema: () => Promise.resolve(MFA_SCHEMA),
      readLiveModel: () => Promise.resolve(MFA_LIVE),
      send,
      onResend,
    });
    return { wrapped, onResend };
  };
  const tagsOp: JsonPatchOp = { op: 'remove', path: '/Tags' };
  const usersOp: JsonPatchOp = { op: 'add', path: '/Users', value: ['u'] };

  it('re-sends once with the declared key and returns that result', async () => {
    const send = vi
      .fn<(p: readonly JsonPatchOp[]) => Promise<string>>()
      .mockRejectedValueOnce(validation(USERS_REFUSAL))
      .mockResolvedValueOnce('ok');
    const { wrapped, onResend } = make(send);
    await expect(wrapped([tagsOp])).resolves.toBe('ok');
    expect(send.mock.calls.map(([p]) => p)).toEqual([[tagsOp], [tagsOp, usersOp]]);
    expect(onResend).toHaveBeenCalledWith(['Users']);
  });

  it('never re-sends twice: a second refusal propagates', async () => {
    const send = vi
      .fn<(p: readonly JsonPatchOp[]) => Promise<string>>()
      .mockRejectedValue(validation(USERS_REFUSAL));
    const { wrapped } = make(send);
    await expect(wrapped([tagsOp])).rejects.toThrow(USERS_REFUSAL);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('the learned op rides a later attempt of an outer retry, with no extra send of its own', async () => {
    const other = validation('Model validation failed (#/Tags: expected minimum item count: 1, found: 0)');
    const send = vi
      .fn<(p: readonly JsonPatchOp[]) => Promise<string>>()
      .mockRejectedValueOnce(validation(USERS_REFUSAL))
      .mockRejectedValueOnce(other)
      .mockRejectedValueOnce(validation(USERS_REFUSAL));
    const { wrapped } = make(send);
    await expect(wrapped([tagsOp])).rejects.toBe(other);
    // The outer retry's next attempt (a different patch) carries /Users.
    const retried: JsonPatchOp[] = [{ op: 'add', path: '/Tags', value: [] }];
    await expect(wrapped(retried)).rejects.toThrow(USERS_REFUSAL);
    expect(send.mock.calls.map(([p]) => p)).toEqual([
      [tagsOp],
      [tagsOp, usersOp],
      [retried[0], usersOp],
    ]);
  });

  it('a later attempt refused for ANOTHER qualifying key is not re-sent again', async () => {
    const other = validation('Model validation failed (#/Tags: bad)');
    const send = vi
      .fn<(p: readonly JsonPatchOp[]) => Promise<string>>()
      .mockRejectedValueOnce(validation(USERS_REFUSAL))
      .mockRejectedValueOnce(other)
      .mockRejectedValueOnce(validation('Model validation failed (#: required key [Other] not found)'));
    const { wrapped } = make(send);
    await expect(wrapped([tagsOp])).rejects.toBe(other);
    await expect(wrapped([tagsOp])).rejects.toThrow('required key [Other]');
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('a later attempt already writing the learned path does not send it twice', async () => {
    const send = vi
      .fn<(p: readonly JsonPatchOp[]) => Promise<string>>()
      .mockRejectedValueOnce(validation(USERS_REFUSAL))
      .mockRejectedValueOnce(validation('Model validation failed (#/Tags: bad)'))
      .mockResolvedValueOnce('ok');
    const { wrapped } = make(send);
    await expect(wrapped([tagsOp])).rejects.toThrow('#/Tags');
    const own: JsonPatchOp = { op: 'add', path: '/Users', value: ['u'] };
    await expect(wrapped([tagsOp, own])).resolves.toBe('ok');
    expect(send.mock.calls[2]![0]).toEqual([tagsOp, own]);
  });

  it('a later attempt writing UNDER the learned key does not get the whole-key add', async () => {
    const send = vi
      .fn<(p: readonly JsonPatchOp[]) => Promise<string>>()
      .mockRejectedValueOnce(validation(USERS_REFUSAL))
      .mockRejectedValueOnce(validation('Model validation failed (#/Tags: bad)'))
      .mockResolvedValueOnce('ok');
    const { wrapped } = make(send);
    await expect(wrapped([tagsOp])).rejects.toThrow('#/Tags');
    const member: JsonPatchOp = { op: 'add', path: '/Users/0', value: 'u' };
    await expect(wrapped([tagsOp, member])).resolves.toBe('ok');
    expect(send.mock.calls[2]![0]).toEqual([tagsOp, member]);
  });

  it('passes any other refusal through untouched', async () => {
    const error = validation('Model validation failed (#/Tags: bad)');
    const send = vi.fn<(p: readonly JsonPatchOp[]) => Promise<string>>().mockRejectedValue(error);
    const { wrapped } = make(send);
    await expect(wrapped([tagsOp])).rejects.toBe(error);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a throwing live read propagates the original refusal', async () => {
    const send = vi
      .fn<(p: readonly JsonPatchOp[]) => Promise<string>>()
      .mockRejectedValue(validation(USERS_REFUSAL));
    const wrapped = absentDeclaredKeyResender({
      desired: { Users: ['u'] },
      previous: { Users: ['u'] },
      writeOnly: new Set(),
      schema: () => Promise.resolve(MFA_SCHEMA),
      readLiveModel: () => Promise.reject(new Error('throttled')),
      send,
      onResend: vi.fn(),
    });
    await expect(wrapped([tagsOp])).rejects.toThrow(USERS_REFUSAL);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('CloudControlProvider.update re-sends a required key the read model omits (go-to-k/cdkd#8181)', () => {
  const SCHEMA = {
    typeName: MFA,
    properties: {
      VirtualMfaDeviceName: { type: 'string' },
      Path: { type: 'string' },
      Base32StringSeed: { type: 'string' },
      SerialNumber: { type: 'string' },
      Users: { type: 'array', items: { type: 'string' } },
      Tags: {
        type: 'array',
        items: {
          type: 'object',
          properties: { Key: { type: 'string' }, Value: { type: 'string' } },
          required: ['Key', 'Value'],
        },
      },
    },
    required: ['Users'],
    createOnlyProperties: [
      '/properties/VirtualMfaDeviceName',
      '/properties/Path',
      '/properties/Base32StringSeed',
    ],
    readOnlyProperties: ['/properties/SerialNumber'],
    primaryIdentifier: ['/properties/SerialNumber'],
  };
  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);
  let live: Record<string, unknown>;
  /** The key Cloud Control's model validation names, and how it reports it. */
  let refusedKey: string;
  let asFailedEvent: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    clearRemovableMembersCache();
    live = { ...MFA_LIVE };
    refusedKey = 'Users';
    asFailedEvent = false;
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand': {
          const patch = JSON.parse(
            (cmd as { input: { PatchDocument: string } }).input.PatchDocument
          ) as JsonPatchOp[];
          // Cloud Control's model validation over the READ model + patch.
          if (!(refusedKey in live) && !patch.some((op) => op.path === `/${refusedKey}`)) {
            const text = `Model validation failed (#: required key [${refusedKey}] not found)`;
            if (!asFailedEvent) return Promise.reject(validation(text));
            return Promise.resolve({ ProgressEvent: { RequestToken: `fail:${text}` } });
          }
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
        }
        case 'GetResourceRequestStatusCommand': {
          const token = (cmd as { input: { RequestToken: string } }).input.RequestToken;
          return Promise.resolve({
            ProgressEvent: token.startsWith('fail:')
              ? {
                  OperationStatus: 'FAILED',
                  ErrorCode: 'InvalidRequest',
                  StatusMessage: token.slice('fail:'.length),
                }
              : { OperationStatus: 'SUCCESS', Identifier: MFA_LIVE.SerialNumber },
          });
        }
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: {
              Identifier: MFA_LIVE.SerialNumber,
              Properties: JSON.stringify(live),
            },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  const declared = { VirtualMfaDeviceName: 'dev', Users: ['u'] };

  it('a Tags-only change is re-sent once with add /Users', async () => {
    const result = await new CloudControlProvider().update(
      'Mfa',
      MFA_LIVE.SerialNumber,
      MFA,
      { ...declared, Tags: [{ Key: 'k', Value: 'v2' }] },
      { ...declared, Tags: [{ Key: 'k', Value: 'v' }] }
    );
    const patches = sentPatches();
    expect(patches).toHaveLength(2);
    expect(patches[0]!.some((op) => op.path === '/Users')).toBe(false);
    expect(patches[1]).toContainEqual({ op: 'add', path: '/Users', value: ['u'] });
    // #8171's proof sees the re-sent key as written.
    expect(result.sentTopLevelKeys).toContain('Users');
  });

  it('a refusal in the FAILED event is re-sent the same way', async () => {
    asFailedEvent = true;
    await new CloudControlProvider().update(
      'Mfa',
      MFA_LIVE.SerialNumber,
      MFA,
      { ...declared, Tags: [{ Key: 'k', Value: 'v2' }] },
      { ...declared, Tags: [{ Key: 'k', Value: 'v' }] }
    );
    const patches = sentPatches();
    expect(patches).toHaveLength(2);
    expect(patches[1]).toContainEqual({ op: 'add', path: '/Users', value: ['u'] });
  });

  it('a named key the schema makes create-only is never re-added (the provider reads the schema)', async () => {
    refusedKey = 'VirtualMfaDeviceName';
    const { VirtualMfaDeviceName: _name, ...withoutName } = MFA_LIVE;
    live = { ...withoutName, Users: ['u'] };
    await expect(
      new CloudControlProvider().update(
        'Mfa',
        MFA_LIVE.SerialNumber,
        MFA,
        { ...declared, Tags: [{ Key: 'k', Value: 'v2' }] },
        { ...declared, Tags: [{ Key: 'k', Value: 'v' }] }
      )
    ).rejects.toThrow(/required key \[VirtualMfaDeviceName\]/);
    expect(sentPatches()).toHaveLength(1);
  });

  describe('a #8098 confirmation re-run inside the same update() (go-to-k/cdkd#8181 review)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('shares the one re-send: the re-run sends the learned key up front, never a second refusal', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      live = { ...MFA_LIVE, Tags: [{ Key: 'k', Value: 'v' }] };
      const base = mockCloudControlSend.getMockImplementation()!;
      let accepted = 0;
      mockCloudControlSend.mockImplementation((cmd: unknown) => {
        const out = base(cmd) as Promise<unknown>;
        if (commandName(cmd) !== 'UpdateResourceCommand') return out;
        return out.then((value) => {
          // The first accepted write lands late (never, here); the re-run's lands.
          accepted += 1;
          if (accepted >= 2) live = { ...live, Tags: [{ Key: 'k', Value: 'v2' }] };
          return value;
        });
      });
      const provider = new CloudControlProvider();
      provider.sleep = async (ms: number) => {
        vi.setSystemTime(Date.now() + ms);
      };
      await provider.update(
        'Mfa',
        MFA_LIVE.SerialNumber,
        MFA,
        { ...declared, Tags: [{ Key: 'k', Value: 'v2' }] },
        { ...declared, Tags: [{ Key: 'k', Value: 'v' }] },
        { unsettledProperties: new Set(['Tags']) }
      );
      const patches = sentPatches();
      // Run 1: refused, then re-sent with /Users. Run 2 (the #8098 re-send): /Users up front.
      expect(patches).toHaveLength(3);
      expect(patches[0]!.some((op) => op.path === '/Users')).toBe(false);
      expect(patches[1]).toContainEqual({ op: 'add', path: '/Users', value: ['u'] });
      expect(patches[2]).toContainEqual({ op: 'add', path: '/Users', value: ['u'] });
    });
  });

  it('a rollback replay (replayingState) re-sends too', async () => {
    await new CloudControlProvider().update(
      'Mfa',
      MFA_LIVE.SerialNumber,
      MFA,
      { ...declared, Tags: [{ Key: 'k', Value: 'v' }] },
      { ...declared, Tags: [{ Key: 'k', Value: 'v2' }] },
      { replayingState: true }
    );
    expect(sentPatches()).toHaveLength(2);
  });

  it('a successful update sends exactly what it sent before (nothing up front)', async () => {
    live = { ...MFA_LIVE, Users: ['u'] };
    await new CloudControlProvider().update(
      'Mfa',
      MFA_LIVE.SerialNumber,
      MFA,
      { ...declared, Tags: [{ Key: 'k', Value: 'v2' }] },
      { ...declared, Tags: [{ Key: 'k', Value: 'v' }] }
    );
    const patches = sentPatches();
    expect(patches).toHaveLength(1);
    expect(patches[0]!.some((op) => op.path === '/Users')).toBe(false);
  });

  it('a CHANGED Users is in the patch itself, so nothing is re-sent', async () => {
    await expect(
      new CloudControlProvider().update(
        'Mfa',
        MFA_LIVE.SerialNumber,
        MFA,
        { ...declared, Users: ['u2'], Tags: [{ Key: 'k', Value: 'v2' }] },
        { ...declared, Tags: [{ Key: 'k', Value: 'v' }] }
      )
    ).resolves.toBeDefined();
    // The patch itself writes /Users (a change), so no refusal and no re-send.
    expect(sentPatches()).toHaveLength(1);
  });
});
