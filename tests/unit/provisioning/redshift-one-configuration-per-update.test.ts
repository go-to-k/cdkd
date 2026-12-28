import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const cloudControlSend = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: cloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: () => Promise.reject(new Error('offline')) },
  }),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { sendResentValuesApart } from '../../../src/provisioning/cloud-control/lone-configuration-resend.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const TYPE = 'AWS::RedshiftServerless::Namespace';
const REFERENCE = '{{resolve:secretsmanager:db:SecretString:password}}';
const mask = (text: string): string => text.replaceAll('made-up-pw', '***');
const password: JsonPatchOp = { op: 'add', path: '/AdminUserPassword', value: 'made-up-pw' };
const roles: JsonPatchOp = { op: 'add', path: '/IamRoles', value: ['role-2'] };
const refused = (text = "Can't update multiple configurations at the same time for namespace ns") =>
  Object.assign(new Error(`UPDATE failed for Ns: ${text}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: 'UPDATE',
  });

async function drive(args: {
  type?: string;
  patch?: JsonPatchOp[];
  previousPassword?: unknown;
  unsettled?: ReadonlySet<string>;
  answer: (ops: readonly JsonPatchOp[], call: number) => unknown;
}) {
  const sent: string[][] = [];
  const onOwnApplied = vi.fn();
  const onSplit = vi.fn();
  const outcome = await sendResentValuesApart(
    args.type ?? TYPE,
    args.patch ?? [password, roles],
    (ops) => {
      sent.push(ops.map((op) => op.path));
      const error = args.answer(ops, sent.length);
      return error === undefined ? Promise.resolve('done') : Promise.reject(error as Error);
    },
    {
      desired: { AdminUserPassword: 'made-up-pw', IamRoles: ['role-2'] },
      previous: {
        ...('previousPassword' in args
          ? args.previousPassword === undefined
            ? {}
            : { AdminUserPassword: args.previousPassword }
          : { AdminUserPassword: REFERENCE }),
        IamRoles: ['role-1'],
      },
      unsettled: args.unsettled,
      maskSecrets: mask,
      onSplit,
      onOwnApplied,
    }
  ).catch((error: unknown) => error);
  return { sent, outcome, onOwnApplied, onSplit };
}

const oneAtATime = (ops: readonly JsonPatchOp[]) => (ops.length > 1 ? refused() : undefined);

describe('sendResentValuesApart', () => {
  it('sends the change before the unchanged password', async () => {
    const { sent, outcome, onOwnApplied, onSplit } = await drive({ answer: oneAtATime });
    expect(onSplit).toHaveBeenCalledExactlyOnceWith(['AdminUserPassword']);
    expect(outcome).toBe('done');
    expect(sent).toEqual([
      ['/AdminUserPassword', '/IamRoles'],
      ['/IamRoles'],
      ['/AdminUserPassword'],
    ]);
    expect(onOwnApplied).toHaveBeenCalledExactlyOnceWith([roles]);
  });

  it('sends once when AWS accepts the patch', async () => {
    const { sent, onOwnApplied } = await drive({ answer: () => undefined });
    expect(sent).toHaveLength(1);
    expect(onOwnApplied).not.toHaveBeenCalled();
  });

  it('reports the change as applied when only the password send fails', async () => {
    const late = refused('Internal failure');
    const { outcome, onOwnApplied } = await drive({
      answer: (ops, call) => (call === 3 ? late : oneAtATime(ops)),
    });
    expect(outcome).toBe(late);
    expect(onOwnApplied).toHaveBeenCalledExactlyOnceWith([roles]);
  });

  it('reports nothing applied when the change itself fails', async () => {
    const late = refused('Internal failure');
    const { sent, outcome, onOwnApplied } = await drive({
      answer: (ops, call) => (call === 2 ? late : oneAtATime(ops)),
    });
    expect(outcome).toBe(late);
    expect(sent).toHaveLength(2);
    expect(onOwnApplied).not.toHaveBeenCalled();
  });

  it.each([
    ['a changed password', { previousPassword: 'another' }],
    ['a password the record lacks', { previousPassword: undefined }],
    ['a type without a row', { type: 'AWS::EKS::Cluster' }],
    ['a patch with nothing re-sent', { patch: [roles] }],
    ['a patch with only the password', { patch: [password] }],
  ])('keeps the refusal for %s', async (_name, args) => {
    const { sent, outcome } = await drive({ ...args, answer: () => refused() });
    expect(sent).toHaveLength(1);
    expect(outcome).toBeInstanceOf(Error);
  });

  it.each([
    ['AWS does not return', undefined],
    ['the template changed since', 'another'],
  ])('sends a password a failed update left unproven apart, one %s', async (_name, previousPassword) => {
    const { sent, outcome } = await drive({
      previousPassword,
      unsettled: new Set(['AdminUserPassword', 'IamRoles']),
      answer: oneAtATime,
    });
    expect(outcome).toBe('done');
    expect(sent.slice(1)).toEqual([['/IamRoles'], ['/AdminUserPassword']]);
  });

  it.each([1, 2])('sends nothing more once the deadline passed during send %i', async (late) => {
    const calls: string[][] = [];
    let release = (): void => {};
    const expired = new Promise<void>((done) => (release = done));
    const settled = vi.fn();
    const run = async (): Promise<unknown> =>
      sendResentValuesApart(
        TYPE,
        [password, roles],
        async (ops) => {
          calls.push(ops.map((op) => op.path));
          if (calls.length === late) await expired;
          const error = oneAtATime(ops);
          if (error !== undefined) throw error;
          return 'done';
        },
        {
          desired: { AdminUserPassword: 'made-up-pw', IamRoles: ['role-2'] },
          previous: { AdminUserPassword: REFERENCE, IamRoles: ['role-1'] },
          unsettled: undefined,
          maskSecrets: mask,
          onSplit: vi.fn(),
          onOwnApplied: vi.fn(),
        }
      ).finally(settled);
    await expect(
      withResourceDeadline(run, {
        warnAfterMs: 5,
        timeoutMs: 20,
        onTimeout: () => new Error('timed out'),
      })
    ).rejects.toThrow();
    release();
    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    expect(calls).toHaveLength(late);
  });

  it('keeps any other refusal', async () => {
    const { sent } = await drive({ answer: () => refused('Role is not valid') });
    expect(sent).toHaveLength(1);
  });
});

describe('a namespace update whose password is re-sent', () => {
  const base = { NamespaceName: 'ns', AdminUsername: 'admin' };
  const previous = { ...base, AdminUserPassword: REFERENCE };
  const desired = { ...base, AdminUserPassword: 'made-up-pw', LogExports: ['userlog'] };
  let sent: string[][];
  let live: Record<string, unknown>;
  const marked: string[] = [];

  /** Takes one configuration per update; the password alone is refused when `passwordFails`. */
  const update = (passwordFails: boolean, unsettled?: ReadonlySet<string>) => {
    cloudControlSend.mockImplementation(
      (command: { constructor: { name: string }; input: Record<string, string> }) => {
        const name = command.constructor.name;
        if (name === 'UpdateResourceCommand') {
          const ops = JSON.parse(command.input['PatchDocument']!) as Array<{ path: string }>;
          sent.push(ops.map((op) => op.path).toSorted());
          return Promise.resolve({ ProgressEvent: { RequestToken: String(sent.length - 1) } });
        }
        if (name === 'GetResourceRequestStatusCommand') {
          const paths = sent[Number(command.input['RequestToken'])]!;
          const text =
            paths.length > 1
              ? "Can't update multiple configurations at the same time for namespace ns"
              : passwordFails && paths[0] === '/AdminUserPassword'
                ? 'The password is not valid'
                : undefined;
          if (text === undefined && paths.includes('/LogExports')) live['LogExports'] = ['userlog'];
          return Promise.resolve({
            ProgressEvent:
              text === undefined
                ? { OperationStatus: 'SUCCESS', TypeName: TYPE, Identifier: 'ns' }
                : {
                    OperationStatus: 'FAILED',
                    TypeName: TYPE,
                    ErrorCode: 'InvalidRequest',
                    StatusMessage: text,
                  },
          });
        }
        return Promise.resolve(
          name === 'GetResourceCommand'
            ? { ResourceDescription: { Identifier: 'ns', Properties: JSON.stringify(live) } }
            : {}
        );
      }
    );
    const provider = new CloudControlProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = (ms) =>
      Promise.resolve(void vi.setSystemTime(Date.now() + ms));
    return provider.update('Ns', 'ns', TYPE, desired, unsettled ? base : previous, {
      maskSecrets: mask,
      ...(unsettled && {
        unsettledProperties: unsettled,
        unsettledRecordedValues: { AdminUserPassword: REFERENCE },
      }),
      markUnsettled: (key: string) => void marked.push(key),
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    sent = [];
    live = { ...base };
    vi.useFakeTimers({ toFake: ['Date'] });
    marked.length = 0;
  });

  afterEach(() => void vi.useRealTimers());

  it('goes out as the change, then the password, and reports both', async () => {
    const result = await update(false);
    expect(sent).toEqual([
      ['/AdminUserPassword', '/LogExports'],
      ['/LogExports'],
      ['/AdminUserPassword'],
    ]);
    expect(result.sentTopLevelKeys?.toSorted()).toEqual(['AdminUserPassword', 'LogExports']);
  });

  it('goes out apart after a failed update left it unproven', async () => {
    await update(false, new Set(['AdminUserPassword', 'LogExports']));
    expect(sent.slice(0, 3)).toEqual([
      ['/AdminUserPassword', '/LogExports'],
      ['/LogExports'],
      ['/AdminUserPassword'],
    ]);
  });

  it('marks the applied change unsettled when the password send fails', async () => {
    await expect(update(true)).rejects.toThrow(/password is not valid/);
    expect(sent.at(-1)).toEqual(['/AdminUserPassword']);
    expect(marked).toContain('LogExports');
  });
});
