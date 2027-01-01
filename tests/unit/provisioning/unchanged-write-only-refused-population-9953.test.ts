import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { ccSend, cfnSend } = vi.hoisted(() => ({ ccSend: vi.fn(), cfnSend: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: ccSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: cfnSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});

import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import { markAppliedOnFailure } from '../../../src/provisioning/cloud-control/failed-update-marks.js';
import {
  sendWithoutRefusedUnchanged,
  unchangedResentKeys,
} from '../../../src/provisioning/cloud-control/unchanged-write-only-resend.js';
import {
  clearWriteOnlyPropertiesCache,
  getWriteOnlyKeysKeptWhenOmitted,
  writeOnlyKeysKeptWhenOmittedTable,
} from '../../../src/provisioning/write-only-properties.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

/**
 * The class behind go-to-k/cdkd#9953: an unchanged write-only key goes out again beside a changed
 * key of its row, and a handler that refuses it fails the update although the template did not
 * touch it. Every ordered pair of every row, so a new row is covered when it is added.
 */
const TABLE = [...writeOnlyKeysKeptWhenOmittedTable()];
const PAIRS = TABLE.flatMap(([type, { row }]) =>
  [...row].flatMap((changed) =>
    [...row].filter((key) => key !== changed).map((key) => ({ type, changed, unchanged: key }))
  )
);

/** AWS has not been shown to keep `key` when a patch changes `changed` without it. */
const needs = (type: string, key: string, changed: string): boolean => {
  const table = writeOnlyKeysKeptWhenOmittedTable().get(type)!;
  return (
    table.travelsWithEveryKey.has(key) || (table.needs.get(key) ?? []).includes(changed)
  );
};

const refusal = (type: string, message: string): Error =>
  new CloudControlOperationFailedError(
    `UPDATE failed for Res: Invalid request provided: ${message}`,
    type,
    'Res',
    'id-1',
    'InvalidRequest',
    'UPDATE'
  );

function patchFor(type: string, changed: string) {
  const row = [...writeOnlyKeysKeptWhenOmittedTable().get(type)!.row];
  const previous = Object.fromEntries(row.map((key) => [key, `old-${key}`]));
  const desired: Record<string, unknown> = { ...previous, [changed]: 'new' };
  const kept = getWriteOnlyKeysKeptWhenOmitted(type, desired, previous, new Set(row));
  const patch = row
    .filter((key) => key === changed || !kept.has(key))
    .map((key): JsonPatchOp => ({ op: 'add', path: `/${key}`, value: desired[key] }));
  return { patch, desired, previous };
}

/** A handler that refuses any patch holding `key`, and says so. */
function refusing(type: string, key: string) {
  const sent: string[][] = [];
  const send = (patch: readonly JsonPatchOp[]): Promise<string> => {
    sent.push(patch.map((op) => op.path));
    return sent.at(-1)!.includes(`/${key}`)
      ? Promise.reject(refusal(type, `${key} cannot be specified in this type of update`))
      : Promise.resolve('done');
  };
  return { sent, send };
}

describe('an unchanged write-only key AWS refuses is left out of one more send (go-to-k/cdkd#9953)', () => {
  it('has pairs to check', () => {
    expect(PAIRS.length).toBeGreaterThan(150);
    const sentTwice = PAIRS.filter(
      (p) =>
        !needs(p.type, p.unchanged, p.changed) &&
        patchFor(p.type, p.changed).patch.some((op) => op.path === `/${p.unchanged}`)
    );
    expect(sentTwice.length).toBeGreaterThan(30);
  });

  it.each(
    PAIRS.filter((p) => !needs(p.type, p.unchanged, p.changed)).map(
      (p) => [p.type, p.changed, p.unchanged] as const
    )
  )(
    '%s: a changed %s gets through when the unchanged %s is refused',
    async (type, changed, unchanged) => {
      const { patch, desired, previous } = patchFor(type, changed);
      const { sent, send } = refusing(type, unchanged);
      const keys = unchangedResentKeys(type, patch, desired, previous, undefined);
      await expect(sendWithoutRefusedUnchanged(patch, { unchanged: keys, debug: () => undefined }, send)).resolves.toBe(
        'done'
      );
      expect(sent.at(-1)).toContain(`/${changed}`);
      expect(sent.length).toBe(patch.some((op) => op.path === `/${unchanged}`) ? 2 : 1);
    }
  );

  it.each(PAIRS.map((p) => [p.type, p.changed, p.unchanged] as const))(
    '%s: a refusal of the changed %s is not hidden, nor is one of an unsettled %s',
    async (type, changed, unchanged) => {
      const { patch, desired, previous } = patchFor(type, changed);
      const keys = unchangedResentKeys(type, patch, desired, previous, undefined);
      expect(keys).not.toContain(changed);
      const { sent, send } = refusing(type, changed);
      await expect(
        sendWithoutRefusedUnchanged(patch, { unchanged: keys, debug: () => undefined }, send)
      ).rejects.toThrow(changed);
      expect(sent.length).toBe(1);
      const unsettled = { unsettledProperties: new Set([unchanged]) };
      expect(unchangedResentKeys(type, patch, desired, previous, unsettled)).not.toContain(unchanged);
    }
  );

  it('never leaves out a key whose omission beside the changed one was not measured', () => {
    const pairs = PAIRS.filter((p) => needs(p.type, p.unchanged, p.changed));
    expect(pairs.length).toBeGreaterThan(0);
    for (const { type, changed, unchanged } of pairs) {
      const { patch, desired, previous } = patchFor(type, changed);
      expect(unchangedResentKeys(type, patch, desired, previous, undefined)).not.toContain(
        unchanged
      );
    }
  });

  it.each([
    'Error occurred while GetObject. S3 Error Code: PermanentRedirect. S3 Error Message: moved',
    'The Code cannot be found in the bucket',
  ])('takes no word of another refusal for a key: %s', async (message) => {
    const send = vi.fn().mockRejectedValue(refusal('AWS::Lambda::Function', message));
    const patch: JsonPatchOp[] = [
      { op: 'add', path: '/Code', value: {} },
      { op: 'add', path: '/Architectures', value: ['arm64'] },
    ];
    await expect(
      sendWithoutRefusedUnchanged(patch, { unchanged: ['Code'], debug: () => undefined }, send)
    ).rejects.toThrow(message);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps the first refusal in the message when the second send fails too', async () => {
    const type = 'AWS::AmazonMQ::Broker';
    const send = vi
      .fn()
      .mockRejectedValueOnce(refusal(type, 'Users cannot be specified in this type of update'))
      .mockRejectedValueOnce(refusal(type, 'Revision 9 not found'));
    const patch: JsonPatchOp[] = [
      { op: 'add', path: '/Users', value: [] },
      { op: 'add', path: '/Configuration', value: {} },
    ];
    const error = await sendWithoutRefusedUnchanged(patch, { unchanged: ['Users'], debug: () => undefined }, send).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(error?.message).toMatch(/Revision 9 not found[\s\S]*Users cannot be specified/);
  });

  it('marks what the attempts touched, except the refused unchanged key', async () => {
    const type = 'AWS::AmazonMQ::Broker';
    const patch: JsonPatchOp[] = [
      { op: 'add', path: '/Users', value: [] },
      { op: 'add', path: '/Configuration', value: {} },
    ];
    const marksAfter = async (...messages: string[]): Promise<string[]> => {
      const marked = new Set<string>();
      const marks = { markUnsettled: (key: string) => void marked.add(key) };
      const send = async (ops: readonly JsonPatchOp[], held: typeof marks | undefined) => {
        for (const op of ops) held?.markUnsettled?.(op.path.slice(1));
        throw refusal(type, messages.shift()!);
      };
      await expect(
        sendWithoutRefusedUnchanged(
          patch,
          { unchanged: ['Users'], debug: () => undefined, marks },
          send as never
        )
      ).rejects.toThrow();
      return [...marked].sort();
    };
    expect(await marksAfter('Users cannot be specified here', 'Revision 9 not found')).toEqual([
      'Configuration',
    ]);
    expect(await marksAfter('Revision 9 not found')).toEqual(['Configuration', 'Users']);
  });

  it('marks an accepted first send when a later step of the update fails', async () => {
    const marks = { markUnsettled: vi.fn() };
    const patch: JsonPatchOp[] = [
      { op: 'add', path: '/Users', value: [] },
      { op: 'add', path: '/Configuration', value: {} },
    ];
    const update = async () => {
      await sendWithoutRefusedUnchanged(
        patch,
        { unchanged: ['Users'], debug: () => undefined, marks },
        () => Promise.resolve('done')
      );
      throw new Error('a later step failed');
    };
    await expect(markAppliedOnFailure(update(), marks)).rejects.toThrow('later step');
    expect(marks.markUnsettled.mock.calls).toEqual([['Users'], ['Configuration']]);
  });

  it('keeps a mark only the second send made', async () => {
    const markUnsettled = vi.fn();
    const send = vi
      .fn()
      .mockRejectedValueOnce(refusal('AWS::AmazonMQ::Broker', 'Users cannot be specified'))
      .mockImplementationOnce(async (_ops: unknown, marks: { markUnsettled: (k: string) => void }) => {
        marks.markUnsettled('Configuration');
        throw new Error('timed out');
      });
    const patch: JsonPatchOp[] = [
      { op: 'add', path: '/Users', value: [] },
      { op: 'add', path: '/Configuration', value: {} },
    ];
    await expect(
      sendWithoutRefusedUnchanged(
        patch,
        { unchanged: ['Users'], debug: () => undefined, marks: { markUnsettled } },
        send
      )
    ).rejects.toThrow('timed out');
    expect(markUnsettled.mock.calls).toEqual([['Configuration']]);
  });

  it.each(['Throttling', 'AccessDenied', 'InternalFailure'])(
    'sends once for a %s, whatever it says about the key',
    async (code) => {
      const error = new CloudControlOperationFailedError(
        'UPDATE failed for Res: Users cannot be updated',
        'AWS::AmazonMQ::Broker',
        'Res',
        'id-1',
        code,
        'UPDATE'
      );
      const send = vi.fn().mockRejectedValue(error);
      const patch: JsonPatchOp[] = [
        { op: 'add', path: '/Users', value: [] },
        { op: 'add', path: '/Configuration', value: {} },
      ];
      await expect(
        sendWithoutRefusedUnchanged(patch, { unchanged: ['Users'], debug: () => undefined }, send)
      ).rejects.toThrow('Users cannot be updated');
      expect(send).toHaveBeenCalledTimes(1);
    }
  );

  it('sends once when nothing else is in the patch', async () => {
    const send = vi
      .fn()
      .mockRejectedValue(refusal('AWS::AmazonMQ::Broker', 'Users cannot be specified'));
    await expect(
      sendWithoutRefusedUnchanged(
        [{ op: 'add', path: '/Users', value: [] }],
        { unchanged: ['Users'], debug: () => undefined },
        send
      )
    ).rejects.toThrow('Users');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('never takes a secret reference for unchanged: its version may have moved', () => {
    const previous = { Users: '{{resolve:secretsmanager:s:SecretString:u}}', Logs: {} };
    const desired = { Users: 'resolved', Logs: { General: true } };
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/Users', value: 'resolved' }];
    expect(unchangedResentKeys('AWS::AmazonMQ::Broker', patch, desired, previous, undefined)).toEqual(
      []
    );
  });

  it('leaves out nothing in a shape the row was not measured for', () => {
    const type = 'AWS::SageMaker::InferenceComponent';
    const previous = { Specification: { ModelName: 'a' }, RuntimeConfig: { CopyCount: 1 } };
    const desired = { ...previous, Specification: { ModelName: 'b' } };
    const patch: JsonPatchOp[] = [
      { op: 'add', path: '/Specification', value: {} },
      { op: 'add', path: '/RuntimeConfig', value: {} },
    ];
    expect(unchangedResentKeys(type, patch, desired, previous, undefined)).toEqual([]);
  });

  it('sends once for a refusal that names no unchanged key', async () => {
    const send = vi.fn().mockRejectedValue(refusal('AWS::AmazonMQ::Broker', 'Revision 9 not found'));
    const patch: JsonPatchOp[] = [
      { op: 'add', path: '/Users', value: [] },
      { op: 'add', path: '/Logs', value: {} },
    ];
    await expect(
      sendWithoutRefusedUnchanged(patch, { unchanged: ['Users'], debug: () => undefined }, send)
    ).rejects.toThrow('Revision 9');
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('CloudControlProvider.update sends again without the refused key', () => {
  const TYPE = 'AWS::AmazonMQ::Broker';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Updates an ActiveMQ broker on a handler that refuses `Users`; returns each patch's paths. */
  async function updateRefusingUsers(unsettled?: ReadonlySet<string>) {
    const live: Record<string, unknown> = { EngineType: 'ACTIVEMQ' };
    const patches: JsonPatchOp[][] = [];
    cfnSend.mockResolvedValue({
      Schema: JSON.stringify({
        writeOnlyProperties: ['/properties/Users', '/properties/Configuration'],
      }),
    });
    ccSend.mockImplementation((command: { constructor: { name: string }; input: never }) => {
      const { PatchDocument } = command.input as { PatchDocument?: string };
      switch (command.constructor.name) {
        case 'UpdateResourceCommand':
          patches.push(JSON.parse(PatchDocument!) as JsonPatchOp[]);
          return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
        case 'GetResourceRequestStatusCommand': {
          const refused = patches.at(-1)!.some((op) => op.path === '/Users');
          return Promise.resolve({
            ProgressEvent: refused
              ? {
                  OperationStatus: 'FAILED',
                  ErrorCode: 'InvalidRequest',
                  StatusMessage: 'Invalid request provided: Users cannot be specified in this type of update',
                }
              : { OperationStatus: 'SUCCESS', Identifier: 'c-1' },
          });
        }
        default:
          return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(live) } });
      }
    });
    const bag = { EngineType: 'ACTIVEMQ', Users: [{ Username: 'u', Password: 'Plum-42' }] };
    const update = new CloudControlProvider().update(
      'Db',
      'c-1',
      TYPE,
      { ...bag, Configuration: { Id: 'c', Revision: 2 } },
      { ...bag, Configuration: { Id: 'c', Revision: 1 } },
      unsettled === undefined ? undefined : { unsettledProperties: unsettled }
    );
    const settled = update.then(
      (result) => ({ result, error: undefined }),
      (error: unknown) => ({ result: undefined, error: error as Error })
    );
    await vi.advanceTimersByTimeAsync(60_000);
    return {
      ...(await settled),
      paths: patches.map((patch) => patch.map((op) => op.path).sort()),
    };
  }

  it('completes the change of the sibling', async () => {
    const { result, paths } = await updateRefusingUsers();
    expect(result?.physicalId).toBe('c-1');
    // The key the second patch left out was not written.
    expect(JSON.stringify(result)).not.toContain('Users');
    expect(paths).toEqual([['/Configuration', '/Users'], ['/Configuration']]);
  });

  it('reports the refusal of a key AWS may not hold', async () => {
    const { error, paths } = await updateRefusingUsers(new Set(['Users']));
    expect(error?.message).toContain('Users cannot be specified');
    expect(paths.every((patch) => patch.includes('/Users'))).toBe(true);
  });
});
